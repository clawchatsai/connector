import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { serveOnce, sweep, handoffTool, auditLog, NAME_RE, TTL_MS, parseAllowlist, patternMatches, describeAllowlist } from './handoff.js';
import { copyTools, defaultContact, ALWAYS_OFF } from './peer/contact-policy.js';

const run = promisify(execFile);
const linux = process.platform === 'linux';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-test-'));
const SECRET = 'hunter2-not-real';
const done = () => { let r; const p = new Promise(res => { r = res; }); return { p, r }; };

test('serves the value once, then the pipe is gone and the buffer zeroed', { skip: !linux }, async () => {
  const root = tmp(), buf = Buffer.from(SECRET), d = done();
  const { fifo, expiresAtMs } = serveOnce(buf, { root, onDone: d.r });
  assert.equal(fs.statSync(fifo).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(fifo)).mode & 0o777, 0o700);
  assert.ok(expiresAtMs > Date.now() + TTL_MS - 5000);
  const { stdout } = await run('sh', ['-c', `wc -c < ${fifo}`]);
  assert.equal(stdout.trim(), String(SECRET.length));
  const info = await d.p;
  assert.equal(info.outcome, 'read');
  assert.equal(info.bytes, SECRET.length);
  assert.ok(info.openers.some(o => /wc -c/.test(o.parent) || /sh -c/.test(o.cmd)), JSON.stringify(info.openers));
  assert.ok(buf.every(b => b === 0));
  assert.equal(fs.existsSync(fifo), false);
  await assert.rejects(run('sh', ['-c', `cat < ${fifo}`]));
  fs.rmSync(root, { recursive: true });
});

test('an unread pipe expires', { skip: !linux }, async () => {
  const root = tmp(), buf = Buffer.from(SECRET), d = done();
  const { fifo } = serveOnce(buf, { root, ttlMs: 120, onDone: d.r });
  assert.equal((await d.p).outcome, 'expired');
  assert.equal(fs.existsSync(fifo), false);
  assert.equal(fs.existsSync(path.dirname(fifo)), false);
  assert.ok(buf.every(b => b === 0));
  fs.rmSync(root, { recursive: true });
});

test('sweep removes only pipes older than the TTL', () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, 'h-old')); fs.mkdirSync(path.join(root, 'h-new')); fs.mkdirSync(path.join(root, 'other'));
  const old = (Date.now() - TTL_MS - 60_000) / 1000;
  fs.utimesSync(path.join(root, 'h-old'), old, old);
  assert.equal(sweep(root), 1);
  assert.deepEqual(fs.readdirSync(root).sort(), ['h-new', 'other']);
  fs.rmSync(root, { recursive: true });
});

const tool = (over = {}) => {
  const events = [], resolved = [];
  const t = handoffTool({
    resolve: async refs => { resolved.push(...refs); return new Map(refs.map(r => [r.id, r.id === 'HANDOFF_GONE' ? undefined : SECRET])); },
    audit: e => events.push(e),
    serve: (buf, { onDone }) => { setImmediate(() => { buf.fill(0); onDone({ fifo: '/run/x/fifo', outcome: 'read', bytes: 1, openers: [] }); }); return { fifo: '/run/x/fifo', expiresAtMs: 0 }; },
    ...over,
  });
  return { t, events, resolved };
};

test('offered only on the owner\'s own unsandboxed turns', () => {
  const { t } = tool();
  assert.equal(t.contextVersion, 2);
  assert.equal(t.create({ senderIsOwner: false }), null); // contact copies, guests, other people on channels
  assert.equal(t.create({}), null); // a host that doesn't say (owner bit missing)
  assert.equal(t.create({ senderIsOwner: true, sandboxed: true }), null);
  assert.equal(t.create({ senderIsOwner: true, sandbox: { run() {} } }), null);
  const made = t.create({ senderIsOwner: true });
  assert.equal(made.name, 'handoff');
  assert.equal(made.catalogMode, 'direct-only');
  assert.match(made.description, /secrets delete/);
  assert.match(made.description, /HANDOFF_/);
  assert.match(made.description.split('. ')[0], /^Password typed into a command on this machine/, 'the first line decides which mechanism: deferred catalogs show only it');
});

test('serves only HANDOFF_* entries: web keys never resolve', async () => {
  const { t, resolved, events } = tool();
  const x = t.create({ senderIsOwner: true });
  for (const name of ['OPENAI_API_KEY', 'HANDOFF_', 'handoff_x', 'HANDOFF_X;rm', '']) {
    const r = await x.execute('1', { name, reason: 'r' });
    assert.equal(r.details.status, 'refused', name);
  }
  assert.equal(resolved.length, 0);
  assert.ok(events.every(e => e.ev === 'refused'));
  assert.ok(NAME_RE.test('HANDOFF_VAULTWARDEN_BOT'));
});

test('a ready pipe; the value never reaches the result or the audit log', async () => {
  const root = tmp(), file = path.join(root, 'clawchats', 'handoff-audit.log');
  const { t, resolved } = tool({ audit: auditLog(file) });
  let checked = 0;
  const x = t.create({ senderIsOwner: true, sessionKey: 'agent:main:dashboard:a', config: { secrets: { defaults: { store: 'team' } } }, assertInvocationCurrent: () => { checked++; } });
  const r = await x.execute('1', { name: 'HANDOFF_VAULT', reason: 'bw unlock --passwordfile' });
  assert.equal(r.details.status, 'ready');
  assert.equal(r.details.usage, 'cmd < /run/x/fifo');
  assert.match(r.details.then, /secrets delete HANDOFF_VAULT/);
  assert.deepEqual(resolved[0], { source: 'store', provider: 'team', id: 'HANDOFF_VAULT' });
  assert.equal(checked, 1);
  await new Promise(r => setImmediate(r));
  const log = fs.readFileSync(file, 'utf8');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const lines = log.trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(lines.map(l => l.ev), ['requested', 'delivered']);
  assert.equal(lines[1].reason, undefined, 'the pipe outcome is the event, not a second reason');
  assert.ok(!log.includes(SECRET) && !JSON.stringify(r).includes(SECRET));
  const gone = await x.execute('2', { name: 'HANDOFF_GONE', reason: 'r' });
  assert.equal(gone.details.status, 'missing');
  assert.match(gone.details.next, /action: "request", name: "HANDOFF_GONE", allowedHosts: \[\]/);
  assert.match(gone.details.next, /dispatch_action/);
  assert.match(gone.details.next, /Never ask for the value in chat/);
  const thrown = await tool({ resolve: async () => { throw new Error(`boom ${SECRET}`); } }).t.create({ senderIsOwner: true }).execute('3', { name: 'HANDOFF_X', reason: 'r' });
  assert.equal(thrown.details.status, 'missing');
  assert.ok(!JSON.stringify(thrown).includes(SECRET));
  fs.rmSync(root, { recursive: true });
});

test('every contact copy denies handoff, whatever its card allows', () => {
  assert.ok(ALWAYS_OFF.includes('handoff'));
  for (const access of ['restricted', 'trusted', 'full']) for (const commands of ['off', 'basic', 'ask', 'auto']) {
    const c = { ...defaultContact(access), commands, tools: ['handoff', 'secrets', 'exec', 'read', 'web_fetch'] };
    const t = copyTools(c);
    assert.ok(t.deny.includes('handoff'), `${access}/${commands}`);
    assert.ok(!t.alsoAllow.includes('handoff'), `${access}/${commands}`);
  }
});

// ── Per-agent scope (plugins.entries.connector.config.handoff.allow) ──

const withAllow = (allow, extra = {}) => ({ plugins: { entries: { connector: { config: { handoff: { allow } } } } }, ...extra });
const ALLOW = { main: ['*'], homiafinance: ['HANDOFF_HOMIADB_FINANCE_RO'], ops: ['HANDOFF_HOMIADB_FINANCE_*'] };
const call = async (t, agentId, name, config, ctx = {}) =>
  (await t.create({ senderIsOwner: true, agentId, sessionKey: `agent:${agentId}:dashboard:x`, config, ...ctx }).execute('1', { name, reason: 'psql' })).details;

test('no allowlist: every agent with the tool opens any entry, as before', async () => {
  for (const config of [{}, { plugins: { entries: { connector: { config: {} } } } }, { plugins: { entries: { connector: { config: { handoff: {} } } } } }]) {
    const { t, resolved } = tool();
    for (const agentId of ['main', 'homiafinance', 'anyone', undefined]) assert.equal((await call(t, agentId, 'HANDOFF_VAULTWARDEN_BOT', config)).status, 'ready', String(agentId));
    assert.equal(resolved.length, 4);
  }
});

test('allowlisted: main opens anything, homiafinance only its entry', async () => {
  const { t, resolved } = tool(), config = withAllow(ALLOW);
  for (const name of ['HANDOFF_VAULTWARDEN_BOT', 'HANDOFF_HOMIADB_HOMIADEV', 'HANDOFF_HOMIADB_FINANCE_RO']) assert.equal((await call(t, 'main', name, config)).status, 'ready', name);
  assert.equal((await call(t, 'homiafinance', 'HANDOFF_HOMIADB_FINANCE_RO', config)).status, 'ready');
  assert.deepEqual(resolved.map(r => r.id), ['HANDOFF_VAULTWARDEN_BOT', 'HANDOFF_HOMIADB_HOMIADEV', 'HANDOFF_HOMIADB_FINANCE_RO', 'HANDOFF_HOMIADB_FINANCE_RO']);
});

test('a refusal never touches the store and reads the same whether or not the entry exists', async () => {
  const { t, resolved, events } = tool(), config = withAllow(ALLOW);
  const strip = (d, name) => JSON.stringify(d).replaceAll(name, '<NAME>');
  // HANDOFF_GONE is the fake store's missing entry: an existing and a missing name must be indistinguishable
  const outs = [];
  for (const name of ['HANDOFF_VAULTWARDEN_BOT', 'HANDOFF_HOMIADB_HOMIADEV', 'HANDOFF_GONE']) {
    const d = await call(t, 'homiafinance', name, config);
    assert.equal(d.status, 'refused', name);
    assert.match(d.error, new RegExp(`^Agent homiafinance may not open ${name}: .*plugins\\.entries\\.connector\\.config\\.handoff\\.allow`));
    assert.deepEqual(d.allowed, ['HANDOFF_HOMIADB_FINANCE_RO'], 'the effective list shows in the refusal');
    assert.doesNotMatch(JSON.stringify(d), /secrets|request"|not stored/, 'no nudge to request the entry');
    outs.push(strip(d, name));
  }
  assert.equal(new Set(outs).size, 1, 'identical refusals for existing and missing entries');
  assert.equal(resolved.length, 0, 'the store resolver is never called for a refused request');
  assert.deepEqual(events.map(e => [e.ev, e.cause, e.agentId, e.name]), [
    ['refused', 'allowlist', 'homiafinance', 'HANDOFF_VAULTWARDEN_BOT'],
    ['refused', 'allowlist', 'homiafinance', 'HANDOFF_HOMIADB_HOMIADEV'],
    ['refused', 'allowlist', 'homiafinance', 'HANDOFF_GONE'],
  ]);
});

test('an agent not listed, or a run with no agent id, opens nothing once an allowlist exists', async () => {
  const { t, resolved } = tool(), config = withAllow(ALLOW);
  const d = await call(t, 'homiagsuite', 'HANDOFF_HOMIADB_FINANCE_RO', config);
  assert.equal(d.status, 'refused');
  assert.match(d.error, /homiagsuite has no entries in the allowlist/);
  assert.equal((await call(t, undefined, 'HANDOFF_HOMIADB_FINANCE_RO', config)).status, 'refused');
  assert.equal((await call(t, '', 'HANDOFF_HOMIADB_FINANCE_RO', config)).status, 'refused');
  assert.equal((await call(t, 'x', 'HANDOFF_A', withAllow({}))).status, 'refused', 'an empty allowlist denies everyone');
  assert.equal(resolved.length, 0);
});

test('identity is the runtime agentId: tool arguments cannot choose it', async () => {
  const { t, resolved } = tool(), config = withAllow(ALLOW);
  const x = t.create({ senderIsOwner: true, agentId: 'homiafinance', config });
  const d = (await x.execute('1', { name: 'HANDOFF_VAULTWARDEN_BOT', reason: 'r', agentId: 'main', agent: 'main', sessionKey: 'agent:main:main' })).details;
  assert.equal(d.status, 'refused');
  assert.match(d.error, /^Agent homiafinance /);
  assert.equal(resolved.length, 0);
  assert.equal(x.parameters.additionalProperties, false, 'the schema rejects extra arguments before execute');
});

test('a sub-session runs under its agent\'s id and gets that agent\'s scope', async () => {
  // the gateway runs a spawned session as its target agent (agent:<id>:subagent:<uuid>); scope follows agentId, not the key
  const { t } = tool(), config = withAllow(ALLOW);
  const sub = { sessionKey: 'agent:homiafinance:subagent:0b1c' };
  assert.equal((await call(t, 'homiafinance', 'HANDOFF_VAULTWARDEN_BOT', config, sub)).status, 'refused');
  assert.equal((await call(t, 'homiafinance', 'HANDOFF_HOMIADB_FINANCE_RO', config, sub)).status, 'ready');
});

test('prefix patterns match only names with that literal prefix', () => {
  assert.ok(patternMatches('HANDOFF_HOMIADB_FINANCE_*', 'HANDOFF_HOMIADB_FINANCE_RO'));
  assert.ok(patternMatches('HANDOFF_HOMIADB_FINANCE_*', 'HANDOFF_HOMIADB_FINANCE_'));
  assert.ok(!patternMatches('HANDOFF_HOMIADB_FINANCE_*', 'HANDOFF_HOMIADB_FINANCEX'));
  assert.ok(!patternMatches('HANDOFF_HOMIADB_FINANCE_*', 'HANDOFF_HOMIADB_FINANCE'));
  assert.ok(patternMatches('HANDOFF_HOMIADB_FINANCE*', 'HANDOFF_HOMIADB_FINANCEX'), 'without the underscore the prefix is wider, by design');
  assert.ok(!patternMatches('HANDOFF_HOMIADB_FINANCE_RO', 'HANDOFF_HOMIADB_FINANCE_ROX'), 'an exact name is exact');
  assert.ok(patternMatches('*', 'HANDOFF_ANY'));
});

test('a prefix rule serves through the tool too', async () => {
  const { t } = tool(), config = withAllow(ALLOW);
  assert.equal((await call(t, 'ops', 'HANDOFF_HOMIADB_FINANCE_APP', config)).status, 'ready');
  assert.equal((await call(t, 'ops', 'HANDOFF_HOMIADB_FINANCEX', config)).status, 'refused');
});

test('a malformed allowlist refuses every agent and never touches the store', async () => {
  const bad = [
    { handoff: 'yes' }, { handoff: [] }, { handoff: { allow: [] } }, { handoff: { allow: 'main' } }, { handoff: { allow: { main: '*' } } },
    { handoff: { allow: { main: ['HANDOFF_*_RO'] } } }, { handoff: { allow: { main: ['handoff_x'] } } }, { handoff: { allow: { main: [''] } } },
    { handoff: { allow: { main: ['**'] } } }, { handoff: { allow: { main: ['HANDOFF_A?'] } } }, { handoff: { allow: { main: [7] } } },
    { handoff: { allow: { 'bad id': ['*'] } } }, { handoff: { allow: { main: ['*'] }, deny: {} } },
    // one good entry next to a bad one: never half-parsed
    { handoff: { allow: { main: ['*'], homiafinance: ['HANDOFF_OK', 'nope'] } } },
    { handoff: null }, { handoff: { allow: null } }, { handoff: 5 }, { handoff: true },
  ];
  for (const cfg of bad) {
    const { t, resolved, events } = tool();
    const config = { plugins: { entries: { connector: { config: cfg } } } };
    for (const agentId of ['main', 'homiafinance']) {
      const d = await call(t, agentId, 'HANDOFF_OK', config);
      assert.equal(d.status, 'refused', JSON.stringify(cfg));
      assert.match(d.error, /handoff allowlist .* is invalid: .*serves nothing until it is fixed/);
    }
    assert.equal(resolved.length, 0, JSON.stringify(cfg));
    assert.ok(events.every(e => e.ev === 'refused' && e.cause === 'config'));
    assert.equal(parseAllowlist(cfg.handoff).configured, true);
    assert.ok(parseAllowlist(cfg.handoff).error, JSON.stringify(cfg));
  }
});

test('the manifest accepts any handoff value, so a mistake can never stop the gateway', () => {
  // a strict schema made the gateway exit 78/CONFIG on restart and keep the last good (possibly open) config while
  // running (QA r1 F1); the connector validates instead and refuses everything
  const m = JSON.parse(fs.readFileSync(new URL('../openclaw.plugin.json', import.meta.url), 'utf8'));
  const h = m.configSchema.properties.handoff;
  for (const k of ['type', 'properties', 'additionalProperties', 'required', 'pattern', 'items', 'propertyNames', 'enum']) assert.equal(h[k], undefined, k);
  assert.match(h.description, /INVALID/);
  assert.equal(m.configSchema.additionalProperties, true);
});

test('a malformed allowlist is logged loudly: at registration and once per distinct error on calls', async () => {
  const logs = [], registered = [];
  const api = { registerTool: (t, o) => registered.push([t, o]), logger: { error: m => logs.push(m) },
    config: { plugins: { entries: { connector: { config: { handoff: { allow: { main: ['bad pattern'] } } } } } } } };
  const { registerHandoff } = await import('./handoff.js');
  registerHandoff(api, { stateDir: tmp() });
  if (process.platform !== 'linux') return;
  assert.equal(registered.length, 1, 'the tool still registers (it refuses instead)');
  assert.equal(logs.length, 1);
  assert.match(logs[0], /handoff allowlist .* is invalid: .*bad pattern.*refuses every request/);
  const logged = [];
  const { t } = tool({ logError: m => logged.push(m) });
  const cfg = api.config;
  for (let i = 0; i < 3; i++) assert.equal((await call(t, 'main', 'HANDOFF_A', cfg)).status, 'refused');
  assert.equal(logged.length, 1, 'one line per distinct error, not per call');
  assert.equal((await call(t, 'main', 'HANDOFF_A', withAllow({ main: 'x' }))).status, 'refused');
  assert.equal(logged.length, 2);
  const quiet = [];
  registerHandoff({ ...api, logger: { error: m => quiet.push(m) }, config: withAllow(ALLOW) }, { stateDir: tmp() });
  assert.equal(quiet.length, 0, 'a valid allowlist logs nothing');
});

test('allowlist edits apply on the next call (read from the current runtime config)', async () => {
  const { t } = tool();
  let current = withAllow({ homiafinance: [] });
  const x = t.create({ senderIsOwner: true, agentId: 'homiafinance', getRuntimeConfig: () => current });
  assert.equal((await x.execute('1', { name: 'HANDOFF_HOMIADB_FINANCE_RO', reason: 'r' })).details.status, 'refused');
  current = withAllow({ homiafinance: ['HANDOFF_HOMIADB_FINANCE_RO'] });
  assert.equal((await x.execute('2', { name: 'HANDOFF_HOMIADB_FINANCE_RO', reason: 'r' })).details.status, 'ready');
});

test('the audit log names the agent on delivered and refused, never the value', async () => {
  const root = tmp(), file = path.join(root, 'audit.log');
  const { t } = tool({ audit: auditLog(file) }), config = withAllow(ALLOW);
  await call(t, 'homiafinance', 'HANDOFF_HOMIADB_FINANCE_RO', config);
  await call(t, 'homiafinance', 'HANDOFF_VAULTWARDEN_BOT', config);
  await new Promise(r => setImmediate(r));
  const raw = fs.readFileSync(file, 'utf8'), lines = raw.trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(lines.map(l => [l.ev, l.agentId, l.name, l.cause]), [
    ['requested', 'homiafinance', 'HANDOFF_HOMIADB_FINANCE_RO', undefined],
    ['refused', 'homiafinance', 'HANDOFF_VAULTWARDEN_BOT', 'allowlist'],
    ['delivered', 'homiafinance', 'HANDOFF_HOMIADB_FINANCE_RO', undefined],
  ]);
  assert.equal(lines[2].sessionKey, 'agent:homiafinance:dashboard:x');
  assert.ok(!raw.includes(SECRET));
  fs.rmSync(root, { recursive: true });
});

test('an oversize value is refused and audited', async () => {
  const big = 'x'.repeat(70_000);
  const { t, events } = tool({ resolve: async refs => new Map(refs.map(r => [r.id, big])) });
  const d = await call(t, 'main', 'HANDOFF_BIG', {});
  assert.equal(d.status, 'refused');
  assert.deepEqual(events.map(e => [e.ev, e.cause]), [['refused', 'size']]);
  assert.ok(!JSON.stringify(events).includes(big));
});

test('status lines show the effective allowlist and flag typos', () => {
  assert.match(describeAllowlist({})[0], /not configured/);
  assert.match(describeAllowlist(withAllow({}))[0], /configured and empty/);
  assert.match(describeAllowlist({ plugins: { entries: { connector: { config: { handoff: { allow: { main: 'x' } } } } } } })[0], /INVALID/);
  const lines = describeAllowlist(withAllow(ALLOW, { agents: { entries: { main: {}, homiafinance: {} } } }));
  assert.match(lines[0], /agents not listed open nothing/);
  assert.equal(lines[1], '  main: *');
  assert.equal(lines[2], '  homiafinance: HANDOFF_HOMIADB_FINANCE_RO');
  assert.match(lines[3], /^  ops: HANDOFF_HOMIADB_FINANCE_\*.*not a configured agent/);
});
