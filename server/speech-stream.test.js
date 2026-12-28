import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openSpeechStream, SPEECH_LABEL } from './speech-stream.js';
import { parseTunnelLabel, CHUNK, HIGH_WATER } from './desktop-tunnel.js';

const settle = (ms = 5) => new Promise(r => setTimeout(r, ms));
const log = { warn() {} };

function fakeChannel() {
  return {
    label: SPEECH_LABEL, readyState: 'open', bufferedAmount: 0, sent: [], closed: false,
    send(data) { this.sent.push(typeof data === 'string' ? JSON.parse(data) : Buffer.from(data)); },
    close() { if (this.closed) return; this.closed = true; this.readyState = 'closed'; this.onclose?.(); },
    ask(message) { this.onmessage({ data: typeof message === 'string' ? message : JSON.stringify(message) }); },
    types() { return this.sent.map(m => (Buffer.isBuffer(m) ? m.length : m.type)); },
  };
}
/** A provider whose stream the test feeds. */
function provider(over = {}) {
  const p = { calls: [], cancelled: 0, released: 0, push: null, end: null, error: null };
  p.textToSpeechStream = async params => {
    p.calls.push(params);
    const audioStream = new ReadableStream({
      start(c) { p.push = n => c.enqueue(new Uint8Array(n)); p.end = () => c.close(); p.error = e => c.error(e); },
      cancel() { p.cancelled++; },
    });
    return { success: true, audioStream, release: async () => { p.released++; }, outputFormat: 'mp3', fileExtension: '.mp3', ...over };
  };
  return p;
}
const open = (dc, tts, o = {}) => openSpeechStream(dc, { tts, getConfig: () => ({ tts: { provider: 'openai' } }), log, ...o });

test('a connector without this module closes the channel instead of taking it for the main one', () => {
  assert.equal(parseTunnelLabel(SPEECH_LABEL), null);
  assert.ok(SPEECH_LABEL.startsWith('tunnel:'));
});

test('audio goes out while it is generated, in pieces, then end; the text goes to the configured provider only', async () => {
  const dc = fakeChannel(), p = provider();
  open(dc, p);
  dc.ask({ text: 'Hello.' });
  await settle();
  p.push(10);
  await settle();
  assert.deepEqual(dc.types(), ['start', 10]);
  assert.equal(dc.sent[0].mimeType, 'audio/mpeg');
  p.push(CHUNK * 2 + 5);
  p.end();
  await settle();
  assert.deepEqual(dc.types(), ['start', 10, CHUNK, CHUNK, 5, 'end']);
  assert.equal(p.released, 1);
  const { text, cfg, disableFallback, timeoutMs } = p.calls[0];
  assert.deepEqual([text, cfg, disableFallback], ['Hello.', { tts: { provider: 'openai' } }, true]);
  assert.ok(timeoutMs > 30_000, 'the default would cut a running stream');
});

test('the browser closes the channel: generation is cancelled', async () => {
  const dc = fakeChannel(), p = provider();
  open(dc, p);
  dc.ask({ text: 'Hello.' });
  await settle();
  p.push(10);
  await settle();
  dc.close();
  await settle();
  assert.deepEqual([p.cancelled, p.released], [1, 1]);
  assert.deepEqual(dc.types(), ['start', 10]);
});

test('closed while the provider is still connecting: its stream is cancelled when it arrives', async () => {
  const dc = fakeChannel(), p = provider();
  let go;
  const connecting = { textToSpeechStream: async params => { await new Promise(r => { go = r; }); return p.textToSpeechStream(params); } };
  open(dc, connecting);
  dc.ask({ text: 'Hello.' });
  await settle();
  dc.close();
  go();
  await settle();
  assert.deepEqual([p.cancelled, p.released, dc.sent.length], [1, 1, 0]);
});

test('failures reach the browser: provider error, broken stream, bad request', async () => {
  for (const [tts, ask, message] of [
    [{ textToSpeechStream: async () => ({ success: false, error: 'busy (409)', attempts: [{ reasonCode: 'provider_error' }] }) }, { text: 'Hi' }, 'busy (409)'],
    [{ textToSpeechStream: async () => { throw new Error('No key'); } }, { text: 'Hi' }, 'No key'],
    [provider(), { text: ' ' }, 'No text to read.'],
    [provider(), 'not json', 'No text to read.'],
  ]) {
    const dc = fakeChannel();
    open(dc, tts);
    dc.ask(ask);
    await settle();
    assert.deepEqual(dc.sent, [{ type: 'error', message }]);
  }
  const dc = fakeChannel(), p = provider();
  open(dc, p);
  dc.ask({ text: 'Hi' });
  await settle();
  p.push(3);
  await settle();
  p.error(new Error('terminated'));
  await settle();
  assert.deepEqual(dc.sent.at(-1), { type: 'error', message: "The provider's audio broke off (terminated)." });
  assert.equal(p.released, 1);
});

test('no streaming here: the browser is told to use tts.speak', async () => {
  const wav = provider({ outputFormat: 'wav', fileExtension: '.wav' });
  for (const tts of [undefined, wav, { textToSpeechStream: async () => ({ success: false, error: 'x', attempts: [{ reasonCode: 'unsupported_for_streaming' }] }) }]) {
    const dc = fakeChannel();
    open(dc, tts);
    dc.ask({ text: 'Hi' });
    await settle();
    assert.deepEqual([dc.sent.length, dc.sent[0].type, dc.sent[0].unsupported], [1, 'error', true]);
  }
  assert.equal(wav.released, 1);
});

test('a slow link: the provider is read no further until the channel drains', async () => {
  const dc = fakeChannel(), p = provider();
  open(dc, p, { silenceMs: 40 });
  dc.ask({ text: 'Hi' });
  await settle();
  dc.bufferedAmount = HIGH_WATER + 1;
  p.push(1);
  await settle();
  p.push(2);
  await settle(80); // longer than the silence limit: waiting for the link is not a silent provider
  assert.deepEqual(dc.types(), ['start', 1]);
  dc.bufferedAmount = 0;
  dc.onbufferedamountlow();
  await settle();
  assert.deepEqual(dc.types(), ['start', 1, 2]);
  dc.close();
});

test('silence is an error: no request, or a provider that never answers or stalls', async () => {
  const idle = fakeChannel();
  open(idle, provider(), { silenceMs: 20 });
  await settle(40);
  assert.match(idle.sent[0].message, /No speech request/);
  const hung = fakeChannel();
  open(hung, { textToSpeechStream: () => new Promise(() => {}) }, { silenceMs: 20 });
  hung.ask({ text: 'Hi' });
  await settle(40);
  assert.match(hung.sent[0].message, /sent no audio/);
  const stalled = fakeChannel(), p = provider();
  open(stalled, p, { silenceMs: 20 });
  stalled.ask({ text: 'Hi' });
  await settle();
  p.push(1);
  await settle(50);
  assert.match(stalled.sent.at(-1).message, /sent no audio/);
  assert.equal(p.cancelled, 1);
});
