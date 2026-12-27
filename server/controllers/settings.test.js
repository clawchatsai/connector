import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSettingsHandlers, sanitizeOmi } from './settings.js';

function fakeRes() {
  const r = { status: 0, body: null, writeHead(s) { r.status = s; }, end(b) { r.body = JSON.parse(b); } };
  return r;
}
const parse = body => async () => body;

function setup(initial) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-'));
  const file = path.join(dir, 'sub', 'settings.json');
  if (initial !== undefined) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof initial === 'string' ? initial : JSON.stringify(initial)); }
  const h = createSettingsHandlers(file);
  const get = () => { const res = fakeRes(); h.handleGetSettings({}, res); return res.body; };
  const put = async body => { const res = fakeRes(); await h.handleSaveSettings({}, res, parse(body)); return res; };
  return { h, file, get, put };
}

const OMI = {
  homeChat: 'agent:homia:dashboard:40171b94-2ffa-45de-8aa1-8d1af39b9010',
  handoff: [{ agent: 'homiaops', chat: 'agent:homiaops:dashboard:abc', names: ['Ops', ' devops ', 'ops'] }],
};

test('settings merge keeps other keys: the web save ({assistantName, chatOrder, hints}) leaves omi alone', async () => {
  const s = setup({ assistantName: 'Old', omi: OMI });
  const res = await s.put({ assistantName: 'Homia', chatOrder: ['a'], hints: { x: 1 } });
  assert.equal(res.status, 200);
  const now = s.get();
  assert.equal(now.assistantName, 'Homia');
  assert.deepEqual(now.chatOrder, ['a']);
  assert.deepEqual(now.hints, { x: 1 });
  assert.deepEqual(now.omi, OMI);
});

test('settings merge: a save that owns a key replaces that key whole (no deep merge)', async () => {
  const s = setup({ omi: OMI, hints: { a: 1, b: 2 } });
  await s.put({ hints: { a: 1 } });
  assert.deepEqual(s.get().hints, { a: 1 });
  await s.put({ omi: { homeChat: OMI.homeChat, handoff: [] } });
  assert.deepEqual(s.get().omi, { homeChat: OMI.homeChat, handoff: [] });
});

test('settings: first save creates the file; GET of a missing or broken file is {}', async () => {
  const s = setup();
  assert.deepEqual(s.get(), {});
  await s.put({ assistantName: 'A' });
  assert.deepEqual(JSON.parse(fs.readFileSync(s.file, 'utf8')), { assistantName: 'A' });
  const b = setup('{not json');
  assert.deepEqual(b.get(), {});
  await b.put({ assistantName: 'B' });
  assert.deepEqual(b.get(), { assistantName: 'B' });
  const arr = setup('[1,2]');
  assert.deepEqual(arr.get(), {});
});

test('settings: a non-object body is refused and the file is untouched', async () => {
  const s = setup({ omi: OMI });
  for (const bad of [[1], null, 'x']) {
    const res = await s.put(bad);
    assert.equal(res.status, 400);
  }
  assert.deepEqual(s.get().omi, OMI);
  assert.deepEqual(fs.readdirSync(path.dirname(s.file)).filter(f => f.endsWith('.tmp')), []);
});

test('omi config validate: returns only the omi section, names trimmed/lowercased/deduped', () => {
  const s = setup({ assistantName: 'secret-ish', chatOrder: ['x'], omi: OMI });
  assert.deepEqual(s.h.omiConfig(), {
    homeChat: OMI.homeChat,
    handoff: [{ agent: 'homiaops', chat: 'agent:homiaops:dashboard:abc', names: ['ops', 'devops'] }],
  });
});

test('omi config validate: missing file or no omi key → empty list', () => {
  assert.deepEqual(setup().h.omiConfig(), { handoff: [] });
  assert.deepEqual(setup({ assistantName: 'A' }).h.omiConfig(), { handoff: [] });
});

test('omi config validate: drops rows whose chat is not that agent\'s chat, bad keys, duplicates', () => {
  const out = sanitizeOmi({
    homeChat: 'not a key',
    handoff: [
      { agent: 'homiaops', chat: 'agent:homiatrader:dashboard:x', names: ['ops'] }, // chat of another agent
      { agent: 'homiagsuite', chat: 'agent:homiagsuite:dashboard:g', names: ['gsuite', 5, '', 'x'.repeat(41)] },
      { agent: 'homiagsuite', chat: 'agent:homiagsuite:dashboard:other', names: ['dup'] }, // second row for the agent
      { agent: 'homiafinance', chat: 'agent:homiafinance:dash board', names: [] }, // whitespace in key
      { agent: 'homiafinance', chat: 'agent:homiafinance:caf\u00e9', names: [] }, // non-ASCII (omi-server would drop it)
      { agent: 'homiafinance', chat: 'agent:homiafinance:' + 'x'.repeat(201), names: [] }, // too long
      { agent: 'homiafinance' }, null, 'row', 7,
    ],
  });
  assert.deepEqual(out, { handoff: [{ agent: 'homiagsuite', chat: 'agent:homiagsuite:dashboard:g', names: ['gsuite'] }] });
  assert.deepEqual(sanitizeOmi(null), { handoff: [] });
  assert.deepEqual(sanitizeOmi({ handoff: 'x' }), { handoff: [] });
});

test('omi config validate: caps rows and names', () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({ agent: `a${i}`, chat: `agent:a${i}:c`, names: Array.from({ length: 15 }, (_, j) => `n${j}`) }));
  const out = sanitizeOmi({ handoff: rows });
  assert.equal(out.handoff.length, 20);
  assert.equal(out.handoff[0].names.length, 10);
});
