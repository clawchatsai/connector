import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SessionLens } from './session-lens.js';
import { listChats, groupChats, threadTitle } from './chats-list.js';

const row = (id, extra = {}) => ({ key: `agent:main:dashboard:${id}`, kind: 'direct', createdVia: 'operator', ...extra });

function setup({ rows, groups = [], team, onboarding = [] }) {
  const extras = { listThreadExtraKeys: kind => (kind === 'onboarding' ? onboarding : []) };
  const lens = new SessionLens({ broadcast() {}, extras, team, logger: { info() {}, warn() {} } });
  const calls = [];
  const request = async (method, params) => {
    calls.push({ method, params });
    if (method === 'sessions.list') {
      const offset = params.offset || 0;
      const page = rows.slice(offset, offset + 2); // two per page: paging is exercised
      const more = offset + 2 < rows.length;
      return { sessions: page, hasMore: more, nextOffset: more ? offset + 2 : null };
    }
    if (method === 'sessions.groups.list') return { groups };
    throw new Error(`unexpected ${method}`);
  };
  return { lens, request, calls };
}

test('the browser sidebar rule: projects in group order, Default first, pinned → recent → completed', async () => {
  const rows = [
    row('old', { lastInteractionAt: 100, label: 'Old' }),
    row('new', { lastInteractionAt: 300, label: 'New', unread: true }),
    row('pin2', { pinned: true, pinnedAt: 20, lastInteractionAt: 1, label: 'Pin B' }),
    row('pin1', { pinned: true, pinnedAt: 10, lastInteractionAt: 1, label: 'Pin A' }),
    row('done', { archived: true, lastInteractionAt: 999, label: 'Done', unread: true }),
    row('w1', { category: 'Work', updatedAt: 50, derivedTitle: 'Derived' }),
    row('orphan', { category: 'Gone', updatedAt: 5 }), // group no longer listed: appended
  ];
  const { lens, request, calls } = setup({ rows, groups: [{ name: 'Work', position: 2 }, { name: 'Empty', position: 1 }] });
  const { projects } = await listChats({ lens, request });
  assert.deepEqual(projects.map(p => p.name), ['Default', 'Empty', 'Work', 'Gone']);
  const def = projects[0];
  assert.deepEqual(def.chats.map(c => c.title), ['Pin A', 'Pin B', 'New', 'Old', 'Done']);
  assert.equal(def.unread, 1, 'a completed chat never counts as unread');
  assert.equal(def.chats.at(-1).completed, true);
  assert.equal(def.chats.at(-1).unread, false);
  assert.deepEqual(projects[1].chats, []);
  assert.equal(projects[2].chats[0].title, 'Derived');
  assert.equal(projects[3].chats[0].title, 'New chat');
  // archived:'all' in one roster, paged, through the lens defaults; then the groups.
  const lists = calls.filter(c => c.method === 'sessions.list');
  assert.equal(lists.length, 4);
  assert.deepEqual(lists.map(c => c.params.offset), [undefined, 2, 4, 6]);
  assert.equal(lists[0].params.archived, 'all');
  assert.equal(lists[0].params.excludeSubagents, false);
  assert.equal(lists[0].params.includeDerivedTitles, true);
});

test('only lens-visible, top-level, non-incognito chats are listed', async () => {
  const MAIN = 'agent:bot:main';
  const rows = [
    row('chat', { label: 'Chat' }),
    row('incog', { incognito: true, label: 'Secret' }),
    row('child', { parentSessionKey: 'agent:main:dashboard:chat', label: 'Child' }), // nested under Chat
    { key: 'agent:main:subagent:run1', kind: 'direct', spawnedBy: 'agent:main:dashboard:chat' },
    { key: 'agent:main:discord:channel:1', kind: 'group', label: 'Discord' },
    { key: 'agent:main:cron:x', kind: 'direct', label: 'Cron' },
    row('work', { label: 'Team work session' }),
    { key: MAIN, kind: 'direct', label: 'Onboarding' },
    { key: 'agent:other:main', kind: 'direct', label: 'Other main' },
    row('sys', { createdVia: 'run', createdActor: { type: 'system' } }),
  ];
  const team = { isWorkKey: k => k === 'agent:main:dashboard:work' };
  const { lens, request } = setup({ rows, team, onboarding: [MAIN] });
  const { projects } = await listChats({ lens, request });
  assert.deepEqual(projects.flatMap(p => p.chats.map(c => c.title)).sort(), ['Chat', 'Onboarding']);
});

test('a spawned child placed in its own group lists there (chat-store isNested)', () => {
  const rows = [
    { key: 'agent:main:dashboard:a', label: 'A' },
    { key: 'agent:main:dashboard:b', label: 'B', ccParentKey: 'agent:main:dashboard:a', category: 'Research' },
    { key: 'agent:main:dashboard:c', label: 'C', ccParentKey: 'agent:main:dashboard:a' },
    { key: 'agent:main:subagent:d', label: 'D', ccParentKey: 'agent:main:dashboard:a', category: 'Research' },
  ];
  const projects = groupChats(rows, []);
  assert.deepEqual(projects.map(p => [p.name, p.chats.map(c => c.title)]), [['Default', ['A']], ['Research', ['B']]]);
});

test('title precedence: label › displayName › derivedTitle › autoLabel › "New chat"', () => {
  assert.equal(threadTitle({ label: ' L ', displayName: 'D' }), 'L');
  // A blank label still wins the || chain and then falls back (the browser does the same).
  assert.equal(threadTitle({ label: '  ', displayName: 'D' }), 'New chat');
  assert.equal(threadTitle({ displayName: 'D', derivedTitle: 'T' }), 'D');
  assert.equal(threadTitle({ derivedTitle: 'T', autoLabel: 'A' }), 'T');
  assert.equal(threadTitle({ autoLabel: 'A' }), 'A');
  assert.equal(threadTitle({}), 'New chat');
});

test('chat entries carry running and a bounded preview', () => {
  const [p] = groupChats([{ key: 'agent:main:dashboard:a', hasActiveRun: true, lastMessagePreview: 'x'.repeat(500) }], []);
  assert.equal(p.chats[0].running, true);
  assert.equal(p.chats[0].preview.length, 200);
});

test('a chat whose subagents are at work says so, apart from its own run', async () => {
  const { lens, request } = setup({ rows: [
    row('a', { hasActiveRun: false, hasActiveSubagentRun: true }), row('b', { hasActiveRun: true }), row('c', { hasActiveSubagentRun: false }),
  ], groups: [] });
  const { projects } = await listChats({ lens, request });
  assert.deepEqual(Object.fromEntries(projects[0].chats.map(c => [c.key.split(':').pop(), [c.running, c.subagents]])),
    { a: [false, true], b: [true, false], c: [false, false] });
});

test('before the connector is up: a clear error', async () => {
  await assert.rejects(listChats({ lens: null, request: null }), /not running yet/);
});

test('projects carry their saved new-chat preset (project styles extras); a project without one has none', async () => {
  const rows = [row('a', { category: 'Work' }), row('b')];
  const { lens, request } = setup({ rows, groups: [{ name: 'Work', position: 1 }] });
  const preset = { agentId: 'dev', model: 'anthropic/claude-opus-5-5', cwd: '/home/u/repos' };
  const { projects } = await listChats({ lens, request, styles: () => ({ Work: { color: 'red', preset }, Default: { color: 'blue', preset: null } }) });
  assert.deepEqual(projects.find(p => p.name === 'Work').preset, preset);
  assert.equal('preset' in projects.find(p => p.name === 'Default'), false);
  // A failing styles read costs the presets, not the list.
  const again = await listChats({ lens, request, styles: () => { throw new Error('db locked'); } });
  assert.equal(again.projects.length, 2);
});
