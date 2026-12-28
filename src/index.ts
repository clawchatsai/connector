/**
 * @clawchatsai/connector — OpenClaw plugin entry point
 *
 * Registers ClawChats as a gateway plugin, providing:
 * - Local HTTP API bridge via createApp()
 * - WebRTC DataChannel for browser connections
 * - Signaling client for NAT traversal
 * - Gateway bridge for local OpenClaw communication
 *
 * Spec: specs/multitenant-p2p.md sections 6.1-6.2
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
// @ts-expect-error server/ is plain JS without type declarations; imported statically because tools register in register()
import { registerHandoff as registerHandoffJs, describeAllowlist } from '../server/handoff.js';
// @ts-expect-error server/ is plain JS without type declarations; the tool registers in register()
import { registerChatLink as registerChatLinkJs } from '../server/chat-link.js';
// @ts-expect-error server/ is plain JS without type declarations; the tool registers in register()
import { createSwitchDesk, switchAgentTool, SWITCH_GUIDANCE } from '../server/omi-switch.js';
// @ts-expect-error server/ is plain JS without type declarations; the hook registers in register()
import { registerProgressReminder as registerProgressReminderJs, blockedLogLine } from '../server/progress-reminder.js';
// @ts-expect-error server/ is plain JS without type declarations; the hook registers in register()
import { registerProjectInstructions as registerProjectInstructionsJs } from '../server/project-instructions.js';
// @ts-expect-error server/ is plain JS without type declarations
import { loadTranscription } from '../server/controllers/transcribe.js';
import type { PluginConfig } from './plugin-config.js';
import { SignalingClient } from './signaling-client.js';
// Lazy-imported after ensureNativeModules() builds the native binary.
// Top-level import would crash because node-datachannel .node file doesn't exist yet
// when OpenClaw installs with --ignore-scripts.
import type { DataChannelLike, PeerChannelInfo } from './webrtc-peer.js';
type WebRTCPeerManagerType = import('./webrtc-peer.js').WebRTCPeerManager;
import { dispatchRpc, rpcResponseBody, type RpcRequest } from './shim.js';

import { attachBrowserChannel, revokeStaleChannels, loadAuthState, type DtlsFingerprints } from './auth-handler.js';
import { readConfig, writeConfig, updateConfig, readAuthConfig, removeBackupCode, writeFileAtomic, addDevice, touchDevice } from './config-store.js';
import { listDevices, revokeDevice, showFingerprint } from './devices-cli.js';
import { ChunkReassembler } from './chunk-reassembly.js';
import { generateTotpSecret, verifyTotp, generateBackupCodes, buildOtpauthUri } from './totp.js';
import { generateSessionSecret } from './session-token.js';
import { fileURLToPath } from 'node:url';
// ESM __dirname polyfill (package.json has "type":"module")
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Inline from shared/api-version.ts to avoid rootDir conflict
const CURRENT_API_VERSION = 1;

export const PLUGIN_ID = 'connector';
// Read version from package.json so it stays in sync with npm publishes
const _pkgJson = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf-8'));
export const PLUGIN_VERSION: string = _pkgJson.version;

// ---------------------------------------------------------------------------
// Module-level state shared between start/stop lifecycle functions
// ---------------------------------------------------------------------------

/** Minimal type for the object returned by server.js createApp() */
interface AppInstance {
  handleRequest: (req: unknown, res: unknown) => void | Promise<void>;
  getWorkspaces: () => { active: string; workspaces: Record<string, unknown> };
  setWorkspaces: (data: unknown) => void;
  shutdown: () => void;
  gatewayClient: {
    connect: () => void;
    connected: boolean;
    sendToGateway: (data: string) => void;
    forwardFromBrowser: (data: string) => void;
    addBroadcastTarget: (fn: (data: string) => void) => void;
    removeBroadcastTarget: (fn: (data: string) => void) => void;
    browsersChanged: () => void;
    setExternalBrowserCount: (fn: () => number) => void;
    attachmentLimitsFrame: () => string | null;
    hello?: { features?: { methods?: unknown } } | null;
  };
  setupBrowserWs: (wss: unknown) => void;
  chatsList: () => Promise<unknown>;
  omiConfig: () => unknown;
  debugLogger: {
    start: (ts: string, originatingClient: unknown) => { sessionId: string | null; error?: string };
    saveDump: (payload: Record<string, unknown>) => { sessionId: string | null; files: string[] };
    handleClientDisconnect: (ws: unknown) => void;
  };
  dataDir: string;
  /** Push notifications (server/push/): presence reports from signed-in browsers. */
  push?: {
    updatePresence: (connectionId: string, msg: Record<string, unknown>) => void;
    removePresence: (connectionId: string) => void;
  };
  /** Gateway sharing (server/peer/sharing.js); null when the host gave no peer transport. */
  sharing: {
    setShares: (shares: unknown[]) => void;
    onShareRevoked: (shareId: string) => void;
    onGrantRejected: (shareId: string) => void;
    servePeer: (o: { dc: DataChannelLike; dtls: { local: string; remote: string }; shareId: string; requesterGatewayId: string }) => unknown;
    acceptsPeer: (shareId: string, requesterGatewayId: string) => boolean;
  } | null;
  peerKey: { publicKey: string; fingerprint: string; sign: (data: string) => string };
  /** Chat links (server/chat-link.js): the clawchats_link tool's app base and link builder. */
  chatLinks: unknown;
}

/**
 * Largest string sent as one DataChannel message. The SCTP limit (~256 KiB) is in bytes;
 * string length is in UTF-16 units, so non-ASCII text and JSON escaping can push a
 * "256K" string over it (libdatachannel then drops it: "Message size exceeds limit").
 * 64K units stays under the limit even at 3 bytes per unit; matches the browser side.
 */
const MAX_DC_MESSAGE_SIZE = 64 * 1024;
const DC_CHUNK_SIZE = MAX_DC_MESSAGE_SIZE - 512; // room for the chunk envelope

/** Active DataChannel connections: connectionId → send function */
// Authenticated DataChannel browsers. Adding or removing one tells the gateway client, which holds the
// approval-client gateway connection only while a browser is attached (server/approval-client.js).
class BrowserClientMap<V> extends Map<string, V> {
  override set(key: string, value: V): this {
    const added = !this.has(key);
    super.set(key, value);
    if (added) app?.gatewayClient.browsersChanged();
    return this;
  }
  override delete(key: string): boolean {
    const removed = super.delete(key);
    if (removed) app?.gatewayClient.browsersChanged();
    return removed;
  }
  override clear(): void {
    const had = this.size > 0;
    super.clear();
    if (had) app?.gatewayClient.browsersChanged();
  }
}
const connectedClients = new BrowserClientMap<{ send: (data: string) => void }>();

const DEFAULT_GATEWAY_PORT = 18789;

/**
 * The local gateway's WebSocket URL (the app's gateway client and Desktop tunnels):
 * GATEWAY_WS_URL, else the port in the gateway config (a gateway on a custom port),
 * else the default port.
 */
function resolveGatewayWsUrl(gatewayConfig?: Record<string, unknown>): string {
  if (process.env.GATEWAY_WS_URL) return process.env.GATEWAY_WS_URL;
  const gw = gatewayConfig?.['gateway'] as Record<string, unknown> | undefined;
  const port = Number(gw?.['port']) || DEFAULT_GATEWAY_PORT;
  return `ws://127.0.0.1:${port}`;
}
/** Set when the service starts; the Desktop tunnels read it. */
let GATEWAY_WS_URL = resolveGatewayWsUrl();
/** Open tunnels per browser connection: Desktop (server/desktop-tunnel.js; a viewer uses one or two) and speech (server/speech-stream.js; one). */
const desktopTunnels = new Map<string, Set<{ close(): void }>>();
const MAX_TUNNELS_PER_CONNECTION = 8;

/** Reassembly of chunked RPC requests (large uploads) and gateway-msg (e.g. image attachments) from browsers. */
const rpcReqChunks = new ChunkReassembler();
const gatewayMsgChunks = new ChunkReassembler();

let app: AppInstance | null = null;
let signaling: SignalingClient | null = null;
let webrtcPeer: WebRTCPeerManagerType | null = null;
let healthServer: http.Server | null = null;
let _stopRequested = false;

/**
 * Where the connector is in its lifecycle, for `openclaw clawchats status` and the journal.
 * The gateway gives a service's start() a few seconds to settle, so start() only schedules the
 * real work; this records how that work is going.
 */
type ServiceState = 'stopped' | 'waiting-setup' | 'starting' | 'running' | 'failed';
let _serviceState: ServiceState = 'stopped';
let _serviceError = '';
/** The background startup, so stop() can wait for it to unwind. */
let _startupRun: Promise<void> | null = null;
/** Progress-card reminder for claude-cli chats (server/progress-reminder.js): 'active' | 'blocked' | 'off'. */
let _progressReminder = 'off';
let _projectInstructions = 'off'; // 'active' | 'blocked' | 'off' (server/project-instructions.js)
let _progressReminderBlockLogged = false;

// Gateway sharing: links this gateway is opening to another gateway (it offers), by share.
const PEER_OPEN_TIMEOUT_MS = 30_000;
const peerOpens = new Map<string, { resolve: (v: { dc: DataChannelLike; dtls: { local: string; remote: string } }) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout>; connectionId?: string }>();

/** Open a peer DataChannel to the owner gateway of a share (through the signal server). */
function openPeerLink(shareId: string): Promise<{ dc: DataChannelLike; dtls: { local: string; remote: string } }> {
  if (!signaling?.isConnected) return Promise.reject(new Error('Not connected to ClawChats'));
  const prev = peerOpens.get(shareId);
  if (prev) prev.reject(new Error('superseded'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { peerOpens.delete(shareId); reject(new Error("Couldn't reach their gateway")); }, PEER_OPEN_TIMEOUT_MS);
    timer.unref?.();
    peerOpens.set(shareId, { resolve, reject, timer });
    signaling!.send({ type: 'peer-connect-request', shareId });
  });
}

// Push notifications: VAPID tokens the signal server signs for one push service (server/push/vapid.js caches them).
const VAPID_TIMEOUT_MS = 15_000;
const vapidRequests = new Map<string, { resolve: (v: { jwt: string; exp: number; publicKey: string }) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
let vapidSeq = 0;

function requestVapid(audience: string): Promise<{ jwt: string; exp: number; publicKey: string }> {
  if (!signaling?.isConnected) return Promise.reject(new Error('Not connected to ClawChats'));
  const reqId = `v${++vapidSeq}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { vapidRequests.delete(reqId); reject(new Error('signal server did not answer')); }, VAPID_TIMEOUT_MS);
    timer.unref?.();
    vapidRequests.set(reqId, { resolve, reject, timer });
    signaling!.send({ type: 'push-vapid-request', reqId, audience });
  });
}

function settleVapid(msg: Record<string, unknown>): void {
  const p = vapidRequests.get(String(msg['reqId']));
  if (!p) return;
  vapidRequests.delete(String(msg['reqId']));
  clearTimeout(p.timer);
  if (msg['type'] === 'push-vapid') p.resolve({ jwt: String(msg['jwt']), exp: Number(msg['exp']), publicKey: String(msg['publicKey']) });
  else p.reject(new Error(`signal server refused a VAPID token (${String(msg['reason'] || 'unknown')})`));
}

function settlePeerOpen(shareId: string, outcome: { dc: DataChannelLike; dtls: { local: string; remote: string } } | Error): void {
  const p = peerOpens.get(shareId);
  if (!p) return;
  peerOpens.delete(shareId);
  clearTimeout(p.timer);
  if (outcome instanceof Error) p.reject(outcome); else p.resolve(outcome);
}

// ---------------------------------------------------------------------------
// Types for OpenClaw plugin API (minimal — these come from the plugin SDK)
// ---------------------------------------------------------------------------

interface PluginServiceContext {
  stateDir: string;
  logger: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
    error: (msg: string) => void;
  };
  _forceUpdate?: boolean;
}

interface PluginCliContext {
  /** The gateway config as OpenClaw loaded it ($include resolved, JSON5 comments allowed). */
  config?: unknown;
  program: {
    command: (name: string) => {
      description: (desc: string) => CliCommand;
      command: (nameAndArgs: string) => CliCommand;
    };
  };
}

interface CliCommand {
  description: (desc: string) => CliCommand;
  action: (handler: (...args: unknown[]) => void | Promise<void>) => CliCommand;
  command: (nameAndArgs: string) => CliCommand;
}

interface PluginApi {
  registerService: (opts: {
    id: string;
    start: (ctx: PluginServiceContext) => Promise<void>;
    stop: (ctx: PluginServiceContext) => Promise<void>;
  }) => void;
  registerCli: (handler: (ctx: PluginCliContext) => void, opts?: { commands?: string[] }) => void;
  registerCommand: (opts: {
    name: string;
    description: string;
    handler: () => { text: string };
  }) => void;
  registerHook: (
    events: string | string[],
    handler: (event: Record<string, unknown>, ctx: Record<string, unknown>) => void | Promise<void>,
    opts: { name: string; description?: string }
  ) => void;
  on: (
    hookName: string,
    handler: (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown | Promise<unknown>,
    opts?: { name?: string; description?: string; priority?: number }
  ) => void;
  registerTool?: (tool: unknown, opts?: { name?: string; promptGuidance?: string }) => void;
  registerGatewayMethod?: (
    method: string,
    handler: (ctx: { params?: unknown; respond: (ok: boolean, payload?: unknown, error?: { code: string; message: string }) => void }) => void | Promise<void>,
    opts?: { scope?: string },
  ) => void;
  runtime: {
    tts?: { textToSpeechStream?: (params: Record<string, unknown>) => Promise<unknown> };
    config: { current: () => Record<string, unknown> };
    requestRestart?: (reason: string) => void;
    llm?: { complete: (params: Record<string, unknown>) => Promise<{ text?: string; provider?: string; model?: string }> };
  };
  config?: Record<string, unknown>;
}

interface OpenClawPluginDefinition {
  id: string;
  name: string;
  description: string;
  register: (api: PluginApi) => void;
}

// ---------------------------------------------------------------------------
// Config helpers
// ---------------------------------------------------------------------------

/** The gateway's state directory: OPENCLAW_STATE_DIR (profiles, custom installs), else ~/.openclaw. */
function stateRoot(): string {
  return process.env.OPENCLAW_STATE_DIR || path.join(os.homedir(), '.openclaw');
}
/** The gateway's config file: OPENCLAW_CONFIG_PATH, else <state>/openclaw.json. */
function gatewayConfigPath(): string {
  return process.env.OPENCLAW_CONFIG_PATH || path.join(stateRoot(), 'openclaw.json');
}
const CONFIG_DIR = path.join(stateRoot(), 'clawchats');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const RUNTIME_FILE = path.join(CONFIG_DIR, 'runtime.json');
/** Browser login failures and lockout (auth-handler.ts), kept across restarts. */
const AUTH_STATE_FILE = path.join(CONFIG_DIR, 'auth-state.json');
/** setup-totp's QR as an image, for agent-driven setups; deleted by verify-totp. */
const TOTP_QR_IMAGE = path.join(CONFIG_DIR, 'totp-qr.gif');

// All writes are atomic; a change to part of the config is a read-modify-write (config-store.ts).
function loadConfig(): PluginConfig | null {
  return readConfig(CONFIG_FILE);
}

function saveConfig(config: PluginConfig): void {
  writeConfig(CONFIG_FILE, config);
}

// ---------------------------------------------------------------------------
// Service lifecycle
// ---------------------------------------------------------------------------

/**
 * Detect musl libc (Alpine Linux) vs glibc.
 * prebuildify/prebuild-install distinguishes linux vs linuxmusl.
 */
function detectLinuxLibc(): 'musl' | 'glibc' {
  try {
    const ldd = fs.readFileSync('/usr/bin/ldd', 'utf8');
    if (ldd.includes('musl')) return 'musl';
  } catch { /* not found */ }
  try {
    if (fs.readdirSync('/lib').some((f: string) => f.startsWith('libc.musl'))) return 'musl';
  } catch { /* not found */ }
  return 'glibc';
}

/**
 * Returns the prebuild key for the current platform, matching the directory
 * names we bundle under prebuilds/ (e.g. "linux-x64", "linuxmusl-arm64").
 */
function getPrebuildKey(): string {
  const platform = process.platform;
  const arch = process.arch;
  if (platform === 'linux' && detectLinuxLibc() === 'musl') return `linuxmusl-${arch}`;
  return `${platform}-${arch}`;
}

/**
 * Resolve a package's install root without relying on subpath access to its
 * package.json. Node treats an "exports" map as an allowlist, so
 * require.resolve('<pkg>/package.json') throws for any package that does not
 * explicitly export it. Resolving the main entry is always permitted, so walk
 * up from there to the directory named after the package.
 */
function resolvePackageRoot(require: NodeRequire, pkgName: string): string | undefined {
  let entry: string;
  try {
    entry = require.resolve(pkgName);
  } catch {
    return undefined;
  }
  const marker = `${path.sep}${pkgName}${path.sep}`;
  const idx = entry.lastIndexOf(marker);
  if (idx === -1) return undefined;
  return entry.slice(0, idx + marker.length - 1);
}

async function ensureNativeModules(ctx: PluginServiceContext): Promise<void> {
  const pluginDir = path.resolve(__dirname, '..');

  // Resolve node-datachannel's actual install root (handles npm hoisting).
  // Writing to <pluginDir>/node_modules/node-datachannel/ would create a
  // package-shaped directory that lacks package.json + JS, shadowing the
  // hoisted copy and breaking subpath imports like 'node-datachannel/polyfill'.
  //
  // Resolve via the package's main entry, NOT 'node-datachannel/package.json':
  // node-datachannel's exports map declares only "." and "./polyfill", so asking
  // for the package.json subpath always throws ERR_PACKAGE_PATH_NOT_EXPORTED.
  // That made this function bail out before copying anything on every install;
  // it only appeared to work where a binary already existed from a source build.
  const require = createRequire(import.meta.url);
  const ndcRoot = resolvePackageRoot(require, 'node-datachannel');
  if (!ndcRoot) {
    throw new Error(
      `the WebRTC library (node-datachannel) is missing from this install. ` +
      `Reinstall the plugin: openclaw plugins install npm:@clawchatsai/connector --force`,
    );
  }
  const targetPath = path.join(ndcRoot, 'build', 'Release', 'node_datachannel.node');

  // Already built — nothing to do.
  if (fs.existsSync(targetPath)) return;

  // Find the bundled prebuilt for this platform (shipped inside the npm package).
  const prebuildKey = getPrebuildKey();
  const prebuiltPath = path.join(pluginDir, 'prebuilds', prebuildKey, 'node_datachannel.node');

  if (!fs.existsSync(prebuiltPath)) {
    throw new Error(
      `no prebuilt WebRTC binary for ${prebuildKey} (Node ${process.version}). ` +
      `Build it from source (needs cmake, make and a C++ compiler): ` +
      `cd ${pluginDir} && npm rebuild node-datachannel`,
    );
  }

  ctx.logger.info(`[clawchats] Installing node-datachannel prebuilt for ${prebuildKey}...`);
  try {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.copyFileSync(prebuiltPath, targetPath);
    ctx.logger.info('[clawchats] node-datachannel ready.');
  } catch (e) {
    // Say what to do: the import fails moments later with an opaque
    // "Cannot find module '../../../build/Release/node_datachannel.node'".
    throw new Error(
      `could not install the WebRTC binary (${(e as Error).message}). To fix manually: ` +
      `mkdir -p ${path.dirname(targetPath)} && cp ${prebuiltPath} ${targetPath}`,
    );
  }
}

/**
 * Service entry point. Returns at once: the gateway kills a service whose start() has not
 * settled within ~5 s, and the real startup can take far longer (waiting for the user to run
 * setup, loading the native WebRTC module on a slow box, the signaling handshake).
 */
async function startClawChats(ctx: PluginServiceContext, api: PluginApi): Promise<void> {
  _stopRequested = false;
  _serviceError = '';
  _startupRun = runClawChats(ctx, api).catch((e: unknown) => {
    _serviceState = 'failed';
    _serviceError = (e as Error)?.message || String(e);
    ctx.logger.error(`ClawChats failed to start: ${_serviceError}`);
  });
}

/**
 * The local status endpoint `openclaw clawchats status` queries. Started first thing, so status
 * can say "waiting for setup" or why startup failed, not just "offline".
 */
function startHealthEndpoint(ctx: PluginServiceContext): void {
  if (healthServer) return;
  healthServer = http.createServer((req, res) => {
    if (req.url === '/status' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        version: PLUGIN_VERSION,
        pid: process.pid,
        uptime: process.uptime(),
        state: _serviceState,
        error: _serviceError || undefined,
        gateway: { connected: app?.gatewayClient?.connected ?? false },
        signaling: { connected: signaling?.isConnected ?? false },
        clients: { active: connectedClients.size },
      }));
    } else {
      res.writeHead(404);
      res.end();
    }
  });

  healthServer.listen(0, '127.0.0.1', () => {
    const addr = healthServer!.address() as net.AddressInfo;
    writeFileAtomic(RUNTIME_FILE, JSON.stringify({
      pid: process.pid,
      healthPort: addr.port,
      startedAt: new Date().toISOString(),
    }, null, 2));
    ctx.logger.info(`Health endpoint on 127.0.0.1:${addr.port}`);
  });
}

const SETUP_HINT =
  'ClawChats is installed but not set up yet. Next step: open https://app.clawchats.ai, sign in, ' +
  'and follow "Connect a gateway" — it gives you a command like `openclaw clawchats setup <token>` to run here.';

async function runClawChats(ctx: PluginServiceContext, api: PluginApi): Promise<void> {
  startHealthEndpoint(ctx);
  let config = loadConfig();

  if (!config) {
    _serviceState = 'waiting-setup';
    ctx.logger.info(SETUP_HINT);
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    while (!config && !_stopRequested) {
      await new Promise(r => setTimeout(r, 2000));
      config = loadConfig();
    }
    if (_stopRequested || !config) return;
    ctx.logger.info('Setup detected — connecting to ClawChats...');
  }
  _serviceState = 'starting';
  GATEWAY_WS_URL = resolveGatewayWsUrl(api.config);

  // 1. Resolve gateway token: runtime API → config file → error
  const gwCfg = api.config as Record<string, unknown> | undefined;
  const gwAuth = (gwCfg?.['gateway'] as Record<string, unknown> | undefined)?.['auth'] as Record<string, unknown> | undefined;
  const gatewayToken = (gwAuth?.['token'] as string | undefined) || config.gatewayToken || '';

  if (!gatewayToken) {
    throw new Error('no gateway token available (the gateway config has no gateway.auth.token). Re-run: openclaw clawchats setup <token>');
  }

  // 3. Ensure native modules are built (OpenClaw installs with --ignore-scripts)
  await ensureNativeModules(ctx);
  if (_stopRequested) return;

  // 4. Import server.js and create app instance with plugin paths
  const dataDir = path.join(ctx.stateDir, 'clawchats', 'data');
  // Dynamic import of server.js (plain JS, no type declarations)
  // @ts-expect-error — server/index.js is plain JS with no .d.ts
  const serverModule: { createApp: (config: Record<string, unknown>) => AppInstance } = await import('../server/index.js');
  app = serverModule.createApp({
    dataDir,
    port:          parseInt(process.env.PORT || '3001', 10),
    gatewayUrl:    GATEWAY_WS_URL,
    authToken:    process.env.CLAWCHATS_AUTH_TOKEN || '', // P2P: DataChannel is the auth boundary
    gatewayToken,  // For WS auth to local OpenClaw gateway
    llm:           api.runtime?.llm, // host-run completions (chat-title fallback, /api/title)
    progressCardReminder: () => _progressReminder, // /api/health: the browser explains a blocked reminder
    projectInstructions: () => _projectInstructions, // /api/health: Project settings says when instructions are inactive
    // Dashboard widgets: the gateway's sandbox listener (/api/gw-board reads its proxy shell there).
    sandboxPort:   ((gwCfg?.['mcp'] as Record<string, unknown> | undefined)?.['apps'] as Record<string, unknown> | undefined)?.['sandboxPort'],
    // Gateway sharing: the server side signs grants and runs guest turns; the host provides the
    // signal server link and the WebRTC transport.
    peer: {
      gatewayId: () => loadConfig()?.gatewayId || signaling?.currentGatewayId || '', // legacy installs have none saved: the session's
      signal: (msg: Record<string, unknown>) => signaling?.send(msg),
      openPeer: (shareId: string) => openPeerLink(shareId),
    },
    push: { requestVapid },
    transcription: loadTranscription(api.config, { pluginId: PLUGIN_ID, logError: (m: string) => ctx.logger.error(m) }),
    openaiApiKey:  (() => {
      // Resolve OpenAI API key: openclaw config → env var
      try {
        const oc = JSON.parse(fs.readFileSync(gatewayConfigPath(), 'utf8'));
        const fromConfig = oc?.skills?.entries?.['openai-whisper-api']?.apiKey;
        if (fromConfig) return fromConfig;
      } catch { /* ok */ }
      return process.env.OPENAI_API_KEY || null;
    })(),
  });

  // 4. Connect createApp's gateway client (handles persistence + event relay)
  app.gatewayClient.connect();
  app.gatewayClient.setExternalBrowserCount(() => connectedClients.size);

  // Wire DataChannel clients as broadcast targets so they receive gateway events.
  // Frames over the DataChannel limit (e.g. a complete chat.history snapshot) go as chunks.
  app.gatewayClient.addBroadcastTarget((data: string) => {
    const frame = JSON.stringify({ type: 'gateway-event', payload: data });
    for (const [id, client] of connectedClients) {
      try {
        if (frame.length <= MAX_DC_MESSAGE_SIZE) client.send(frame);
        else sendGatewayEventChunked(client, data);
      } catch {
        connectedClients.delete(id);
      }
    }
  });

  // 5. Connect to signaling server
  const _hostname = os.hostname();
  signaling = new SignalingClient(config.serverUrl, config.userId, config.apiKey, {
    gatewayId: config.gatewayId,
    hostname: _hostname,
    peerPubKey: app.peerKey?.publicKey,
  });

  // Gateway sharing: share list and revocations from the signal server
  signaling.on('share-list', (shares: unknown[]) => app?.sharing?.setShares(shares));
  signaling.on('share-revoked', ({ shareId, connectionId }: { shareId: string; connectionId: string }) => {
    app?.sharing?.onShareRevoked(shareId);
    if (connectionId) webrtcPeer?.closePeer(connectionId);
  });
  signaling.on('share-grant-rejected', (shareId: string) => {
    ctx.logger.warn(`[sharing] signal server rejected the grant for ${shareId}`);
    app?.sharing?.onGrantRejected(shareId); // the owner sees it instead of "Saved"
  });
  // Installed before the setup flow saved the gateway id: log in by userId, then keep the id the server answers with,
  // so the next login uses it and grants carry it. Nothing for the user to do.
  signaling.on('gateway-id', (id: string) => {
    let saved = false;
    updateConfig(CONFIG_FILE, (cfg) => {
      if (cfg.gatewayId) return false;
      cfg.gatewayId = id;
      saved = true;
    });
    if (saved) ctx.logger.info(`[clawchats] saved gateway id ${id} (this install had none; it logged in by user id)`);
  });

  signaling.on('push-vapid', (msg: Record<string, unknown>) => settleVapid(msg));

  signaling.on('connected', () => {
    ctx.logger.info('Connected to signaling server');
  });

  signaling.on('auth-rejected', (reason: string) => {
    ctx.logger.error(`Signaling auth rejected: ${reason}`);
  });

  // version-rejected listener removed — version check is now client-side

  signaling.on('account-suspended', (reason: string) => {
    ctx.logger.error(`Account suspended: ${reason}`);
    broadcastToClients({ type: 'account-suspended', reason });
  });

  // 6. Initialize WebRTC peer manager (lazy import — native module must be built first)
  const { WebRTCPeerManager } = await import('./webrtc-peer.js');
  if (_stopRequested) { teardownRuntime(); return; }
  webrtcPeer = new WebRTCPeerManager();
  loadAuthState(AUTH_STATE_FILE);
  watchConfigForRevocation(ctx);

  webrtcPeer.on('datachannel', (dc: DataChannelLike, connectionId: string, dtls?: DtlsFingerprints) => {
    ctx.logger.info(`Browser connected via DataChannel: ${connectionId}`);
    setupDataChannelHandler(dc, connectionId, ctx, dtls);
    signaling?.reportConnectionCount(webrtcPeer?.activeCount ?? 0);
  });

  // A Desktop view's tunnel to the gateway's desktop stream, or a speech stream: only on an authenticated browser
  // connection (webrtc-peer.ts already refuses gateway-sharing peers).
  // @ts-expect-error — server/ is plain JS with no .d.ts
  const { openDesktopTunnel } = await import('../server/desktop-tunnel.js');
  // Read aloud's streamed speech uses the same kind of extra channel (server/speech-stream.js).
  // @ts-expect-error — server/ is plain JS with no .d.ts
  const { openSpeechStream, SPEECH_LABEL } = await import('../server/speech-stream.js');
  webrtcPeer.on('tunnel-channel', (channel: any, connectionId: string) => {
    const open = desktopTunnels.get(connectionId) ?? new Set();
    if (!connectedClients.has(connectionId) || open.size >= MAX_TUNNELS_PER_CONNECTION) {
      ctx.logger.warn(`Tunnel refused for ${connectionId} (${connectedClients.has(connectionId) ? 'too many tunnels' : 'not signed in'})`);
      try { channel.close(); } catch { /* gone */ }
      return;
    }
    const tunnel = channel.label === SPEECH_LABEL
      ? openSpeechStream(channel, { tts: api.runtime?.tts, getConfig: () => api.runtime.config.current(), log: ctx.logger })
      : openDesktopTunnel(channel, { gatewayUrl: GATEWAY_WS_URL, log: ctx.logger });
    if (!tunnel) return;
    open.add(tunnel);
    desktopTunnels.set(connectionId, open);
    channel.addEventListener('close', () => {
      open.delete(tunnel);
      if (!open.size && desktopTunnels.get(connectionId) === open) desktopTunnels.delete(connectionId);
    });
  });

  // Gateway sharing: a DataChannel with another gateway. Never on the browser path.
  webrtcPeer.on('peer-datachannel', (dc: DataChannelLike, info: PeerChannelInfo) => {
    if (info.role === 'owner' && info.peer) {
      ctx.logger.info(`[sharing] peer link from ${info.peer.requesterGatewayId} (share ${info.peer.shareId})`);
      app?.sharing?.servePeer({ dc, dtls: info.dtls, shareId: info.peer.shareId, requesterGatewayId: info.peer.requesterGatewayId });
      return;
    }
    for (const [shareId, p] of peerOpens) if (p.connectionId === info.connectionId) settlePeerOpen(shareId, { dc, dtls: info.dtls });
  });

  signaling.on('peer-connect-ready', async ({ shareId, connectionId, iceServers }: { shareId: string; connectionId: string; iceServers: unknown[] }) => {
    const p = peerOpens.get(shareId);
    if (!p || !webrtcPeer) return;
    p.connectionId = connectionId;
    try {
      const offer = await webrtcPeer.createOffer(connectionId, iceServers as any[]);
      signaling?.send({ type: 'ice-offer', connectionId, sdp: offer.sdp, candidates: offer.candidates });
    } catch (e) { settlePeerOpen(shareId, new Error(`peer offer failed: ${(e as Error).message}`)); }
  });
  signaling.on('peer-connect-rejected', ({ shareId, reason }: { shareId: string; reason: string }) => {
    settlePeerOpen(shareId, new Error(reason === 'owner_offline' ? 'Their gateway is offline' : `Peer link refused (${reason})`));
  });
  signaling.on('ice-answer', ({ connectionId, sdp, candidates }: { connectionId: string; sdp: string; candidates: unknown[] }) => {
    webrtcPeer?.handleAnswer(connectionId, sdp, candidates).catch(e => ctx.logger.warn(`[sharing] answer failed: ${(e as Error).message}`));
  });

  webrtcPeer.on('datachannel-closed', (connectionId: string) => {
    ctx.logger.info(`Browser disconnected: ${connectionId}`);
    connectedClients.delete(connectionId);
    app?.push?.removePresence(connectionId); // a closed window is away
    for (const tunnel of desktopTunnels.get(connectionId) ?? []) tunnel.close();
    desktopTunnels.delete(connectionId);
    signaling?.reportConnectionCount(webrtcPeer?.activeCount ?? 0);
  });

  // Wire signaling ICE events to peer manager
  signaling.on('ice-offer', async (offer: { connectionId: string; sdp: string; candidates: unknown[] }) => {
    if (!webrtcPeer) return;
    const peer = (offer as { peer?: { shareId: string; requesterGatewayId: string } }).peer;
    // Another gateway: no WebRTC setup at all unless this side holds a grant for it.
    if (peer && !app?.sharing?.acceptsPeer(peer.shareId, peer.requesterGatewayId)) {
      ctx.logger.warn(`Refused peer offer for share ${peer.shareId}: no grant`);
      return;
    }
    try {
      const answer = await webrtcPeer.handleOffer(offer);
      signaling?.sendIceAnswer(answer.connectionId, answer.sdp, answer.candidates);
    } catch (e) {
      ctx.logger.error(`ICE offer handling failed: ${(e as Error).message}`);
    }
  });

  // ICE servers arrive before offers — buffer them
  signaling.on('ice-servers', (data: { connectionId: string; iceServers: Array<{ urls: string }> }) => {
    webrtcPeer?.setIceServers(data);
  });

  // Trickle ICE candidates from browser → plugin
  signaling.on('ice-candidate', (data: { connectionId: string; candidate: unknown }) => {
    webrtcPeer?.handleIceCandidate(data.connectionId, data.candidate);
  });

  // Trickle ICE candidates from plugin → browser
  webrtcPeer.on('ice-candidate-local', (data: { connectionId: string; candidate: unknown }) => {
    signaling?.sendIceCandidate(data.connectionId, data.candidate);
  });

  // The first connection can fail (offline, firewall, server restart); the client keeps retrying with
  // backoff on its own, so that is a state to report, not a failed start.
  try {
    await signaling.connect();
  } catch (e) {
    ctx.logger.warn(`Can't reach the ClawChats server yet (${(e as Error).message}); retrying in the background.`);
  }
  if (_stopRequested) { teardownRuntime(); return; }

  if (_stopRequested) { teardownRuntime(); return; }
  _serviceState = 'running';
  ctx.logger.info('ClawChats service started');
  if (_progressReminder === 'blocked' && !_progressReminderBlockLogged) {
    _progressReminderBlockLogged = true;
    ctx.logger.warn((blockedLogLine as (id: string) => string)(PLUGIN_ID));
  }
}

async function stopClawChats(ctx: PluginServiceContext): Promise<void> {
  _stopRequested = true;
  _serviceState = 'stopped';
  ctx.logger.info('ClawChats service stopping...');

  // Let a startup that is mid-flight notice the stop and unwind; never wait long for it.
  if (_startupRun) {
    await Promise.race([_startupRun, new Promise<void>(r => { setTimeout(r, 3000).unref?.(); })]);
    _startupRun = null;
  }
  teardownRuntime();

  ctx.logger.info('ClawChats service stopped');
}

/** Releases everything a started service holds. Safe to call more than once. */
function teardownRuntime(): void {
  // 0. Tear down health endpoint
  if (healthServer) { healthServer.close(); healthServer = null; }
  try { fs.unlinkSync(RUNTIME_FILE); } catch { /* already gone */ }
  if (configWatcher) { fs.unwatchFile(CONFIG_FILE, configWatcher); configWatcher = null; }

  // 1. Notify connected browsers and close DataChannels
  for (const [id, client] of connectedClients) {
    try {
      client.send(JSON.stringify({ type: 'gateway-shutdown' }));
    } catch { /* already closed */ }
    connectedClients.delete(id);
  }

  // 2. Close all WebRTC peer connections (browsers and gateway-sharing links)
  for (const [shareId] of peerOpens) settlePeerOpen(shareId, new Error('connector stopping'));
  webrtcPeer?.closeAll();
  webrtcPeer = null;

  // 3. Disconnect from signaling server
  signaling?.disconnect();
  signaling = null;

  // 4. Close SQLite databases
  app?.shutdown();
  app = null;
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Gateway payload normalization
// ---------------------------------------------------------------------------

/**
 * Normalize gateway-bound payloads before forwarding.
 *
 * Fixes image-only messages: some OpenClaw versions reject chat.send when
 * the message body is empty, even if attachments are present (the empty-body
 * guard checks MediaPath/MediaPaths but not inline base64 attachments).
 * Injecting a minimal placeholder ensures the agent run proceeds.
 */
// Track which ClawChats thread sessions have received the capability note (once per session).


// DataChannel message handler (spec section 6.4)
// ---------------------------------------------------------------------------

function setupDataChannelHandler(
  dc: DataChannelLike,
  connectionId: string,
  ctx: PluginServiceContext,
  dtls?: DtlsFingerprints,
): void {
  dc.onClosed(() => {
    connectedClients.delete(connectionId);
    app?.push?.removePresence(connectionId);
    rpcReqChunks.dropConnection(connectionId);
    gatewayMsgChunks.dropConnection(connectionId);
    app?.debugLogger.handleClientDisconnect(dc);
  });

  // Login gate (auth-handler.ts): refuses and closes the channel unless config.json is complete
  // with TOTP set up, and hands messages on only after the browser logged in with a paired
  // device key (or paired with a code). The connector proves itself first, with the key it uses
  // for gateway sharing.
  if (!app?.peerKey) { // the key is created with the app; without it nobody can be told who we are
    ctx.logger.error(`Browser ${connectionId} refused: no connector key`);
    dc.close();
    return;
  }
  attachBrowserChannel(dc, connectionId, {
    loadAuthConfig: () => readAuthConfig(CONFIG_FILE),
    connectorKey: app.peerKey,
    addDevice: (device, totpSecret, connected) => addDevice(CONFIG_FILE, device, totpSecret, connected),
    touchDevice: (deviceId) => {
      try { touchDevice(CONFIG_FILE, deviceId); } catch (e) { ctx.logger.warn(`Could not save last-seen for device ${deviceId}: ${(e as Error).message}`); }
    },
    consumeBackupCode: (hash) => {
      const consumed = removeBackupCode(CONFIG_FILE, hash);
      if (consumed) ctx.logger.warn(`Browser ${connectionId} logged in with a backup code`);
      return consumed;
    },
    // The gateway's methods (hello-ok features.methods, as the Control UI reads them): the browser checks these
    // instead of calling each optional method to see if it exists. Absent until the gateway handshake is done.
    authOkExtras: () => {
      const methods = app?.gatewayClient?.hello?.features?.methods;
      return Array.isArray(methods) ? { gatewayMethods: methods } : {};
    },
    onAuthenticated: ({ deviceId, label, paired }) => {
      // Auth succeeded — add to broadcast clients and inform gateway
      if (paired) {
        // Tell the browsers that are already in: a device they did not pair would show up here
        ctx.logger.warn(`New device paired: "${label}" (${deviceId}) on ${connectionId}`);
        broadcastToClients({ type: 'device-paired', deviceId, label, at: new Date().toISOString() });
      }
      connectedClients.set(connectionId, dc);
      ctx.logger.info(`Browser authenticated: ${connectionId} (${label})`);
      // The gateway's chat attachment limits (its hello-ok policy), which this browser checks files against.
      const limits = app?.gatewayClient?.attachmentLimitsFrame();
      if (limits) { try { dc.send(JSON.stringify({ type: 'gateway-event', payload: limits })); } catch { /* closed */ } }
    },
    onMessage: (msg) => processAuthenticatedMessage(dc, connectionId, msg, ctx),
    onLoginFailure: (reason) => {
      ctx.logger.warn(`Failed ClawChats login attempt on ${connectionId} (${reason})`);
      broadcastToClients({ type: 'auth-attempt-failed', reason, at: new Date().toISOString() });
    },
    log: ctx.logger,
  }, dtls);
}

/**
 * Browsers whose device the config no longer has (`devices revoke`, `reauth`, `reset`, a deleted
 * config) are signed out. Polls the file's stat, so atomic renames and deletion are both seen.
 */
let configWatcher: ((curr: fs.Stats, prev: fs.Stats) => void) | null = null;
function watchConfigForRevocation(ctx: PluginServiceContext): void {
  if (configWatcher) fs.unwatchFile(CONFIG_FILE, configWatcher);
  configWatcher = () => {
    for (const id of revokeStaleChannels(readAuthConfig(CONFIG_FILE))) {
      connectedClients.delete(id);
      ctx.logger.warn(`Browser ${id} signed out: its device was revoked or the ClawChats login settings changed (devices revoke/reauth/reset)`);
    }
  };
  fs.watchFile(CONFIG_FILE, { interval: 1000, persistent: false }, configWatcher);
}

/**
 * Process a message on an authenticated DataChannel.
 */
function processAuthenticatedMessage(
  dc: DataChannelLike,
  connectionId: string,
  msg: Record<string, unknown>,
  ctx: PluginServiceContext,
): void | Promise<void> {
  switch (msg['type']) {
    case 'rpc':
      return handleRpcMessage(dc, msg, ctx);

    case 'rpc-chunk-req': {
      const r = rpcReqChunks.add(connectionId, msg);
      if (!r) break;
      if ('error' in r) {
        dc.send(JSON.stringify({ type: 'error', message: `malformed rpc-chunk-req: ${r.error}` }));
        break;
      }
      let reassembled: unknown;
      try { reassembled = JSON.parse(r.done); } catch { reassembled = null; }
      if (!reassembled || typeof reassembled !== 'object') {
        dc.send(JSON.stringify({ type: 'rpc-res', id: msg['id'], status: 400, body: { error: 'Failed to reassemble chunked RPC' } }));
        break;
      }
      return handleRpcMessage(dc, reassembled as Record<string, unknown>, ctx);
    }

    case 'gateway-msg':
      if (app?.gatewayClient && typeof msg['payload'] === 'string') {
        const _gwPayload = msg['payload'] as string;
        app.gatewayClient.forwardFromBrowser(_gwPayload);
      }
      break;

    case 'gateway-msg-chunk': {
      const r = gatewayMsgChunks.add(connectionId, msg);
      if (!r) break;
      if ('error' in r) {
        dc.send(JSON.stringify({ type: 'error', message: `malformed gateway-msg-chunk: ${r.error}` }));
        break;
      }
      app?.gatewayClient?.forwardFromBrowser(r.done);
      break;
    }

    case 'ping':
      dc.send(JSON.stringify({ type: 'pong' }));
      break;

    // Is the owner at this window? (push notifications wait while they are: server/push/presence.js)
    case 'presence':
      app?.push?.updatePresence(connectionId, msg);
      break;

    case 'clawchats':
    case 'shellchat': {
      if (!app) break;
      const action = msg['action'];
      if (action === 'debug-start') {
        const ts = typeof msg['ts'] === 'string' ? msg['ts'] : new Date().toISOString();
        const r = app.debugLogger.start(ts, dc);
        dc.send(JSON.stringify(
          r.error === 'already-active'
            ? { type: 'clawchats', event: 'debug-error', error: 'Recording already active in another tab', sessionId: r.sessionId }
            : { type: 'clawchats', event: 'debug-started', sessionId: r.sessionId }
        ));
      } else if (action === 'debug-dump') {
        const r = app.debugLogger.saveDump(msg);
        dc.send(JSON.stringify({ type: 'clawchats', event: 'debug-saved', sessionId: r.sessionId, files: r.files }));
      }
      break;
    }

    default:
      // Unknown message type — ignore silently.
      // (Sending an error response would break heartbeat backward-compat
      // on future clients that probe for new capabilities.)
      break;
  }
}

async function handleRpcMessage(
  dc: DataChannelLike,
  msg: Record<string, unknown>,
  ctx: PluginServiceContext,
): Promise<void> {
  if (!app) {
    dc.send(JSON.stringify({
      type: 'rpc-res',
      id: msg['id'],
      status: 503,
      body: { error: 'Plugin not ready' },
    }));
    return;
  }

  // API version compatibility check
  const apiVersion = msg['apiVersion'] as number | undefined;
  if (apiVersion && apiVersion > CURRENT_API_VERSION) {
    dc.send(JSON.stringify({
      type: 'rpc-res',
      id: msg['id'],
      status: 426,
      body: {
        error: 'upgrade_required',
        pluginVersion: PLUGIN_VERSION,
        message: 'Your gateway plugin needs an update.',
      },
    }));
    return;
  }

  const rpcReq: RpcRequest = {
    id: (msg['id'] as string) || '',
    method: (msg['method'] as string) || 'GET',
    url: (msg['url'] as string) || '/',
    headers: (msg['headers'] as Record<string, string>) || { 'content-type': 'application/json' },
    body: msg['body'] != null ? JSON.stringify(msg['body']) : undefined,
  };

  try {
    const response = await dispatchRpc(rpcReq, app.handleRequest as (req: unknown, res: unknown) => void | Promise<void>);

    const responseBody = rpcResponseBody(response);

    const responseMsg = {
      type: 'rpc-res',
      id: response.id,
      status: response.status,
      body: responseBody,
    };

    const responseStr = JSON.stringify(responseMsg);
    if (responseStr.length > MAX_DC_MESSAGE_SIZE) {
      sendChunked(dc, response.id, response.status, JSON.stringify(responseBody));
    } else {
      dc.send(responseStr);
    }
  } catch (e) {
    ctx.logger.error(`RPC error: ${(e as Error).message}`);
    dc.send(JSON.stringify({
      type: 'rpc-res',
      id: msg['id'],
      status: 500,
      body: { error: 'Internal plugin error' },
    }));
  }
}

function sendChunked(dc: DataChannelLike, id: string, status: number, body: string): void {
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  const totalChunks = Math.ceil(data.length / DC_CHUNK_SIZE);

  for (let i = 0; i < totalChunks; i++) {
    dc.send(JSON.stringify({
      type: 'rpc-chunk',
      id,
      status,
      index: i,
      total: totalChunks,
      data: data.slice(i * DC_CHUNK_SIZE, (i + 1) * DC_CHUNK_SIZE),
    }));
  }
}

/** A gateway frame too large for one DataChannel message; the browser transport reassembles it. */
let gatewayChunkSeq = 0;
function sendGatewayEventChunked(client: { send: (data: string) => void }, payload: string): void {
  const id = `ge-${Date.now().toString(36)}-${(gatewayChunkSeq++).toString(36)}`;
  const total = Math.ceil(payload.length / DC_CHUNK_SIZE);
  for (let i = 0; i < total; i++) {
    client.send(JSON.stringify({
      type: 'gateway-event-chunk',
      id,
      index: i,
      total,
      data: payload.slice(i * DC_CHUNK_SIZE, (i + 1) * DC_CHUNK_SIZE),
    }));
  }
}

// ---------------------------------------------------------------------------
// Broadcast helper
// ---------------------------------------------------------------------------

function broadcastToClients(msg: Record<string, unknown>): void {
  const data = JSON.stringify(msg);
  for (const [id, client] of connectedClients) {
    try {
      client.send(data);
    } catch {
      connectedClients.delete(id);
    }
  }
}

// ---------------------------------------------------------------------------
// Status helper
// ---------------------------------------------------------------------------

function formatStatus(): string {
  const lines: string[] = [];
  lines.push(`ClawChats Plugin v${PLUGIN_VERSION}`);
  if (_serviceState === 'waiting-setup') { lines.push(SETUP_HINT); return lines.join('\n'); }
  if (_serviceState === 'failed') { lines.push(`Failed to start: ${_serviceError || 'unknown error'}`); return lines.join('\n'); }
  lines.push(`Gateway: ${app?.gatewayClient?.connected ? 'connected' : 'disconnected'}`);
  lines.push(`Signaling: ${signaling?.isConnected ? 'connected' : 'disconnected'}`);
  lines.push(`Clients: ${connectedClients.size}`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// CLI handlers
// ---------------------------------------------------------------------------

async function handleSetup(token: string, options: { skipTotp?: boolean } = {}): Promise<void> {
  // Decode base64 token
  let tokenData: { serverUrl: string; setupSecret: string; expiresAt: string };
  try {
    const decoded = Buffer.from(token, 'base64').toString('utf8');
    tokenData = JSON.parse(decoded);
  } catch {
    console.error('Invalid setup token. Check that you copied it correctly.');
    return;
  }

  if (new Date(tokenData.expiresAt) < new Date()) {
    console.error('Setup token has expired. Generate a new one from clawchats.ai.');
    return;
  }

  console.log('Setting up ClawChats...');
  console.log(`  Server: ${tokenData.serverUrl}`);

  // Generate API key for signaling server auth
  const { randomBytes } = await import('node:crypto');
  const apiKey = randomBytes(32).toString('hex');

  // Read gateway token from OpenClaw config
  let gatewayToken = '';
  try {
    const openclawConfigPath = gatewayConfigPath();
    const openclawConfig = JSON.parse(fs.readFileSync(openclawConfigPath, 'utf8'));
    gatewayToken = openclawConfig.gateway?.auth?.token || openclawConfig.auth?.token || openclawConfig.token || '';
  } catch {
    console.error('Could not read gateway token from ~/.openclaw/openclaw.json');
    console.error('Make sure OpenClaw is installed and configured.');
    return;
  }

  if (!gatewayToken) {
    console.error('No gateway token found in ~/.openclaw/openclaw.json');
    return;
  }

  // Connect to signaling server to complete setup
  const { WebSocket } = await import('ws');
  const ws = new WebSocket(tokenData.serverUrl);

  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      ws.close();
      reject(new Error('Setup timed out'));
    }, 30_000);

    ws.on('open', () => {
      const setupHostname = os.hostname();
      ws.send(JSON.stringify({
        type: 'setup',
        setupSecret: tokenData.setupSecret,
        apiKey,
        hostname: setupHostname,
      }));
    });

    ws.on('message', async (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'setup-complete') {
        clearTimeout(timeout);
        console.log(`  User: ${msg.email || msg.userId}`);
        console.log('  Registering gateway... ✅');

        // Save initial config (schemaVersion 1 — will upgrade to 2 after TOTP enrollment)
        const config: PluginConfig = {
          userId: msg.userId,
          serverUrl: tokenData.serverUrl,
          apiKey,
          gatewayId: msg.gatewayId,
          gatewayToken,
          schemaVersion: 1,
          installedAt: new Date().toISOString(),
        };

        // Bind Google identity if provided by signaling server
        if (msg.google) {
          config.google = {
            clientId: msg.google.clientId,
            authorizedSub: msg.google.sub,
            authorizedEmail: msg.google.email,
          };
        }

        fs.mkdirSync(CONFIG_DIR, { recursive: true });
        saveConfig(config);

        // Create data directories
        const dataDir = path.join(CONFIG_DIR, 'data');
        fs.mkdirSync(dataDir, { recursive: true });

        ws.close();

        if (options.skipTotp) {
          // Agent-driven flow: skip interactive TOTP enrollment.
          // User will run setup-totp + verify-totp separately.
          console.log('');
          console.log('  ✅ Setup complete!');
          console.log('');
          console.log('  2FA setup pending. Run these commands to enable it:');
          console.log('    openclaw clawchats setup-totp');
          console.log('    openclaw clawchats verify-totp <6-digit-code>');
          console.log('');
          console.log('  Then restart:  openclaw gateway restart');
          console.log('');
        } else {
          // Interactive (human) flow: enroll TOTP now.
          const totpOk = await enrollTotp(config);
          if (!totpOk) {
            console.log('');
            console.log('  ⚠️  TOTP not configured. You can set it up later with: openclaw clawchats reauth');
            console.log('  ClawChats will not allow browser connections until 2FA is enabled.');
          }

          console.log('  ✅ Setup complete!');
          console.log('');
          console.log('  Next steps:');
          console.log('  1. Restart your gateway:   openclaw gateway restart');
          console.log('     (or: systemctl --user restart openclaw-gateway)');
          console.log('  2. Open ClawChats:         https://app.clawchats.ai');
          console.log('');
          console.log('  The gateway will connect automatically after restart.');
        }
        resolve();
      } else if (msg.type === 'setup-error') {
        clearTimeout(timeout);
        ws.close();
        const reasons: Record<string, string> = {
          'invalid_or_expired_token': 'Setup token is invalid or has expired. Generate a new one at clawchats.ai.',
          'missing_fields': 'Setup failed: malformed token. Try copying the command again.',
        };
        const message = reasons[msg.reason] ?? `Setup failed: ${msg.reason}. Try again or visit clawchats.ai for support.`;
        reject(new Error(message));
      }
    });

    ws.on('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });
  });
}

async function enrollTotp(config: PluginConfig): Promise<boolean> {
  const readline = await import('node:readline');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q: string): Promise<string> => new Promise(r => rl.question(q, r));

  try {
    // Ask once if the user wants to reuse a TOTP secret from another gateway
    console.log('');
    console.log('  💡 Already have ClawChats on another gateway?');
    console.log('     Run `openclaw clawchats show-totp` on that machine, then paste the secret below.');
    const reuseAnswer = await ask('  Paste existing TOTP secret (or press Enter to set up new): ');
    const existingSecret = reuseAnswer.trim() || undefined;

    let totpSecret: string;

    if (existingSecret) {
      // Reusing secret from another gateway — strip spaces, uppercase
      totpSecret = existingSecret.replace(/\s+/g, '').toUpperCase();
      console.log('');
      console.log('  🔐 Verifying existing TOTP secret…');
      console.log('');
    } else {
      // Generate a brand new TOTP secret
      totpSecret = generateTotpSecret();
      const email = config.google?.authorizedEmail || config.userId;
      const formatted = totpSecret.match(/.{1,4}/g)?.join(' ') || totpSecret;

      console.log('');
      console.log('  🔐 Setting up two-factor authentication');
      console.log('');
      await printTotpQr(totpSecret, email);
      console.log('');
      console.log(`  Or enter this code manually: ${formatted}`);
      console.log('');
      console.log("  Don't have an authenticator app?");
      console.log('  Google Authenticator: https://apps.apple.com/app/google-authenticator/id388497605');
      console.log('                        https://play.google.com/store/apps/details?id=com.google.android.apps.authenticator2');
      console.log('');
    }

    // Verification loop
    let verified = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = await ask('  Enter a code from your app to verify: ');
      const step = verifyTotp(code.trim(), totpSecret, 0);
      if (step >= 0) {
        verified = true;
        break;
      }
      console.log('  ❌ Invalid code. Make sure you scanned the right QR code and try again.');
    }

    if (!verified) {
      console.log('  Too many failed attempts. TOTP setup cancelled.');
      rl.close();
      return false;
    }

    // Generate backup codes and a new session secret (invalidates every session token)
    const { codes, hashes } = generateBackupCodes();
    const sessionSecret = generateSessionSecret();

    // Update only the 2FA fields of the config as it is on disk now (the prompts above can take
    // minutes; the running service may have changed it meanwhile)
    const saved = updateConfig(CONFIG_FILE, (c) => {
      c.totp = {
        secret: totpSecret,
        algorithm: 'SHA1',
        digits: 6,
        period: 30,
        enabledAt: new Date().toISOString(),
      };
      c.sessionSecret = sessionSecret;
      c.devices = []; // new secrets: every browser pairs again
      c.backupCodeHashes = hashes;
      c.schemaVersion = 2;
      delete c.totpPending;
    });
    if (!saved) throw new Error('the ClawChats config is gone (was it reset?). Run setup again.');

    console.log('  ✅ Two-factor authentication enabled!');
    console.log('');
    console.log('  🔑 Backup codes (save these somewhere safe — one-time use):');
    for (const code of codes) {
      console.log(`     ${code}`);
    }
    console.log('');
    console.log('  ⚠️  These codes will NOT be shown again.');
    console.log('');

    rl.close();
    return true;
  } catch (e) {
    rl.close();
    console.error(`  TOTP setup failed: ${(e as Error).message}`);
    return false;
  }
}

/**
 * Draw the authenticator QR code (otpauth URI) here, in the terminal: the TOTP secret never
 * goes to another server. `imageFile` also saves it as a GIF (owner-only).
 */
async function printTotpQr(secret: string, email: string, imageFile?: string): Promise<void> {
  const uri = buildOtpauthUri(secret, email);
  let qr: QRCode;
  try {
    // Loaded only here (CLI): the service never needs it
    const { default: qrcode } = await import('qrcode-generator');
    qr = qrcode(0, 'M');
    qr.addData(uri);
    qr.make();
  } catch (e) {
    console.log(`  (Could not draw the QR code: ${(e as Error).message}.) Add this to your authenticator app:`);
    console.log(`  ${uri}`);
    return;
  }
  console.log('  Scan this QR code with your authenticator app:');
  console.log('');
  console.log(qr.createASCII(1, 4).split('\n').map(line => `  ${line}`).join('\n'));
  if (imageFile) {
    writeFileAtomic(imageFile, Buffer.from(qr.createDataURL(6, 4).split(',')[1], 'base64'));
    console.log(`  The same QR code as an image: ${imageFile}`);
  }
}

async function handleShowTotp(): Promise<void> {
  const config = loadConfig();
  if (!config) {
    console.error('ClawChats not configured. Run: openclaw clawchats setup <token>');
    return;
  }
  if (!config.totp?.secret) {
    console.error('No TOTP secret found. Run: openclaw clawchats reauth to set one up first.');
    return;
  }
  console.log('');
  console.log('Your TOTP secret (account-level, keep this safe):');
  console.log('');
  console.log(`  ${config.totp.secret}`);
  console.log('');
  console.log('To reuse this on a new gateway:');
  console.log('  1. Generate a setup token at login.clawchats.ai/dashboard');
  console.log('  2. On the new machine: openclaw clawchats setup <token>');
  console.log('  3. When prompted for a TOTP secret, paste the value above');
  console.log('');
}

/** `openclaw clawchats devices [revoke <id|label>]` */
async function handleDevices(action?: string, target?: string): Promise<void> {
  const out = (line: string) => console.log(line);
  if (action === undefined) { listDevices(CONFIG_FILE, out); return; }
  if (action !== 'revoke' || !target) {
    console.error('Usage: openclaw clawchats devices            (list paired browsers)');
    console.error('       openclaw clawchats devices revoke <id|label>');
    process.exitCode = 1;
    return;
  }
  if (!revokeDevice(CONFIG_FILE, target, out)) process.exitCode = 1;
}

/** `openclaw clawchats show-fingerprint`: read from peer-key.json, never creating it. */
async function handleShowFingerprint(): Promise<void> {
  let publicKey: string | null = null;
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, 'data', 'peer-key.json'), 'utf8')) as { privateKey: string };
    publicKey = crypto.createPublicKey(crypto.createPrivateKey({ key: Buffer.from(saved.privateKey, 'base64'), format: 'der', type: 'pkcs8' }))
      .export({ format: 'der', type: 'spki' }).toString('base64');
  } catch { /* no key yet */ }
  if (!showFingerprint(publicKey, (line) => console.log(line))) process.exitCode = 1;
}

// ---------------------------------------------------------------------------
// Agent-driven TOTP setup (setup-totp + verify-totp)
// ---------------------------------------------------------------------------

async function handleSetupTotp(): Promise<void> {
  const config = loadConfig();
  if (!config) {
    console.error('ClawChats not configured. Run: openclaw clawchats setup <token> --skip-totp');
    return;
  }
  if (config.schemaVersion >= 2 && config.totp) {
    console.error('TOTP already active. Use: openclaw clawchats reauth to reset.');
    return;
  }

  // Idempotency: reuse pending secret if generated within the last 24 hours.
  // Prevents stale-secret issues when the agent retries or the user reruns the command.
  const PENDING_TTL_MS = 24 * 60 * 60 * 1000;
  let totpSecret: string;
  const existing = config.totpPending;
  if (existing?.secret && existing.generatedAt) {
    const age = Date.now() - new Date(existing.generatedAt).getTime();
    if (age < PENDING_TTL_MS) {
      totpSecret = existing.secret;
    } else {
      // Expired — generate a fresh one
      totpSecret = process.env.CLAWCHATS_DEV_TOTP_SECRET || generateTotpSecret();
      updateConfig(CONFIG_FILE, (c) => { c.totpPending = { secret: totpSecret, generatedAt: new Date().toISOString() }; });
    }
  } else {
    totpSecret = process.env.CLAWCHATS_DEV_TOTP_SECRET || generateTotpSecret();
    updateConfig(CONFIG_FILE, (c) => { c.totpPending = { secret: totpSecret, generatedAt: new Date().toISOString() }; });
  }

  const formatted = totpSecret.match(/.{1,4}/g)?.join(' ') || totpSecret;

  console.log('');
  console.log('  🔐 ClawChats Two-Factor Authentication Setup');
  console.log('');
  // Agent-driven: the agent can't show a terminal drawing reliably, so the QR is also saved as an image
  await printTotpQr(totpSecret, config.google?.authorizedEmail || config.userId, TOTP_QR_IMAGE);
  console.log('');
  console.log(`  Or enter manually: ${formatted}`);
  console.log('');
  console.log('  Once added, verify with:');
  console.log('    openclaw clawchats verify-totp <6-digit-code>');
  console.log('');
}

async function handleVerifyTotp(code: string): Promise<void> {
  const config = loadConfig();
  if (!config) {
    console.error('ClawChats not configured. Run: openclaw clawchats setup <token> --skip-totp');
    return;
  }
  if (config.schemaVersion >= 2 && config.totp) {
    console.error('TOTP already active. Use: openclaw clawchats reauth to reset.');
    return;
  }
  if (!config.totpPending?.secret) {
    console.error('No pending TOTP secret. Run: openclaw clawchats setup-totp first.');
    return;
  }

  const step = verifyTotp(code.trim(), config.totpPending.secret, 0);
  if (step < 0) {
    console.error('  ❌ Invalid code. Make sure you scanned the correct QR code and try again.');
    console.error('     Run: openclaw clawchats verify-totp <new-code>');
    process.exit(1);
  }

  // Generate backup codes and session secret; finalize the config as it is on disk now
  const { codes, hashes } = generateBackupCodes();
  const sessionSecret = generateSessionSecret();
  const secret = config.totpPending.secret;
  const saved = updateConfig(CONFIG_FILE, (c) => {
    c.totp = {
      secret,
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      enabledAt: new Date().toISOString(),
    };
    c.sessionSecret = sessionSecret;
    c.devices = []; // new secrets: every browser pairs again
    c.backupCodeHashes = hashes;
    c.schemaVersion = 2;
    delete c.totpPending;
  });
  if (!saved) {
    console.error('  The ClawChats config is gone (was it reset?). Run setup again.');
    process.exit(1);
  }
  try { fs.unlinkSync(TOTP_QR_IMAGE); } catch { /* never written or already deleted */ }

  console.log('');
  console.log('  🔑 Backup codes (save these somewhere safe — one-time use):');
  for (const backupCode of codes) {
    console.log(`     ${backupCode}`);
  }
  console.log('');
  console.log('  ⚠️  These codes will NOT be shown again.');

  console.log('');
  console.log('  ✅ Two-factor authentication enabled!');
  console.log('');
  console.log('  Restart the gateway to apply:');
  console.log('    openclaw gateway restart');
  console.log('');
}

async function handleReauth(): Promise<void> {
  const config = loadConfig();
  if (!config) {
    console.error('ClawChats not configured. Run: openclaw clawchats setup <token>');
    return;
  }

  console.log('🔐 Re-initializing ClawChats authentication...');
  console.log('');
  console.log('  ⚠️  This will unpair every browser.');
  console.log('  All connected browsers will need to pair again with a code.');
  console.log('');

  const success = await enrollTotp(config);
  if (success) {
    console.log('  All paired browsers have been removed.');
    console.log('  Restart the gateway for changes to take effect: systemctl --user restart openclaw-gateway');
  }
}

async function handleExportHistory(api: PluginApi, mode?: string): Promise<void> {
  if (mode !== undefined && mode !== 'check') {
    console.error(`Unknown option "${mode}". Use: openclaw clawchats export-history [check]`);
    process.exitCode = 1;
    return;
  }
  const gwCfg = (api as unknown as { config?: Record<string, unknown> }).config;
  const gw = gwCfg?.['gateway'] as Record<string, unknown> | undefined;
  const token = ((gw?.['auth'] as Record<string, unknown> | undefined)?.['token'] as string | undefined) || loadConfig()?.gatewayToken || '';
  if (!token) {
    console.error('No gateway token found. Is ClawChats set up? (openclaw clawchats setup <token>)');
    process.exitCode = 1;
    return;
  }
  const port = (gw?.['port'] as number | undefined) || DEFAULT_GATEWAY_PORT;
  // @ts-expect-error — server/ is plain JS with no .d.ts
  const serverModule: { exportHistory: (o: Record<string, unknown>) => Promise<{ exported: number }> } = await import('../server/history-export.js');
  try {
    await serverModule.exportHistory({
      dataDir: path.join(CONFIG_DIR, 'data'),
      stateDir: path.dirname(CONFIG_DIR),
      gatewayUrl: process.env.GATEWAY_WS_URL || `ws://127.0.0.1:${port}`,
      token,
      check: mode === 'check',
    });
  } catch (err) {
    console.error(`export-history failed: ${(err as Error).message}`);
    process.exitCode = 1;
  }
}

async function handleImportDates(): Promise<void> {
  // @ts-expect-error — server/ is plain JS with no .d.ts
  const mod: { importLegacyThreadDates: (dataDir: string) => { found: number; imported: number } } = await import('../server/store/legacy-threads.js');
  try {
    const { found, imported } = mod.importLegacyThreadDates(path.join(CONFIG_DIR, 'data'));
    console.log(`Chat creation dates: ${found} found in the old ClawChats databases, ${imported} new imported.`);
  } catch (err) {
    console.error(`import-dates failed: ${(err as Error).message}`);
    process.exitCode = 1;
  }
}

async function handleStatus(loadedConfig?: unknown): Promise<void> {
  await handleServiceStatus();
  printHandoffStatus(loadedConfig);
}

/**
 * The handoff allowlist as the gateway config says it, so a misconfiguration shows without reading code. Uses the config
 * OpenClaw loaded for this CLI run ($include and JSON5 resolved, as handoff sees it); reading openclaw.json raw said
 * "not configured" for an included allowlist (QA r2). Raw file only when the host passes no config.
 */
function printHandoffStatus(loadedConfig?: unknown): void {
  let oc: unknown = loadedConfig;
  if (!oc || typeof oc !== 'object') {
    try { oc = JSON.parse(fs.readFileSync(gatewayConfigPath(), 'utf8')); } catch {
      console.log('Handoff allowlist: unknown (could not read the gateway config)');
      return;
    }
  }
  for (const line of (describeAllowlist as (c: unknown, id: string) => string[])(oc, PLUGIN_ID)) console.log(line);
}

async function handleServiceStatus(): Promise<void> {
  // CLI runs in a separate process — module-level vars are null here.
  // Query the live service via the health endpoint instead.
  const configured = loadConfig() !== null;
  let runtime: { pid: number; healthPort: number; startedAt: string };
  try {
    runtime = JSON.parse(fs.readFileSync(RUNTIME_FILE, 'utf8'));
  } catch {
    console.log('ClawChats: the service is not running.');
    console.log(configured
      ? '  The gateway starts it with the plugin. Check: openclaw plugins inspect connector — then openclaw plugins reload connector'
      : `  ${SETUP_HINT}`);
    return;
  }

  // Verify PID is alive
  try {
    process.kill(runtime.pid, 0);
  } catch {
    console.log('ClawChats: the service is not running (stale runtime file).');
    try { fs.unlinkSync(RUNTIME_FILE); } catch { /* ignore */ }
    return;
  }

  // Query health endpoint
  try {
    const body = await new Promise<string>((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${runtime.healthPort}/status`, (res) => {
        let data = '';
        res.on('data', (chunk: Buffer) => { data += chunk; });
        res.on('end', () => resolve(data));
      });
      req.on('error', reject);
      req.setTimeout(3000, () => { req.destroy(); reject(new Error('timeout')); });
    });

    const status = JSON.parse(body) as {
      version: string;
      uptime: number;
      state?: ServiceState;
      error?: string;
      gateway: { connected: boolean };
      signaling: { connected: boolean };
      clients: { active: number };
    };

    console.log(`ClawChats Plugin v${status.version}`);
    if (status.state === 'waiting-setup') {
      console.log('State: waiting for setup');
      console.log(`  ${SETUP_HINT}`);
      return;
    }
    if (status.state === 'failed') {
      console.log('State: failed to start');
      console.log(`  ${status.error || 'unknown error'}`);
      console.log('  After fixing it: openclaw plugins reload connector');
      return;
    }
    if (status.state === 'starting') console.log('State: starting');
    console.log(`Uptime: ${Math.floor(status.uptime)}s`);
    console.log(`Gateway: ${status.gateway.connected ? 'connected' : 'disconnected'}`);
    console.log(`Signaling: ${status.signaling.connected ? 'connected' : 'disconnected'}`);
    console.log(`Clients: ${status.clients.active}`);
  } catch {
    console.log('ClawChats: the service is running but did not answer (could not reach it).');
  }
}

async function handleReset(): Promise<void> {
  try {
    // Config first: a running service then refuses (and signs out) every browser at once
    fs.rmSync(CONFIG_FILE, { force: true });
    fs.rmSync(CONFIG_DIR, { recursive: true, force: true });
    console.log('ClawChats data removed. Plugin disconnected.');
  } catch (e) {
    console.error(`Reset failed: ${(e as Error).message}`);
  }
}

async function handleImport(sourcePath: string): Promise<void> {
  const resolvedSource = path.resolve(sourcePath);

  if (!fs.existsSync(resolvedSource)) {
    console.error(`Source path not found: ${resolvedSource}`);
    return;
  }

  const stat = fs.statSync(resolvedSource);
  if (!stat.isDirectory()) {
    console.error(`Source must be a directory: ${resolvedSource}`);
    return;
  }

  // Destination: ~/.openclaw/clawchats/data/
  const destDataDir = path.join(CONFIG_DIR, 'data');
  fs.mkdirSync(destDataDir, { recursive: true });

  // Import .db files
  const dbFiles = fs.readdirSync(resolvedSource).filter(f => f.endsWith('.db'));

  if (dbFiles.length === 0) {
    console.log('No .db files found in source directory.');
  } else {
    console.log(`Importing ${dbFiles.length} database(s) from ${resolvedSource}...`);
    let imported = 0;
    let skipped = 0;

    for (const file of dbFiles) {
      const src = path.join(resolvedSource, file);
      const dst = path.join(destDataDir, file);

      fs.copyFileSync(src, dst);
      console.log(`  ✓ ${file}`);
      imported++;
    }

    console.log(`Databases: ${imported} imported.`);
  }

  // Import .json config files (workspaces.json, settings.json, etc.)
  const jsonFiles = fs.readdirSync(resolvedSource).filter(f => f.endsWith('.json'));

  if (jsonFiles.length > 0) {
    for (const file of jsonFiles) {
      const src = path.join(resolvedSource, file);
      const dst = path.join(destDataDir, file);
      fs.copyFileSync(src, dst);
      console.log(`  ✓ ${file}`);
    }
  }

  // Also try to migrate config.json from the parent directory
  // e.g. if source is ~/.openclaw/clawchats/data/, config is at ~/.openclaw/clawchats/config.json
  const parentConfigPath = path.join(path.dirname(resolvedSource), 'config.json');
  if (fs.existsSync(parentConfigPath)) {
    try {
      writeFileAtomic(CONFIG_FILE, fs.readFileSync(parentConfigPath));
      console.log('  ✓ config.json (plugin credentials migrated)');
    } catch (e) {
      console.error(`  Failed to migrate config.json: ${(e as Error).message}`);
    }
  }

  console.log('Done.');
}

// ---------------------------------------------------------------------------
// Plugin definition
// ---------------------------------------------------------------------------

const plugin: OpenClawPluginDefinition = {
  id: PLUGIN_ID,
  name: 'ClawChats',
  description: 'Connects your gateway to ClawChats via WebRTC P2P',

  register(api: PluginApi) {

    // Background service: signaling + gateway bridge + future WebRTC
    api.registerService({
      id: 'connector-service',
      start: (ctx) => startClawChats(ctx, api),
      stop: (ctx) => stopClawChats(ctx),
    });

    // clawchats.chats.list: the sidebar (projects → chats) for non-browser clients, e.g. omi-server driving the
    // Even G2 glasses. Read-only; the roster goes through the same lens as a browser's (server/chats-list.js).
    api.registerGatewayMethod?.('clawchats.chats.list', async ({ respond }) => {
      if (!app) { respond(false, undefined, { code: 'UNAVAILABLE', message: 'ClawChats connector is not running yet' }); return; }
      try { respond(true, await app.chatsList()); }
      catch (e) { respond(false, undefined, { code: 'UNAVAILABLE', message: (e as Error).message }); }
    }, { scope: 'operator.read' });

    // clawchats.omi.config: Settings → Wearables → Omi (home chat + which agents a voice call can be handed to, and
    // their chats) for omi-server. Read-only; only the validated `omi` section of the settings, nothing else.
    api.registerGatewayMethod?.('clawchats.omi.config', async ({ respond }) => {
      if (!app) { respond(false, undefined, { code: 'UNAVAILABLE', message: 'ClawChats connector is not running yet' }); return; }
      try { respond(true, app.omiConfig()); }
      catch (e) { respond(false, undefined, { code: 'UNAVAILABLE', message: (e as Error).message }); }
    }, { scope: 'operator.read' });

    // `switch_agent` agent tool (server/omi-switch.js): put him through to another agent on an Omi call. omi-server makes
    // the switch and says how it went through clawchats.omi.switched.
    const switchDesk = createSwitchDesk();
    api.registerGatewayMethod?.('clawchats.omi.switched', async ({ params, respond }) => {
      try { respond(true, switchDesk.report(params)); }
      catch (e) { respond(false, undefined, { code: 'INVALID_REQUEST', message: (e as Error).message }); }
    }, { scope: 'operator.write' });
    api.registerTool?.(switchAgentTool(() => app?.omiConfig() ?? null, switchDesk), { name: 'switch_agent', promptGuidance: SWITCH_GUIDANCE });

    // CLI commands
    api.registerCli((ctx) => {
      const cmd = ctx.program.command('clawchats');

      cmd.command('setup <token>')
        .description('Set up ClawChats with a setup token (interactive — prompts for TOTP)')
        .action((token: unknown) => handleSetup(String(token), {}));

      cmd.command('setup-agent <token>')
        .description('Set up ClawChats non-interactively for agent-driven installs (skips TOTP — run setup-totp + verify-totp separately)')
        .action((token: unknown) => handleSetup(String(token), { skipTotp: true }));

      cmd.command('status')
        .description('Show ClawChats connection status')
        .action(() => handleStatus(ctx.config));

      cmd.command('setup-totp')
        .description('Generate TOTP QR code for agent-driven 2FA setup (run after setup --skip-totp)')
        .action(() => handleSetupTotp());

      cmd.command('verify-totp <code>')
        .description('Verify TOTP code and finalize 2FA setup (agent-driven flow)')
        .action((code: unknown) => handleVerifyTotp(String(code)));

      cmd.command('reauth')
        .description('Reset two-factor authentication (new TOTP secret + invalidate sessions)')
        .action(() => handleReauth());

      cmd.command('show-totp')
        .description('Show your TOTP secret (use when adding ClawChats to a second gateway)')
        .action(() => handleShowTotp());

      cmd.command('devices [action] [target]')
        .description('List the browsers paired with this gateway; "devices revoke <id|label>" signs one out and unpairs it')
        .action((action: unknown, target: unknown) => handleDevices(action === undefined ? undefined : String(action), target === undefined ? undefined : String(target)));

      cmd.command('show-fingerprint')
        .description("Show this connector's key fingerprint, to compare with the one ClawChats shows when you pair a browser")
        .action(() => handleShowFingerprint());

      cmd.command('reset')
        .description('Disconnect and remove all ClawChats data')
        .action(() => handleReset());

      cmd.command('export-history [check]')
        .description('Export ClawChats chats the gateway has no history for, for the gateway importer ("check" = report only)')
        .action((mode: unknown) => handleExportHistory(api, mode === undefined ? undefined : String(mode)));

      cmd.command('import-dates')
        .description('Copy chat creation dates from the old ClawChats databases (one-off migration; safe to re-run)')
        .action(() => handleImportDates());

      cmd.command('import <path>')
        .description('Import databases and config from a folder (e.g. migrate from old data directory)')
        .action((srcPath: unknown) => handleImport(String(srcPath)));
    }, { commands: ['clawchats'] });

    // Slash command for status from any channel
    api.registerCommand({
      name: 'clawchats',
      description: 'Show ClawChats tunnel status',
      handler: () => ({ text: formatStatus() }),
    });

    // `handoff` agent tool: a HANDOFF_* secret piped once into a local command (owner turns only)
    (registerHandoffJs as (a: PluginApi, o: { stateDir: string; pluginId: string }) => void)(api, { stateDir: stateRoot(), pluginId: PLUGIN_ID });

    // `clawchats_link` agent tool: a link that opens a chat in ClawChats (server/chat-link.js)
    (registerChatLinkJs as (a: PluginApi, get: () => unknown) => void)(api, () => app?.chatLinks ?? null);

    // Progress-card reminder for claude-cli chats, which OpenClaw doesn't remind (opt-in: allowConversationAccess)
    _progressReminder = (registerProgressReminderJs as (a: PluginApi, id: string) => string)(api, PLUGIN_ID);
    // Project instructions from ClawChats' Project settings, added to that project's chats (same opt-in)
    _projectInstructions = (registerProjectInstructionsJs as (a: PluginApi, id: string, get: () => unknown) => string)(
      api, PLUGIN_ID, () => (app as unknown as { projectInstructions?: unknown } | null)?.projectInstructions);
  },
};

export default plugin;
