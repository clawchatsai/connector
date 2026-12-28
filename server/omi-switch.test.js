import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSwitchDesk, findTarget, switchAgentTool, switchTargets } from './omi-switch.js';

const HOME = 'agent:homia:dashboard:omi';
const OPS = 'agent:homiaops:dashboard:omi';
const GS = 'agent:homiagsuite:dashboard:omi';
const CFG = { homeChat: HOME, handoff: [
  { agent: 'homiaops', chat: OPS, names: ['homia ops', 'devops'] },
  { agent: 'homiagsuite', chat: GS, names: ['homia g suite'] },
] };
const tick = (ms = 0) => new Promise(r => setTimeout(r, ms));
const tool = (key, desk = createSwitchDesk(), cfg = CFG) => switchAgentTool(() => cfg, desk).create({ sessionKey: key });
const run = async (t, params, signal) => (await t.execute('mcp-1', params, signal)).details;

test('targets: the list without the agent he is on; home only from an agent\'s chat; nothing outside the Omi chats', () => {
  assert.deepEqual(switchTargets(CFG, HOME).map(t => t.id), ['homiaops', 'homiagsuite']);
  assert.deepEqual(switchTargets(CFG, OPS).map(t => t.id), ['homia', 'homiagsuite'], 'home goes by its agent id');
  assert.deepEqual(switchTargets(CFG, 'agent:homia:dashboard:other'), []);
  assert.deepEqual(switchTargets({ handoff: CFG.handoff }, OPS).map(t => t.id), ['home', 'homiagsuite'], 'Talks in not chosen yet');
  assert.deepEqual(switchTargets({ homeChat: HOME, handoff: [] }, HOME), []);
  assert.deepEqual(switchTargets({ ...CFG, homeChat: OPS }, OPS).map(t => t.id), ['homiagsuite'], 'Talks in is an agent\'s own chat: that is home');
  assert.deepEqual(switchTargets({ ...CFG, homeChat: OPS }, GS).map(t => t.id), ['homiaops'], 'listed once');
});

test('the tool: offered only where a switch is possible; names and ids are in what the agent reads', () => {
  assert.equal(tool('agent:main:main'), null);
  assert.equal(tool(HOME, undefined, null), null, 'app not running');
  assert.equal(switchAgentTool(() => CFG, createSwitchDesk()).create(undefined), null);
  const t = tool(OPS);
  assert.equal(t.parameters.properties.to.enum, undefined, 'the gateway would refuse a name before the tool sees it');
  assert.match(t.parameters.properties.to.description, /: homia, homiagsuite$/);
  assert.match(tool(HOME).description, /homiaops = Homia Ops \(also devops\); homiagsuite = Homia G Suite\.$/);
});

test('switched only when omi-server says the new call is live', async () => {
  const desk = createSwitchDesk({ ackMs: 60, doneMs: 500 });
  let out; const p = run(tool(HOME, desk), { to: 'homiaops', question: 'is homiadock up?' }).then(r => { out = r; });
  assert.deepEqual(desk.report({ sessionKey: HOME, to: 'homiaops', status: 'started' }), { waiting: true });
  await tick(100);
  assert.equal(out, undefined, 'still waiting, past the first timeout');
  desk.report({ sessionKey: HOME, to: 'homiaops', status: 'done' });
  await p;
  assert.equal(out.status, 'switched');
  assert.match(out.note, /Homia Ops/);
});

test('no report = no live call; started but never finished = unknown; both are errors, never a success', async () => {
  const desk = createSwitchDesk({ ackMs: 20, doneMs: 40 });
  assert.match((await run(tool(HOME, desk), { to: 'homiaops' })).error, /no Omi call is live/);
  const p = run(tool(HOME, desk), { to: 'homiaops' });
  desk.report({ sessionKey: HOME, to: 'homiaops', status: 'started' });
  assert.match((await p).error, /unknown/);
});

test('a failure comes back with its reason; a report for another chat or target answers nobody', async () => {
  const desk = createSwitchDesk({ ackMs: 40, doneMs: 500 });
  const p = run(tool(HOME, desk), { to: 'homiaops' });
  desk.report({ sessionKey: GS, to: 'homiaops', status: 'done' });
  desk.report({ sessionKey: HOME, to: 'homiagsuite', status: 'done' });
  desk.report({ sessionKey: HOME, to: 'homiaops', status: 'failed', message: 'The phone did not hang up.' });
  assert.deepEqual(await p, { error: 'The phone did not hang up.' });
});

test('reports that beat the tool\'s own start are kept, for 10 s', async () => {
  let t = 0;
  const desk = createSwitchDesk({ ackMs: 20, doneMs: 500, now: () => t });
  desk.report({ sessionKey: HOME, to: 'homiaops', status: 'started' });
  desk.report({ sessionKey: HOME, to: 'homiaops', status: 'done' });
  assert.equal((await run(tool(HOME, desk), { to: 'homiaops' })).status, 'switched');
  assert.match((await run(tool(HOME, desk), { to: 'homiaops' })).error, /no Omi call is live/, 'used once');
  desk.report({ sessionKey: HOME, to: 'homiaops', status: 'failed', message: 'old' });
  t = 10_000;
  assert.match((await run(tool(HOME, desk), { to: 'homiaops' })).error, /no Omi call is live/, 'too old');
});

test('a newer request replaces the one waiting; a cancelled run stops waiting and its late "done" answers nobody', async () => {
  const desk = createSwitchDesk({ ackMs: 30, doneMs: 500 });
  const a = run(tool(HOME, desk), { to: 'homiaops' });
  const b = run(tool(HOME, desk), { to: 'homiagsuite' });
  assert.match((await a).error, /newer/);
  desk.report({ sessionKey: HOME, to: 'homiagsuite', status: 'done' });
  assert.equal((await b).status, 'switched');
  const ac = new AbortController();
  const c = run(tool(HOME, desk), { to: 'homiaops' }, ac.signal);
  desk.report({ sessionKey: HOME, to: 'homiaops', status: 'started' });
  ac.abort();
  assert.match((await c).error, /Cancelled/);
  desk.report({ sessionKey: HOME, to: 'homiaops', status: 'done' });
  assert.match((await run(tool(HOME, desk), { to: 'homiaops' })).error, /no Omi call is live/);
  assert.match((await run(tool(HOME, desk), { to: 'homiaops' }, AbortSignal.abort())).error, /Cancelled/);
});

test('bad input: unknown agent, malformed reports', async () => {
  const desk = createSwitchDesk({ ackMs: 20 });
  assert.match((await run(tool(HOME, desk), { to: 'home' })).error, /Unknown agent/);
  assert.match((await run(tool(HOME, desk), undefined)).error, /Unknown agent/);
  for (const bad of [null, {}, { sessionKey: HOME, to: 'x', status: 'ok' }, { sessionKey: 5, to: 'x', status: 'done' }]) assert.throws(() => desk.report(bad), /needs sessionKey/);
});

test('an agent may be given by name, however it is written: "HomiaDev" for main (Houman\'s call, 2026-12-28)', async () => {
  const cfg = { homeChat: HOME, handoff: [...CFG.handoff, { agent: 'main', chat: 'agent:main:omi', names: ['homia dev'] }] };
  const from = key => to => findTarget(switchTargets(cfg, key), to)?.id;
  for (const to of ['main', 'HomiaDev', 'Homia Dev', 'homia-dev', 'MAIN']) assert.equal(from(HOME)(to), 'main', to);
  assert.equal(from(HOME)('DevOps'), 'homiaops');
  assert.equal(from(HOME)('HomiaGSuite'), 'homiagsuite');
  for (const to of ['homia', 'Homia', 'home']) assert.equal(from(OPS)(to), 'homia', to);
  for (const to of ['dev', 'bob', '', '  ', undefined, 5]) assert.equal(from(HOME)(to), undefined, String(to));
  const desk = createSwitchDesk({ ackMs: 30, doneMs: 500 });
  const p = run(tool(HOME, desk, cfg), { to: 'HomiaDev' });
  desk.report({ sessionKey: HOME, to: 'HomiaDev', status: 'started' }); desk.report({ sessionKey: HOME, to: 'HomiaDev', status: 'done' });
  assert.deepEqual([(await p).status, (await p).to], ['switched', 'main']);
});
