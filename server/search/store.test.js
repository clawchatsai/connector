import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SearchStore, toFtsQuery, SNIPPET_OPEN, SNIPPET_CLOSE } from './store.js';

const A = 'agent:main:dashboard:a', B = 'agent:main:dashboard:b', C = 'agent:main:dashboard:c';
const now = 1000;

function seeded() {
  const s = new SearchStore(null);
  s.upsertChat({ key: A, title: 'Connector deploy notes', stamp: 1 });
  s.upsertChat({ key: B, title: 'Laser show', stamp: 1 });
  s.upsertChat({ key: C, title: 'Old stuff', archived: true, stamp: 1 });
  s.writeDocs(A, [
    { messageId: 'a1', kind: 'message', role: 'user', ts: 10, text: 'how do we deploy the connector?' },
    { messageId: 'a2', kind: 'message', role: 'assistant', ts: 11, text: 'Run deploy-local.sh, then reload.' },
  ], { full: true, sessionId: 's', stamp: 1, now });
  s.writeDocs(B, [
    ...Array.from({ length: 30 }, (_, i) => ({ messageId: `b${i}`, kind: 'message', role: 'assistant', ts: 100 + i, text: `laser frame ${i} deployed` })),
    { messageId: 'b-c', kind: 'comment', ord: 0, role: 'user', ts: 200, text: 'make the galvo faster', quote: 'scan rate is 20k' },
  ], { full: true, sessionId: 's', stamp: 1, now });
  s.writeDocs(C, [{ messageId: 'c1', kind: 'message', role: 'user', ts: 5, text: 'archived deploy talk' }], { full: true, sessionId: 's', stamp: 1, now });
  return s;
}

test('query parsing: AND of prefixes, phrases, punctuation is text, caps', () => {
  assert.equal(toFtsQuery('deplo conn'), '"deplo"* AND "conn"*');
  assert.equal(toFtsQuery('"exact phrase" x'), '"exact phrase" AND "x"*');
  assert.equal(toFtsQuery('x OR y'), '"x"* AND "OR"* AND "y"*', 'operators are plain words');
  assert.equal(toFtsQuery('NEAR( -- ** )'), '"NEAR("*', 'punctuation-only terms dropped');
  assert.equal(toFtsQuery('-- ** ()'), null);
  assert.equal(toFtsQuery('   '), null);
  assert.equal(toFtsQuery('w '.repeat(40)).split(' AND ').length, 16);
});

test('awkward input never breaks a query', () => {
  const s = seeded();
  for (const q of ['a"b', '"unclosed', 'x*', 'col:umn', 'NOT', '^start', 'C++', 'sessions.search', '日本語', "it's", '\u0000', '""'])
    assert.doesNotThrow(() => s.search({ q }), q);
  assert.equal(s.search({ q: 'deploy-local' }).results[0].key, A);
});

test('partial words and inflections match; one row per chat with hit counts', () => {
  const s = seeded();
  const { results } = s.search({ q: 'deplo' });
  assert.deepEqual(results.map(r => r.key).sort(), [A, B, C].sort());
  const b = results.find(r => r.key === B);
  assert.equal(b.hits, 30);
  assert.equal(b.snippets.length, 3, 'top snippets per chat');
  assert.ok(b.snippets[0].snippet.includes(`${SNIPPET_OPEN}deployed${SNIPPET_CLOSE}`));
  assert.ok(s.search({ q: 'deploying' }).results.length === 3, 'porter stemming');
});

test('a long chat no longer crowds out the others', () => {
  const s = seeded();
  const { results } = s.search({ q: 'deploy', limit: 2 });
  assert.equal(results.length, 2);
  assert.ok(results.some(r => r.key === A), 'chat A has 2 hits and a title match: it ranks first-page');
});

test('title matches count, even without message hits; role filter and archived filter', () => {
  const s = seeded();
  const laser = s.search({ q: 'laser show' }).results;
  assert.equal(laser[0].key, B);
  assert.equal(laser[0].titleMatch, true);
  const t = s.search({ q: 'notes' }).results;
  assert.deepEqual(t.map(r => [r.key, r.hits, r.titleMatch]), [[A, 0, true]]);
  assert.deepEqual(s.search({ q: 'deploy', role: 'user' }).results.map(r => r.key).sort(), [A, C].sort());
  assert.ok(!s.search({ q: 'deploy', archived: false }).results.some(r => r.key === C));
  assert.equal(s.search({ q: 'deploy' }).results.find(r => r.key === C).archived, true);
});

test('comments are searchable by comment and by quoted passage', () => {
  const s = seeded();
  const byComment = s.search({ q: 'galvo' }).results;
  assert.equal(byComment[0].key, B);
  assert.equal(byComment[0].snippets[0].kind, 'comment');
  assert.equal(s.search({ q: 'scan rate' }).results[0].key, B);
});

test('full writes replace, delta writes upsert; chat delete and reset clear everything', () => {
  const s = seeded();
  s.writeDocs(A, [{ messageId: 'a9', kind: 'message', role: 'user', ts: 20, text: 'brand new words' }], { full: false, sessionId: 's', stamp: 2, now });
  assert.equal(s.search({ q: 'brand' }).results.length, 1);
  assert.equal(s.search({ q: 'reload' }).results.length, 1, 'delta keeps older docs');
  s.writeDocs(A, [{ messageId: 'a1', kind: 'message', role: 'user', ts: 10, text: 'edited text' }], { full: true, sessionId: 's2', stamp: 3, now });
  assert.equal(s.search({ q: 'brand' }).results.length, 0, 'full read drops docs no longer in history');
  assert.equal(s.search({ q: 'edited' }).results[0].key, A);
  assert.equal(s.getChat(A).docs, 1);
  assert.ok(s.deleteChat(B));
  assert.equal(s.search({ q: 'galvo' }).results.length, 0, 'cascade removes FTS rows');
  s.upsertChat({ key: A, title: 'Renamed chat', stamp: 3 });
  assert.equal(s.search({ q: 'renamed' }).results[0].key, A);
  assert.equal(s.search({ q: 'connector notes' }).results.length, 0, 'old title gone from the title index');
  s.reset();
  assert.equal(s.stats().chats, 0);
  assert.equal(s.search({ q: 'edited' }).results.length, 0);
});

test('stale tracking, failures, and the synced stamp', () => {
  const s = new SearchStore(null);
  s.upsertChat({ key: A, stamp: 5 });
  assert.deepEqual(s.staleKeys(), [A]);
  assert.equal(s.stats().neverIndexed, 1);
  s.writeDocs(A, [], { full: true, stamp: 5, now });
  assert.deepEqual(s.staleKeys(), []);
  s.upsertChat({ key: A, stamp: 4 });
  assert.equal(s.getChat(A).stamp, 5, 'stamps never go back');
  s.upsertChat({ key: A, stamp: 9 });
  s.markFailed(A, 'boom', now);
  assert.equal(s.getChat(A).attempts, 1);
  assert.deepEqual(s.staleKeys(), [A]);
  s.markSynced(A, 9, now);
  assert.equal(s.getChat(A).error, null);
  assert.deepEqual(s.staleKeys(), []);
});

test('comment file cache: bodies kept, missing files retried after a day', () => {
  const s = new SearchStore(null);
  s.putCommentFile('media://inbound/a.txt', 'body', now);
  assert.deepEqual(s.commentFile('media://inbound/a.txt', now), { body: 'body' });
  s.putCommentFile('media://inbound/b.txt', null, now);
  assert.deepEqual(s.commentFile('media://inbound/b.txt', now + 1000), { missing: true });
  assert.equal(s.commentFile('media://inbound/b.txt', now + 25 * 3600_000), null);
});

test('a schema change rebuilds the file instead of migrating it', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'search-')), 'search.db');
  const s = seeded.call(null);
  s.close();
  const a = new SearchStore(file);
  a.upsertChat({ key: A, title: 'x', stamp: 1 });
  a.db.prepare("UPDATE meta SET v = '0' WHERE k = 'schema'").run();
  a.close();
  const b = new SearchStore(file);
  assert.equal(b.stats().chats, 0);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  b.close();
});

test('message counts live on the chat row: taggable and messageCount never scan docs', () => {
  const s = seeded();
  assert.deepEqual(s.taggable(2).map(r => [r.key, r.messages, r.chars]), [
    [A, 2, 'how do we deploy the connector?'.length + 'Run deploy-local.sh, then reload.'.length],
    [B, 30, Array.from({ length: 30 }, (_, i) => `laser frame ${i} deployed`.length).reduce((a, b) => a + b, 0)],
  ], 'comments are not messages; C has 1 message');
  assert.equal(s.messageCount(B), 30);
  assert.equal(s.messageCount('agent:main:dashboard:none'), 0);
  // A delta adds to the counts; a full write replaces them.
  s.writeDocs(A, [{ messageId: 'a3', kind: 'message', role: 'user', ts: 12, text: 'and then?' }], { full: false, sessionId: 's', stamp: 2, now });
  assert.equal(s.messageCount(A), 3);
  s.writeDocs(A, [{ messageId: 'a1', kind: 'message', role: 'user', ts: 10, text: 'hi' }], { full: true, sessionId: 's', stamp: 3, now });
  assert.deepEqual({ ...s.taggable(1).find(r => r.key === A) }, { key: A, title: 'Connector deploy notes', stamp: 1, messages: 1, chars: 2 });
  // The tagger's queries plan on chats alone (no docs scan): what made its sweep stall the event loop.
  for (const sql of ['SELECT key, title, stamp, messages, chars FROM chats WHERE messages >= ? ORDER BY key', 'SELECT messages FROM chats WHERE key = ?']) {
    const plan = s.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(1).map(r => r.detail).join(' | ');
    assert.ok(!/docs/.test(plan), plan);
  }
});

test('an index made before the per-chat counts gets the columns, backfilled once', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-search-')), 'search.db');
  const s = new SearchStore(file);
  s.upsertChat({ key: A, title: 'x', stamp: 1 });
  s.writeDocs(A, [
    { messageId: 'a1', kind: 'message', role: 'user', ts: 10, text: 'abc' },
    { messageId: 'a2', kind: 'message', role: 'assistant', ts: 11, text: 'de' },
    { messageId: 'a2', kind: 'comment', role: 'user', ts: 12, text: 'not a message' },
  ], { full: true, sessionId: 's', stamp: 1, now });
  s.db.exec('ALTER TABLE chats DROP COLUMN messages; ALTER TABLE chats DROP COLUMN chars'); // the 0.4.x shape
  s.close();
  const again = new SearchStore(file);
  assert.equal(again.messageCount(A), 2);
  assert.equal(again.taggable(1)[0].chars, 5);
  assert.equal(again.search({ q: 'abc' }).results.length, 1, 'documents kept: no reindex');
  again.close();
});

// ── Batched roster writes (search-batch-writes) ─────────────────────────

const roster = n => Array.from({ length: n }, (_, i) => ({ key: `agent:main:dashboard:r${i}`, agentId: 'main', title: `Chat ${i}`, archived: i % 7 === 0, stamp: 1000 + i }));
const changesOf = s => s.db.prepare('SELECT total_changes() n').get().n;

test('upsertChats: one call creates the roster; an unchanged roster writes nothing (no title index churn)', () => {
  const s = new SearchStore(null);
  assert.equal(s.upsertChats(roster(50)), 50);
  assert.equal(s.stats().chats, 50);
  const before = changesOf(s);
  assert.equal(s.upsertChats(roster(50)), 0);
  assert.equal(changesOf(s), before, 'no row, trigger or FTS write');
  assert.equal(s.upsertChats([]), 0);
});

test('upsertChats applies title, archive and agent changes; the stamp only rises', () => {
  const s = new SearchStore(null);
  s.upsertChats([{ key: A, agentId: 'main', title: 'Old title', stamp: 10 }]);
  assert.equal(s.upsertChats([{ key: A, agentId: 'main', title: 'Renamed chat', stamp: 10 }]), 1);
  assert.equal(s.getChat(A).title, 'Renamed chat');
  assert.equal(s.search({ q: 'renamed' }).results[0]?.titleMatch, true, 'title index follows');
  assert.equal(s.search({ q: 'old' }).results.length, 0);
  s.upsertChats([{ key: A, agentId: 'main', title: 'Renamed chat', archived: true, stamp: 10 }]);
  assert.equal(s.getChat(A).archived, 1);
  s.upsertChats([{ key: A, agentId: 'dev', title: 'Renamed chat', archived: true, stamp: 10 }]);
  assert.equal(s.getChat(A).agent_id, 'dev');
  assert.equal(s.upsertChats([{ key: A, agentId: 'dev', title: 'Renamed chat', archived: true, stamp: 5 }]), 0, 'an older stamp changes nothing');
  assert.equal(s.getChat(A).stamp, 10);
  s.upsertChats([{ key: A, agentId: 'dev', title: 'Renamed chat', archived: true, stamp: 20 }]);
  assert.equal(s.getChat(A).stamp, 20);
  // The single-row path (sessions.changed) behaves the same.
  assert.equal(s.upsertChat({ key: A, agentId: 'dev', title: 'Renamed chat', archived: true, stamp: 20 }), 0);
  assert.equal(s.upsertChat({ key: A, agentId: 'dev', title: 'Third', archived: true, stamp: 20 }), 1);
});

test('deleteChats: one transaction, returns only the keys that existed, documents go with the chat', () => {
  const s = seeded();
  assert.deepEqual(s.deleteChats([A, 'agent:main:dashboard:nope', C]), [A, C]);
  assert.deepEqual(s.chatKeys(), [B]);
  assert.equal(s.search({ q: 'connector' }).results.length, 0);
  assert.deepEqual(s.deleteChats([]), []);
});

test('setMetas: writes new and changed rows, skips unchanged ones and chats not in the index', () => {
  const s = seeded();
  const m = { tags: ['proxmox'], summary: 'Restored a VM', keywords: ['vm'] };
  assert.equal(s.setMetas([{ key: A, ...m }, { key: B, ...m }, { key: 'agent:main:dashboard:gone', ...m }]), 2);
  assert.equal(s.hasMeta('agent:main:dashboard:gone'), false);
  const before = changesOf(s);
  assert.equal(s.setMetas([{ key: A, ...m }, { key: B, ...m }]), 0);
  assert.equal(changesOf(s), before);
  assert.equal(s.setMetas([{ key: A, ...m, summary: 'Restored two VMs' }]), 1);
  assert.equal(s.search({ q: 'two vms' }).results[0]?.key, A);
});

test('a write transaction slower than slowMs logs one line per operation per minute', () => {
  const warned = [];
  let clock = 0;
  const s = new SearchStore(null, { logger: { warn: m => warned.push(m) }, slowMs: -1, now: () => clock });
  s.upsertChats(roster(3));
  s.upsertChats(roster(3));
  s.deleteChats(['agent:main:dashboard:r0']);
  assert.equal(warned.length, 2, 'second upsertChats inside the minute is not logged');
  assert.match(warned[0], /^\[search\] slow store write: upsertChats \d+ms 3$/);
  assert.match(warned[1], /^\[search\] slow store write: deleteChats \d+ms 1$/);
  clock += 60_001;
  s.upsertChats(roster(3));
  assert.equal(warned.length, 3);
  // A normal threshold stays quiet for small writes.
  const quietLog = [];
  const q = new SearchStore(null, { logger: { warn: m => quietLog.push(m) } });
  q.upsertChats(roster(20));
  assert.deepEqual(quietLog, []);
});

test('the index file runs synchronous=NORMAL; a 500-chat roster pass on disk stays well under the stall threshold', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-search-')), 'search.db');
  const s = new SearchStore(file);
  assert.equal(s.db.prepare('PRAGMA synchronous').get().synchronous, 1);
  s.upsertChats(roster(500));
  const changed = roster(500).map((r, i) => i < 20 ? { ...r, title: `${r.title} renamed`, stamp: r.stamp + 1 } : r);
  let t = performance.now();
  s.upsertChats(roster(500).map((r, i) => i < 20 ? changed[i] : r));
  const withChanges = performance.now() - t;
  t = performance.now();
  s.upsertChats(changed);
  const unchanged = performance.now() - t;
  assert.ok(withChanges < 50, `pass with 20 changes took ${withChanges.toFixed(1)} ms`);
  assert.ok(unchanged < 50, `unchanged pass took ${unchanged.toFixed(1)} ms`);
  s.close();
});
