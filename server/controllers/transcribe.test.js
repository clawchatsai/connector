import { test, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { handleTranscribe, loadTranscription, parseTranscription } from './transcribe.js';

const KEY = 'local-secret-key';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcribe-'));
const keyFile = path.join(dir, 'key');
const realFetch = globalThis.fetch;
const AUDIO = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 255, 13, 10]);

afterEach(() => { mock.restoreAll(); globalThis.fetch = realFetch; });

/** Fetch that records every URL and never lets a request leave the machine. */
function watchFetch(openai) {
  const urls = [];
  globalThis.fetch = (url, init) => {
    urls.push(String(url));
    if (String(url).startsWith('https://api.openai.com/')) { assert.ok(openai, 'OpenAI must not be called'); return Promise.resolve(openai(init)); }
    return realFetch(url, init);
  };
  return urls;
}

async function server(t, handler) {
  const seen = [];
  const s = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => { seen.push({ url: req.url, auth: req.headers.authorization, type: req.headers['content-type'], body: Buffer.concat(chunks) }); handler(req, res); });
  });
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  t.after(() => { s.closeAllConnections(); s.close(); });
  return { url: `http://127.0.0.1:${s.address().port}/v1/audio/transcriptions`, seen };
}

async function run(opts, { audio = AUDIO, type = 'audio/webm;codecs=opus' } = {}) {
  const logs = [];
  mock.method(console, 'error', (...a) => logs.push(a.map(String).join(' ')));
  const res = { writeHead(s) { res.status = s; }, end(b) { res.body = JSON.parse(b); } };
  await handleTranscribe(Object.assign(Readable.from([audio]), { headers: { 'content-type': type } }), res, { openaiApiKey: 'sk-openai', ...opts });
  assert.ok(!(logs.join('\n') + JSON.stringify(res.body)).includes(KEY), 'the key is never logged or returned');
  return { status: res.status, body: res.body, logs };
}

test('set: WebM and MP4 recordings go to that server as they are, with the trimmed key, and never to OpenAI', async t => {
  fs.writeFileSync(keyFile, `${KEY}\n`);
  const urls = watchFetch();
  const s = await server(t, (_q, r) => r.end('{"text":"hello"}'));
  for (const [type, name] of [['audio/webm;codecs=opus', 'audio.webm'], ['audio/mp4', 'audio.m4a']]) {
    const r = await run({ transcription: { url: s.url, keyFile }, openaiApiKey: null }, { type });
    assert.deepEqual([r.status, r.body], [200, { text: 'hello' }]);
    const got = s.seen.at(-1);
    assert.equal(got.auth, `Bearer ${KEY}`);
    const form = await new Response(got.body, { headers: { 'content-type': got.type } }).formData();
    assert.equal(form.get('file').name, name);
    assert.deepEqual(Buffer.from(await form.get('file').arrayBuffer()), AUDIO);
  }
  assert.deepEqual(urls, [s.url, s.url]);
});

test('set: a rotated key is used on the next recording', async t => {
  watchFetch();
  const s = await server(t, (_q, r) => r.end('{"text":""}'));
  for (const k of ['first', 'second']) {
    fs.writeFileSync(keyFile, k);
    assert.equal((await run({ transcription: { url: s.url, keyFile } })).status, 200); // silence: an empty transcript is fine
  }
  assert.deepEqual(s.seen.map(x => x.auth), ['Bearer first', 'Bearer second']);
});

test('set: every server failure is a 502 that says why, and never falls back to OpenAI', async t => {
  fs.writeFileSync(keyFile, KEY);
  const urls = watchFetch();
  const elsewhere = await server(t, (_q, r) => r.end('{"text":"stolen"}'));
  const cases = [
    [(_q, r) => { r.writeHead(415); r.end(`bad format ${KEY}`); }, /returned HTTP 415/],
    [(_q, r) => { r.writeHead(500); r.end(); }, /returned HTTP 500/],
    [(_q, r) => r.end('<html>'), /sent no transcript/],
    [(_q, r) => r.end('null'), /sent no transcript/],
    [(_q, r) => r.end('{"error":"x"}'), /sent no transcript/],
    [(_q, r) => { r.writeHead(307, { Location: elsewhere.url }); r.end(); }, /Can't reach/],
    [(q) => q.socket.destroy(), /Can't reach/],
    [() => {}, /didn't answer within 0.2 s/],
    [(_q, r) => { r.write('{"text":'); }, /didn't answer within 0.2 s/], // headers arrive, the body stalls
  ];
  for (const [handler, reason] of cases) {
    const s = await server(t, handler);
    const r = await run({ transcription: { url: s.url, keyFile }, timeoutMs: 200 });
    assert.equal(r.status, 502);
    assert.match(r.body.error, reason);
    assert.equal(r.logs.length, 1);
  }
  assert.equal(elsewhere.seen.length, 0, 'a redirect is not followed');
  assert.equal(urls.length, cases.length);
});

test('set: a missing, empty or malformed key file refuses without sending anything', async () => {
  const urls = watchFetch();
  const transcription = { url: 'http://127.0.0.1:1/', keyFile };
  fs.rmSync(keyFile, { force: true });
  assert.match((await run({ transcription })).body.error, /Can't read the local transcription key file/);
  for (const bad of ['', '\n', `${KEY}\nsecond line`]) {
    fs.writeFileSync(keyFile, bad);
    const r = await run({ transcription });
    assert.equal(r.status, 502);
    assert.match(r.body.error, /empty or not a single key/);
  }
  assert.deepEqual(urls, []);
});

test('an invalid setting is logged at start and refuses every recording', async () => {
  const urls = watchFetch();
  const ok = { url: 'https://stt.example/v1/audio/transcriptions', keyFile: '/k' };
  const bad = [null, false, '', 'https://stt.example', [], {}, { url: ok.url }, { keyFile: '/k' }, { ...ok, url: 'ftp://x/y' }, { ...ok, url: 'stt.example' },
    { ...ok, url: 'https://u:p@stt.example/' }, { ...ok, keyFile: 'relative/key' }, { ...ok, keyFile: '' }, { ...ok, keyfile: '/k' }];
  for (const value of bad) {
    const logged = [];
    const transcription = loadTranscription({ plugins: { entries: { connector: { config: { transcription: value } } } } }, { logError: m => logged.push(m) });
    assert.ok(transcription?.error, JSON.stringify(value));
    assert.equal(logged.length, 1);
    const r = await run({ transcription });
    assert.equal(r.status, 502);
    assert.match(r.body.error, /setting is invalid/);
  }
  assert.deepEqual(urls, []);
});

test('parseTranscription: unset is null, ~/ is the home directory', () => {
  assert.equal(parseTranscription(undefined), null);
  assert.equal(loadTranscription({}), null);
  assert.deepEqual(parseTranscription({ url: 'https://stt.example/t', keyFile: '~/k' }), { url: 'https://stt.example/t', keyFile: path.join(os.homedir(), 'k') });
});

test('unset: OpenAI as before', async () => {
  let sent;
  const urls = watchFetch(init => { sent = init; return Response.json({ text: 'hi' }); });
  assert.deepEqual((await run({ transcription: null })).body, { text: 'hi' });
  assert.deepEqual(urls, ['https://api.openai.com/v1/audio/transcriptions']);
  assert.equal(sent.headers.Authorization, 'Bearer sk-openai');
  const form = await new Response(sent.body, { headers: { 'content-type': sent.headers['Content-Type'] } }).formData();
  assert.deepEqual([form.get('model'), form.get('response_format'), form.get('file').name], ['whisper-1', 'json', 'audio.webm']);
  watchFetch(() => new Response('no', { status: 401 }));
  assert.deepEqual((await run({})).body, { error: 'Whisper API error: 401' });
  const none = await run({ openaiApiKey: null });
  assert.deepEqual([none.status, none.body], [500, { error: 'No OpenAI API key configured' }]);
});
