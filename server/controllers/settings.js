import fs from 'node:fs';
import path from 'node:path';
import { send } from '../util/http.js';

// Same rule as omi-server (server.ts CHAT_KEY) and the phone: a key they would drop is never handed out.
const SESSION_KEY = /^agent:([A-Za-z0-9_-]{1,64}):[\x21-\x7E]{1,200}$/;
const MAX_ROWS = 20;
const MAX_NAMES = 10;

/**
 * The Omi section of the settings (`omi`), as non-browser clients may see it (omi-server, through the
 * clawchats.omi.config gateway method): the home chat and the handoff list, validated. Anything malformed is
 * dropped, never passed on: a handoff row whose chat isn't that agent's chat would route a voice call to an agent
 * the user didn't pick.
 *   { homeChat?: string, handoff: [{ agent, chat, names: string[] }] }
 */
export function sanitizeOmi(raw) {
  const out = { handoff: [] };
  if (!raw || typeof raw !== 'object') return out;
  if (typeof raw.homeChat === 'string' && SESSION_KEY.test(raw.homeChat)) out.homeChat = raw.homeChat;
  const seen = new Set();
  for (const row of Array.isArray(raw.handoff) ? raw.handoff : []) {
    if (out.handoff.length >= MAX_ROWS) break;
    if (!row || typeof row !== 'object' || typeof row.agent !== 'string' || typeof row.chat !== 'string') continue;
    const m = SESSION_KEY.exec(row.chat);
    if (!m || m[1] !== row.agent || seen.has(row.agent)) continue;
    const names = [];
    for (const n of Array.isArray(row.names) ? row.names : []) {
      if (typeof n !== 'string') continue;
      const v = n.trim().toLowerCase().replace(/\s+/g, ' ');
      if (v && v.length <= 40 && !names.includes(v)) names.push(v);
      if (names.length >= MAX_NAMES) break;
    }
    seen.add(row.agent);
    out.handoff.push({ agent: row.agent, chat: row.chat, names });
  }
  return out;
}

/**
 * Factory that returns settings GET/PUT handlers bound to a specific settings file path.
 * Keeps file I/O out of the HTTP router (server/index.js).
 */
export function createSettingsHandlers(settingsFile) {
  function read() {
    try {
      if (!fs.existsSync(settingsFile)) return {};
      const v = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    } catch {
      return {};
    }
  }

  function handleGetSettings(req, res) {
    send(res, 200, read());
  }

  // PUT merges by top-level key: each save sends the keys it owns, and keys it doesn't know (another feature's,
  // another client's) survive. Before 2026-12-21 the body replaced the file, so the web app's save
  // ({assistantName, chatOrder, hints}) wiped everything else.
  async function handleSaveSettings(req, res, parseBody) {
    const body = await parseBody(req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      send(res, 400, { error: 'settings must be a JSON object' });
      return;
    }
    const merged = { ...read(), ...body };
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    const tmp = `${settingsFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(merged, null, 2));
    fs.renameSync(tmp, settingsFile);
    send(res, 200, { ok: true });
  }

  /** clawchats.omi.config: only the validated `omi` section, nothing else from the file. */
  function omiConfig() {
    return sanitizeOmi(read().omi);
  }

  return { handleGetSettings, handleSaveSettings, omiConfig };
}
