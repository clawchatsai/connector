import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SessionLens, isCandidateKey, trimRow, trimEvent, rowVerdict, ROW_FIELDS } from './session-lens.js';

const CHAT = 'agent:main:dashboard:abc';
const LEGACY = 'agent:main:proxmox:chat:1234';
const CHILD = 'agent:main:dashboard:child1';
const DISCORD = 'agent:main:discord:channel:99';

function lens(extras) {
  const sent = [];
  const l = new SessionLens({ broadcast: d => sent.push(JSON.parse(d)), extras, logger: { info() {}, warn() {} } });
  return { l, sent };
}

test('key shapes', () => {
  assert.ok(isCandidateKey(CHAT));
  assert.ok(isCandidateKey(LEGACY));
  for (const k of [DISCORD, 'agent:main:main', 'agent:main:cron:x', 'agent:main:recovered:x', 'agent:main:__clawchats_summarizer', 'agent:main:x:chat:__clawchats_title_1', 'agent:main:node-1'])
    assert.equal(isCandidateKey(k), false, k);
});

test('a child of an unresolved parent stays hidden, even for partial events', () => {
  const { l } = lens();
  assert.equal(l.sessionsChanged({ sessionKey: CHILD, reason: 'create', parentSessionKey: CHAT, label: 'x' }), null);
  assert.equal(l.sessionsChanged({ sessionKey: CHILD, phase: 'message', ts: 1 }), null);
  assert.equal(l.forwardsRunEvent(CHILD), false);
});

test('visible change is trimmed; catalog events pass', () => {
  const { l } = lens();
  const f = l.sessionsChanged({ sessionKey: CHAT, reason: 'patch', ts: 5, label: 'Hi', category: 'Default', participants: [1, 2], swarm: {}, session: { key: CHAT, label: 'Hi', facets: {}, thinkingOptions: [] } });
  // label is only inside session (sent once); category isn't there, so it stays at the top.
  assert.deepEqual(f.payload, { sessionKey: CHAT, reason: 'patch', ts: 5, category: 'Default', session: { key: CHAT, label: 'Hi', muted: false } });
  assert.equal(l.sessionsChanged({ sessionKey: DISCORD, reason: 'send', channel: 'discord' }), null);
  assert.deepEqual(l.sessionsChanged({ reason: 'groups', ts: 1 }).payload, { reason: 'groups', ts: 1 });
});

test('run events: visible chats and utility sessions only', () => {
  const { l } = lens();
  assert.ok(l.forwardsRunEvent(CHAT));
  assert.ok(l.forwardsRunEvent('agent:main:__clawchats_semantic'));
  assert.ok(l.forwardsRunEvent('agent:main:__clawchats_title_42'));
  assert.equal(l.forwardsRunEvent(DISCORD), false);
  assert.equal(l.forwardsRunEvent('agent:main:main'), false);
});

test('browser sessions.list gets defaults and a filtered, trimmed response', () => {
  const { l } = lens();
  const out = JSON.parse(l.outbound(JSON.stringify({ type: 'req', id: 'r1', method: 'sessions.list', params: { limit: 50 } })));
  assert.deepEqual(out.params, { excludeSubagents: false, excludeCron: true, excludeSystem: true, limit: 50 });
  assert.ok(l.ownsResponse('r1'));
  const res = l.response({ type: 'res', id: 'r1', ok: true, payload: {
    ts: 1, count: 4, totalCount: 4, hasMore: false, nextOffset: null, owners: [{}],
    sessions: [
      { key: CHAT, label: 'a', facets: {}, classification: 'direct' },
      { key: LEGACY, label: 'b', classification: 'direct' },
      { key: CHILD, parentSessionKey: CHAT, classification: 'direct' },
      { key: DISCORD, classification: 'channel' },
    ] } });
  assert.deepEqual(res.payload.sessions.map(s => s.key), [CHAT, LEGACY]);
  assert.equal(res.payload.count, 2);
  assert.equal('owners' in res.payload, false);
  assert.equal('owner' in res.payload.sessions[0], false);
  assert.equal(l.ownsResponse('r1'), false);
});

test('bare sessions.subscribe passes untouched; subscribe-with-list is filtered', () => {
  const { l } = lens();
  const bare = JSON.stringify({ type: 'req', id: 's0', method: 'sessions.subscribe', params: {} });
  assert.equal(l.outbound(bare), bare);
  l.outbound(JSON.stringify({ type: 'req', id: 's1', method: 'sessions.subscribe', params: { limit: 10 } }));
  const res = l.response({ type: 'res', id: 's1', ok: true, payload: { subscribed: true, list: { sessions: [{ key: CHAT }, { key: DISCORD }] } } });
  assert.deepEqual(res.payload.list.sessions.map(s => s.key), [CHAT]);
});

test('sessions.unsubscribe from a browser is answered locally', () => {
  const { l, sent } = lens();
  assert.equal(l.outbound(JSON.stringify({ type: 'req', id: 'u1', method: 'sessions.unsubscribe' })), null);
  assert.deepEqual(sent[0], { type: 'res', id: 'u1', ok: true, payload: { subscribed: true } });
});

test('search results are limited to visible sessions', () => {
  const { l } = lens();
  l.outbound(JSON.stringify({ type: 'req', id: 'q', method: 'sessions.search', params: { query: 'x' } }));
  const res = l.response({ type: 'res', id: 'q', ok: true, payload: { results: [{ sessionKey: CHAT }, { sessionKey: DISCORD }], sessions: [{ key: CHAT }, { key: DISCORD }] } });
  assert.deepEqual(res.payload.results, [{ sessionKey: CHAT }]);
  assert.deepEqual(res.payload.sessions, [{ key: CHAT, muted: false }]);
});

test('group rename/delete move project styles only on success', () => {
  const calls = [];
  const extras = { renameProjectStyle: (a, b) => calls.push(['rename', a, b]), deleteProjectStyle: a => calls.push(['delete', a]), deleteThreadExtras: k => calls.push(['thread', k]) };
  const { l } = lens(extras);
  l.outbound(JSON.stringify({ type: 'req', id: 'g1', method: 'sessions.groups.rename', params: { name: 'A', to: 'B' } }));
  l.outbound(JSON.stringify({ type: 'req', id: 'g2', method: 'sessions.groups.delete', params: { name: 'C' } }));
  l.outbound(JSON.stringify({ type: 'req', id: 'g3', method: 'sessions.groups.delete', params: { name: 'D' } }));
  l.response({ type: 'res', id: 'g1', ok: true, payload: {} });
  l.response({ type: 'res', id: 'g2', ok: true, payload: {} });
  l.response({ type: 'res', id: 'g3', ok: false, error: { message: 'nope' } });
  l.sessionsChanged({ sessionKey: CHAT, reason: 'delete' });
  assert.deepEqual(calls, [['rename', 'A', 'B'], ['delete', 'C'], ['thread', CHAT]]);
});

test('delete drops extras even for a hidden session', () => {
  const calls = [];
  const { l } = lens({ deleteThreadExtras: k => calls.push(k) });
  l.sessionsChanged({ sessionKey: CHILD, reason: 'create', parentSessionKey: CHAT });
  assert.equal(l.sessionsChanged({ sessionKey: CHILD, reason: 'delete' }), null);
  assert.deepEqual(calls, [CHILD]);
});

test('seed prunes extras of sessions missing from a complete roster', async () => {
  const pruned = [];
  const sent = [];
  const pages = [{ sessions: [{ key: CHAT }], hasMore: true, nextOffset: 1 }, { sessions: [{ key: DISCORD }], hasMore: false }];
  const l = new SessionLens({ broadcast: d => sent.push(JSON.parse(d)), request: async () => pages.shift(), logger: { info() {} },
    extras: { pruneThreadExtras: keys => { pruned.push([...keys]); return 1; } } });
  await l.seed();
  assert.deepEqual(pruned, [[CHAT, DISCORD]]);
  assert.deepEqual(sent, [{ type: 'clawchats', event: 'bookmarks-changed' }]);

  // A failed or empty roster prunes nothing.
  const l2 = new SessionLens({ broadcast() {}, request: async () => ({ sessions: [] }), logger: { info() {} },
    extras: { pruneThreadExtras: () => { throw new Error('must not prune'); } } });
  await l2.seed();
  const l3 = new SessionLens({ broadcast() {}, request: async () => { throw new Error('down'); }, logger: { info() {} },
    extras: { pruneThreadExtras: () => { throw new Error('must not prune'); } } });
  await assert.rejects(l3.seed());
});

test('seedWithRetry retries a failed roster', async () => {
  let calls = 0;
  const pruned = [];
  const l = new SessionLens({ broadcast() {}, logger: { info() {}, warn() {} },
    request: async () => { if (++calls < 3) throw new Error('PluginInstanceUnavailableError'); return { sessions: [{ key: CHAT }] }; },
    extras: { pruneThreadExtras: keys => { pruned.push([...keys]); return 0; } } });
  await l.seedWithRetry(4, 1);
  assert.equal(calls, 3);
  assert.deepEqual(pruned, [[CHAT]]);
  let n = 0;
  const l2 = new SessionLens({ broadcast() {}, logger: { info() {}, warn() {} }, request: async () => { n++; throw new Error('down'); } });
  await l2.seedWithRetry(2, 1);
  assert.equal(n, 2);
});

test('trimRow keeps only allow-listed fields', () => {
  assert.deepEqual(trimRow({ key: 'k', unread: true, participants: [], thinkingOptions: [] }), { key: 'k', unread: true });
});

test('trimRow keeps the Dashboards page author fields', () => {
  const createdActor = { kind: 'agent', id: 'main', label: 'Main' };
  const owner = { actor: { kind: 'user', id: 'u1', label: 'Houman' } };
  assert.deepEqual(trimRow({ key: 'k', createdActor, owner, participants: [] }), { key: 'k', createdActor, owner });
});

test('trimRow keeps the Subagents panel fields (waiting on own runs, live headline)', () => {
  const digest = { runId: 'r1', headline: 'Reading files', revision: 3 };
  assert.deepEqual(trimRow({ key: 'k', hasActiveSubagentRun: true, observerDigest: digest, spawnDepth: 1 }),
    { key: 'k', hasActiveSubagentRun: true, observerDigest: digest });
});

test('a hidden run under a chat reaches the browser with its panel fields and parent', () => {
  const { l } = lens();
  l.observe(CHAT, { key: CHAT, kind: 'direct' });
  const run = 'agent:main:subagent:w1';
  const out = l.sessionsChanged({ sessionKey: run, reason: 'patch', session: { key: run, kind: 'direct', spawnedBy: CHAT,
    status: 'running', hasActiveRun: true, activeRunIds: ['r1'], hasActiveSubagentRun: true, observerDigest: { runId: 'r1', headline: 'Grep' }, startedAt: 5 } });
  assert.equal(out.payload.session.ccParentKey, CHAT);
  assert.equal(out.payload.session.hasActiveSubagentRun, true);
  assert.deepEqual(out.payload.session.observerDigest, { runId: 'r1', headline: 'Grep' });
  assert.equal(out.payload.session.startedAt, 5);
});

test('chat.history passes through untouched (gateway enforces maxBytes)', () => {
  const { l } = lens();
  const f = JSON.stringify({ type: 'req', id: 'h', method: 'chat.history', params: { sessionKey: CHAT, limit: 80, maxBytes: 262144 } });
  assert.equal(l.outbound(f), f);
  assert.equal(l.ownsResponse('h'), false);
});

test('operator roots linked to the main session are visible; real children are not', () => {
  const { l } = lens();
  assert.ok(l.sessionsChanged({ sessionKey: CHAT, reason: 'create', parentSessionKey: 'agent:main:main', spawnDepth: 0, category: 'test' }));
  assert.equal(l.sessionsChanged({ sessionKey: 'agent:main:dashboard:k1', reason: 'create', parentSessionKey: 'agent:main:main', spawnedBy: 'agent:main:main' }), null);
  assert.equal(l.sessionsChanged({ sessionKey: 'agent:main:dashboard:k2', reason: 'create', parentSessionKey: CHAT }), null);
  assert.equal(l.sessionsChanged({ sessionKey: 'agent:main:dashboard:k3', reason: 'create', parentSessionKey: 'agent:main:main', spawnDepth: 1 }), null);
});

test('Control UI rule: classification ignored, kind/provenance decide, full rows can un-hide', () => {
  const { l } = lens();
  assert.ok(l.sessionsChanged({ sessionKey: CHAT, reason: 'create', classification: 'dashboard', parentSessionKey: 'agent:main:main', spawnDepth: 0 }));
  const K = 'agent:main:dashboard:flip';
  assert.equal(l.sessionsChanged({ sessionKey: K, reason: 'x', kind: 'group' }), null);
  assert.ok(l.sessionsChanged({ sessionKey: K, reason: 'patch', kind: 'direct', createdVia: 'operator', parentSessionKey: 'agent:main:main', spawnDepth: 0 }));
  // legacy main-linked row without operator provenance nests under Home
  assert.equal(l.sessionsChanged({ sessionKey: 'agent:main:dashboard:old', reason: 'patch', kind: 'direct', parentSessionKey: 'agent:main:main' }), null);
  // system-created probe without a name
  assert.equal(l.sessionsChanged({ sessionKey: 'agent:main:dashboard:probe', reason: 'create', kind: 'direct', createdVia: 'internal' }), null);
  // coding sessions
  assert.equal(l.sessionsChanged({ sessionKey: 'agent:main:dashboard:wt', reason: 'create', kind: 'direct', worktree: { id: 'w' } }), null);
});

test('forks of chats are chats (edit/regen branches)', () => {
  const { l } = lens();
  // fork of a legacy top-level chat: no parent
  assert.ok(l.sessionsChanged({ sessionKey: 'agent:main:dashboard:f1', reason: 'create', kind: 'direct', forkSource: { sessionKey: LEGACY, sessionId: 's' } }));
  // fork of a dashboard chat: inherits the main link
  assert.ok(l.sessionsChanged({ sessionKey: 'agent:main:dashboard:f2', reason: 'create', kind: 'direct', createdVia: 'operator', parentSessionKey: 'agent:main:main', spawnDepth: 0, forkSource: { sessionKey: CHAT, sessionId: 's' } }));
  // a fork nested under another chat is still a child: shown nested under that chat
  assert.equal(l.sessionsChanged({ sessionKey: 'agent:main:dashboard:f3', reason: 'create', kind: 'direct', parentSessionKey: CHAT, forkSource: { sessionKey: LEGACY, sessionId: 's' } }).payload.ccParentKey, CHAT); // parent is not the fork source
});

test('sessions.fork branches (parent = source chat) are top-level chats', () => {
  const { l } = lens();
  const SRC = 'agent:main:dashboard:src';
  assert.ok(l.sessionsChanged({ sessionKey: 'agent:main:dashboard:br', reason: 'create', kind: 'direct', createdVia: 'operator', parentSessionKey: SRC, forkedFromParent: true, forkSource: { sessionKey: SRC, sessionId: 's', entryId: 'e' } }));
  assert.ok(l.forwardsRunEvent('agent:main:dashboard:br'));
  // a child whose parent is a chat but that is not a fork of it stays nested
  assert.equal(l.sessionsChanged({ sessionKey: 'agent:main:dashboard:kid', reason: 'create', kind: 'direct', parentSessionKey: SRC }).payload.ccParentKey, SRC);
  assert.equal(l.sessionsChanged({ sessionKey: 'agent:main:dashboard:br', reason: 'patch', label: 'x' }).payload.ccParentKey, undefined); // the branch itself is top level
  // fork of a channel session is not a chat
  assert.equal(l.sessionsChanged({ sessionKey: 'agent:main:dashboard:br2', reason: 'create', kind: 'direct', parentSessionKey: DISCORD, forkSource: { sessionKey: DISCORD } }), null);
});

test('session.message only for chats a browser subscribed to', () => {
  const { l } = lens();
  const msg = { sessionKey: CHAT, message: { role: 'assistant', content: [] }, messageId: 'm', participants: [1] };
  assert.equal(l.sessionMessage(msg), null);
  l.outbound(JSON.stringify({ type: 'req', id: 's', method: 'sessions.messages.subscribe', params: { key: CHAT, subscriptionId: 'tab1' } }));
  const f = l.sessionMessage(msg);
  assert.deepEqual(f.payload, { sessionKey: CHAT, message: msg.message, messageId: 'm' });
  assert.equal(l.sessionMessage({ ...msg, sessionKey: DISCORD }), null);
  l.outbound(JSON.stringify({ type: 'req', id: 'u', method: 'sessions.messages.unsubscribe', params: { key: CHAT, subscriptionId: 'tab1' } }));
  assert.equal(l.sessionMessage(msg), null);
});

test('listed rows without createdAt get the legacy creation time; gateway values win', () => {
  const extras = { getLegacyCreatedAt: () => new Map([[LEGACY, 111], [CHAT, 222]]) };
  const { l } = lens(extras);
  l.outbound(JSON.stringify({ type: 'req', id: 'c1', method: 'sessions.list', params: {} }));
  const res = l.response({ type: 'res', id: 'c1', ok: true, payload: { sessions: [
    { key: LEGACY, label: 'old', kind: 'direct' },
    { key: CHAT, label: 'new', kind: 'direct', createdAt: 999 },
  ] } });
  assert.deepEqual(res.payload.sessions.map(s => s.createdAt), [111, 999]);
});

const RUN = 'agent:main:subagent:run1';

test('spawned children of a visible chat are visible, nested via ccParentKey', () => {
  const { l } = lens();
  l.observe(CHAT, { key: CHAT, kind: 'direct', createdVia: 'operator', parentSessionKey: 'agent:main:main', spawnDepth: 0 });
  // hidden run (subagent key)
  const f = l.sessionsChanged({ sessionKey: RUN, reason: 'create', session: { key: RUN, kind: 'direct', spawnedBy: CHAT, parentSessionKey: CHAT, spawnDepth: 1, label: 'Review', facets: {} } });
  assert.deepEqual(f.payload.session, { key: RUN, kind: 'direct', label: 'Review', ccParentKey: CHAT, muted: false });
  // later partial events keep the link
  assert.equal(l.sessionsChanged({ sessionKey: RUN, phase: 'message', ts: 2 }).payload.ccParentKey, CHAT);
  assert.ok(l.forwardsRunEvent(RUN));
  // visible spawn (dashboard key)
  const V = 'agent:main:dashboard:vis';
  assert.ok(l.sessionsChanged({ sessionKey: V, reason: 'create', kind: 'direct', createdVia: 'spawn', spawnedBy: CHAT, parentSessionKey: CHAT, spawnDepth: 1 }));
  assert.equal(l.parentOf(V), CHAT);
  // grandchild through a run
  const G = 'agent:main:subagent:run2';
  assert.equal(l.sessionsChanged({ sessionKey: G, reason: 'create', kind: 'direct', spawnedBy: RUN, spawnDepth: 2 }).payload.ccParentKey, RUN);
});

test('children outside ClawChats chats stay hidden', () => {
  const { l } = lens();
  assert.equal(l.sessionsChanged({ sessionKey: RUN, reason: 'create', kind: 'direct', spawnedBy: 'agent:main:main', parentSessionKey: 'agent:main:main', spawnDepth: 1 }), null);
  assert.equal(l.sessionsChanged({ sessionKey: 'agent:main:subagent:d', reason: 'create', kind: 'direct', spawnedBy: DISCORD, spawnDepth: 1 }), null);
  assert.equal(l.forwardsRunEvent(RUN), false);
  // parent chat hidden (e.g. group kind) -> its children too
  l.observe(CHAT, { key: CHAT, kind: 'group' });
  assert.equal(l.sessionsChanged({ sessionKey: 'agent:main:subagent:e', reason: 'create', kind: 'direct', spawnedBy: CHAT, spawnDepth: 1 }), null);
  // a cycle never resolves
  l.observe('agent:main:subagent:x', { kind: 'direct', spawnedBy: 'agent:main:subagent:y' });
  l.observe('agent:main:subagent:y', { kind: 'direct', spawnedBy: 'agent:main:subagent:x' });
  assert.equal(l.parentOf('agent:main:subagent:x'), null);
});

test('list responses keep children whose parent is listed later on the page', () => {
  const { l } = lens();
  l.outbound(JSON.stringify({ type: 'req', id: 'c1', method: 'sessions.list', params: {} }));
  const res = l.response({ type: 'res', id: 'c1', ok: true, payload: { sessions: [
    { key: RUN, kind: 'direct', spawnedBy: CHAT, parentSessionKey: CHAT, spawnDepth: 1, label: 'r', runtimeMs: 5, startedAt: 1 },
    { key: CHAT, kind: 'direct', createdVia: 'operator', parentSessionKey: 'agent:main:main', spawnDepth: 0, label: 'c' },
    { key: 'agent:main:subagent:other', kind: 'direct', spawnedBy: 'agent:main:main', spawnDepth: 1 },
  ] } });
  assert.deepEqual(res.payload.sessions, [
    { key: RUN, kind: 'direct', label: 'r', runtimeMs: 5, startedAt: 1, ccParentKey: CHAT, muted: false },
    { key: CHAT, kind: 'direct', label: 'c', muted: false },
  ]);
});

test('a patched session tells the team coordinator (a renamed room reaches its copies)', async () => {
  const patched = [];
  const { l } = lens({});
  l.team = { isWorkKey: () => false, onSessionPatched: async key => { patched.push(key); } };
  l.sessionsChanged({ sessionKey: CHAT, reason: 'patch', label: 'New name' });
  assert.deepEqual(patched, [CHAT]);
});

test('onboarding chat: an agent created from ClawChats shows its main session; other main sessions stay hidden', async () => {
  const store = new Map();
  const extras = {
    listThreadExtraKeys: kind => [...store].filter(([, v]) => v.kind === kind).map(([k]) => k),
    setThreadExtra: (key, kind) => store.set(key, { kind }),
    deleteThreadExtras: key => store.delete(key),
  };
  const { l } = lens(extras);
  const MAIN = 'agent:bot-1:main';
  const rowOf = key => ({ key, kind: 'direct', updatedAt: 1, label: 'Scout' });
  assert.equal(l.isVisible(MAIN), false);
  assert.equal(l.outbound(JSON.stringify({ type: 'req', id: 'c1', method: 'agents.create', params: { name: 'Scout', onboarding: true } })) !== null, true);
  l.response({ type: 'res', id: 'c1', ok: true, payload: { ok: true, agentId: 'bot-1', name: 'Scout', onboarding: { sessionKey: MAIN, status: 'completed' } } });
  assert.ok(l.isVisible(MAIN));
  assert.ok(l.forwardsRunEvent(MAIN));
  assert.deepEqual(l._filterList({ sessions: [rowOf(MAIN), rowOf('agent:main:main')] }).sessions.map(r => r.key), [MAIN]);
  assert.ok(l.sessionsChanged({ sessionKey: MAIN, reason: 'patch', session: rowOf(MAIN) }));
  // A reply without an onboarding chat (gateway 2026.9) or a refusal adds nothing.
  l.outbound(JSON.stringify({ type: 'req', id: 'c2', method: 'agents.create', params: { name: 'Old' } }));
  l.response({ type: 'res', id: 'c2', ok: true, payload: { ok: true, agentId: 'old', name: 'Old' } });
  l.outbound(JSON.stringify({ type: 'req', id: 'c3', method: 'agents.create', params: { name: 'Bad', onboarding: true } }));
  l.response({ type: 'res', id: 'c3', ok: false, error: { message: 'model unavailable' } });
  assert.deepEqual([...l.onboarding], [MAIN]);
  // It survives a restart (kept in extras) and goes with the agent.
  const { l: again, sent: againSent } = lens(extras);
  assert.ok(again.isVisible(MAIN));
  again.outbound(JSON.stringify({ type: 'req', id: 'd1', method: 'agents.delete', params: { agentId: 'bot-1', deleteFiles: true } }));
  again.response({ type: 'res', id: 'd1', ok: true, payload: { ok: true, agentId: 'bot-1', removedBindings: 0 } });
  assert.equal(again.isVisible(MAIN), false);
  assert.equal(store.size, 0);
  await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(againSent.at(-1), { type: 'event', event: 'sessions.changed', payload: { sessionKey: MAIN, reason: 'delete' } });
  // Deleting the session itself also forgets it, and the browser hears about the delete.
  l.addOnboardingChat('agent:bot-2:main');
  const f = l.sessionsChanged({ sessionKey: 'agent:bot-2:main', reason: 'delete' });
  assert.equal(f.payload.reason, 'delete');
  assert.equal(l.isVisible('agent:bot-2:main'), false);
  // Only main-session keys qualify.
  l.addOnboardingChat('agent:main:discord:channel:1');
  assert.equal(l.isVisible('agent:main:discord:channel:1'), false);
});

test('dock conversations (surface plugin-dock) are hidden, as in the Control UI', () => {
  const chat = { key: CHAT, kind: 'direct', createdVia: 'operator', createdActor: { type: 'human' } };
  assert.equal(rowVerdict(chat), false);
  assert.equal(rowVerdict({ ...chat, isDock: true, createdSurface: 'plugin-dock' }), true);
  assert.equal(rowVerdict({ ...chat, createdSurface: 'plugin-dock' }), true);
  assert.equal(rowVerdict({ key: CHAT, isDock: true }), true, 'decided even on a partial event');
});

test('agents.list: a large inline avatar is lifted to avatarRef and served by ref; small ones stay inline', () => {
  const { l } = lens();
  const big = 'data:image/jpeg;base64,' + 'A'.repeat(20_000);
  const small = 'data:image/webp;base64,' + 'B'.repeat(1000);
  l.outbound(JSON.stringify({ type: 'req', id: 'a1', method: 'agents.list', params: {} }));
  assert.ok(l.ownsResponse('a1'));
  const res = l.response({ type: 'res', id: 'a1', ok: true, payload: { defaultId: 'main', agents: [
    { id: 'main', identity: { name: 'Homia', avatar: 'media/a.jpg', avatarUrl: big } },
    { id: 'b', identity: { avatarUrl: small } },
    { id: 'c', identity: { emoji: '🦞' } },
    { id: 'd' },
  ] } });
  const [main, b, c, d] = res.payload.agents;
  assert.equal(res.payload.defaultId, 'main');
  assert.equal(main.identity.avatarUrl, undefined);
  assert.equal(main.identity.avatar, 'media/a.jpg'); // the path stays: only the data URL is lifted
  assert.match(main.identity.avatarRef, /^[0-9a-f]{16}$/);
  assert.equal(l.avatar(main.identity.avatarRef), big);
  assert.equal(b.identity.avatarUrl, small);
  assert.equal(b.identity.avatarRef, undefined);
  assert.deepEqual(c, { id: 'c', identity: { emoji: '🦞' } });
  assert.deepEqual(d, { id: 'd' });
  assert.equal(l.avatar('nope'), null);
});

test('agents.list: the same avatar keeps its ref; only the newest avatars are kept', () => {
  const { l } = lens();
  const list = (id, url) => {
    l.outbound(JSON.stringify({ type: 'req', id, method: 'agents.list', params: {} }));
    return l.response({ type: 'res', id, ok: true, payload: { agents: [{ id: 'main', identity: { avatarUrl: url } }] } }).payload.agents[0].identity.avatarRef;
  };
  const url = n => 'data:image/png;base64,' + String(n).padStart(20_000, 'x');
  const first = list('q0', url(0));
  assert.equal(list('q1', url(0)), first);
  for (let i = 1; i <= 40; i++) list(`r${i}`, url(i));
  assert.equal(l.avatar(first), null);
  assert.ok(l.avatar(list('r41', url(40))));
});

test('sessions.changed: a row field repeated under `session` is sent once; the browser merge is unchanged', () => {
  const payload = {
    sessionKey: 'agent:main:dashboard:x', agentId: 'main', reason: 'agent.run.started', ts: 5,
    label: 'Old', updatedAt: 4, hasActiveRun: true, contextBudgetStatus: { state: 'ok', pct: 3 }, internalOnly: 'gateway-side',
    session: { key: 'agent:main:dashboard:x', label: 'New', updatedAt: 5, hasActiveRun: true, contextBudgetStatus: { state: 'ok', pct: 3 }, other: 1 },
  };
  const out = trimEvent(payload);
  const merged = p => ({ ...pick(p), ...pick(p.session) }); // frontend chat-store.js _applyChanged
  const pick = o => Object.fromEntries(Object.entries(o || {}).filter(([k]) => ROW_FIELDS.has(k)));
  assert.deepEqual(merged(out), merged(payload));
  for (const k of ['label', 'updatedAt', 'hasActiveRun', 'contextBudgetStatus']) assert.ok(!(k in out), `${k} only inside session`);
  assert.deepEqual([out.sessionKey, out.agentId, out.reason, out.ts], ['agent:main:dashboard:x', 'main', 'agent.run.started', 5], 'envelope kept');
  assert.ok(!('internalOnly' in out) && !('other' in out.session), 'unlisted fields still dropped');
  // No `session` (older shapes, catalog events): the top-level row is the only copy and stays.
  assert.deepEqual(trimEvent({ sessionKey: 'k', reason: 'patch', label: 'L', internalOnly: 1 }), { sessionKey: 'k', reason: 'patch', label: 'L' });
});

test('trimRow keeps hasAutomation (complete/delete confirms name the chat\'s automations)', () => {
  assert.deepEqual(trimRow({ key: 'k', hasAutomation: true, participants: [] }), { key: 'k', hasAutomation: true });
});

// ── Muted chats ──────────────────────────────────────────────────────

function mutedStore() {
  const rows = new Map(); // key -> data
  return {
    rows,
    listThreadExtraKeys: kind => (kind === 'muted' ? [...rows.keys()] : []),
    setThreadExtra: (k, kind, data) => { if (kind === 'muted') rows.set(k, data); },
    deleteThreadExtra: (k, kind) => kind === 'muted' && rows.delete(k),
    deleteThreadExtras: k => rows.delete(k),
    pruneThreadExtras: live => { let n = 0; for (const k of [...rows.keys()]) if (!live.has(k)) { rows.delete(k); n++; } return n; },
  };
}

test('mute: stored, broadcast as a timestamp-free sessions.changed, and carried on list rows and events', () => {
  const extras = mutedStore();
  const { l, sent } = lens(extras);
  l.observe(CHAT, { key: CHAT, kind: 'direct' });
  assert.deepEqual(l.setMuted(CHAT, true), [CHAT]);
  assert.ok(extras.rows.get(CHAT).mutedAt > 0);
  assert.deepEqual(sent.pop(), { type: 'event', event: 'sessions.changed', payload: { sessionKey: CHAT, reason: 'clawchats-mute', muted: true } });
  assert.deepEqual(l.setMuted(CHAT, true), [], 'already muted: no write, no event');
  assert.equal(sent.length, 0);

  const list = l.response((l.outbound(JSON.stringify({ type: 'req', id: 'r1', method: 'sessions.list', params: {} })), {
    id: 'r1', ok: true, payload: { sessions: [{ key: CHAT, kind: 'direct', unread: true }, { key: LEGACY, kind: 'direct' }] },
  }));
  assert.deepEqual(list.payload.sessions.map(s => [s.key, s.muted]), [[CHAT, true], [LEGACY, false]]);
  // Full (session) and partial events both carry it.
  assert.equal(l.sessionsChanged({ sessionKey: CHAT, reason: 'patch', session: { key: CHAT, kind: 'direct', unread: true } }).payload.session.muted, true);
  assert.equal(l.sessionsChanged({ sessionKey: CHAT, phase: 'message', ts: 2 }).payload.muted, true);

  assert.deepEqual(l.setMuted(CHAT, false), [CHAT]);
  assert.equal(extras.rows.has(CHAT), false);
  assert.equal(sent.pop().payload.muted, false);
  assert.equal(l.sessionsChanged({ sessionKey: CHAT, phase: 'message', ts: 3 }).payload.muted, false);
});

test('mute: bulk keys, survives a restart, goes with the deleted or pruned session', async () => {
  const extras = mutedStore();
  const { l } = lens(extras);
  assert.deepEqual(l.setMuted([CHAT, LEGACY, '', null], true), [CHAT, LEGACY]);
  const again = lens(extras).l; // connector restart: read from the store
  assert.equal(again.isMuted(CHAT), true);
  assert.equal(again.isMuted(LEGACY), true);
  again.sessionsChanged({ sessionKey: CHAT, reason: 'delete' });
  assert.equal(again.isMuted(CHAT), false);
  assert.equal(extras.rows.has(CHAT), false);
  // A complete roster without LEGACY: deleted while the connector wasn't listening.
  const pruned = new SessionLens({ broadcast() {}, extras, logger: { info() {}, warn() {} },
    request: async () => ({ sessions: [{ key: 'agent:main:dashboard:other', kind: 'direct' }] }) });
  await pruned.seed();
  assert.equal(pruned.isMuted(LEGACY), false);
  assert.equal(extras.rows.size, 0);
});

test('mute: only a chat the gateway has (an unknown or deleted key is refused, not stored as a phantom)', async () => {
  const calls = [];
  const l = new SessionLens({ broadcast() {}, logger: { info() {}, warn() {} },
    request: async (m, p) => { calls.push([m, p.search]); return { sessions: p.search.includes('nope') ? [{ key: `${p.search}-other`, kind: 'direct' }] : [{ key: p.search, kind: 'direct' }] }; } });
  assert.equal(await l.isLiveChat(CHAT), true);
  assert.equal(await l.isLiveChat('agent:main:dashboard:00000000-nope'), false, 'chat-shaped but not on the gateway');
  assert.equal(await l.isLiveChat(DISCORD), false, 'on the gateway but not a chat');
  assert.equal(await l.isLiveChat(''), false);
  assert.deepEqual(calls.map(c => c[0]), ['sessions.list', 'sessions.list', 'sessions.list']);
});
