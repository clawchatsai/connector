// Read aloud, streamed: one extra DataChannel per piece of text, labelled SPEECH_LABEL. The browser gets the audio while
// the gateway's text-to-speech provider still generates it (tts.speak answers only when the whole clip is done).
//
// Protocol: the browser sends one text message, {"text"}. The connector answers {"type":"start","mimeType"}, then the audio as
// binary messages, then {"type":"end"}; or, at any point, {"type":"error","message","unsupported"?}. `unsupported`: this
// provider can't stream mp3, ask tts.speak instead. The browser closes the channel; closing early cancels the generation.
//
// The label keeps the "tunnel:" prefix on purpose: connectors without this module close such a channel, while any other
// unknown label would replace the browser's main channel there.
// Callers only pass channels from an authenticated browser connection (never a share peer).

import { CHUNK, HIGH_WATER, LOW_WATER } from './desktop-tunnel.js';

export const SPEECH_LABEL = 'tunnel:/speech';
/** Whole generation of one piece. The provider's own default (30 s) also cuts a stream that is still delivering.
 *  A provider that never answers keeps its request this long after a Stop: textToSpeechStream takes no abort signal. */
const SYNTHESIS_TIMEOUT_MS = 2 * 60_000;
/** No request from the browser, or no audio from the provider, for this long: give up. */
const SILENCE_TIMEOUT_MS = 30_000;
const FAILED_CLOSE_MS = 2000;

/**
 * Serve one speech channel.
 * @param {object} dc  W3C-style RTCDataChannel
 * @param {{ tts?: { textToSpeechStream?: Function }, getConfig: () => object, log?: object, silenceMs?: number }} o
 *        `tts`: api.runtime.tts; `getConfig`: the gateway's current config
 * @returns {{ close(): void }}
 */
export function openSpeechStream(dc, { tts, getConfig, log = console, silenceMs = SILENCE_TIMEOUT_MS }) {
  let closed = false, requested = false;
  let speech = null; // the provider's stream, while it is open
  let drained = null; // resolves the wait for a full channel
  let timer = null;

  const send = data => { if (!closed && dc.readyState === 'open') dc.send(typeof data === 'string' || ArrayBuffer.isView(data) ? data : JSON.stringify(data)); };
  const stop = () => {
    clearTimeout(timer);
    drained?.();
    const s = speech;
    speech = null;
    s?.reader.cancel().catch(() => {});
    s?.release?.().catch(() => {});
  };
  const fail = (message, extra) => {
    if (closed) return;
    log.warn?.(`[speech] ${message}`);
    try { send({ type: 'error', message, ...extra }); } catch { /* channel gone */ }
    closed = true;
    stop();
    setTimeout(close, FAILED_CLOSE_MS).unref?.(); // the browser closes it on reading the error; this one didn't
  };
  const close = () => {
    closed = true;
    stop();
    try { dc.close(); } catch { /* gone */ }
  };
  const waitFor = what => {
    clearTimeout(timer);
    timer = setTimeout(() => fail(`${what} for ${Math.round(silenceMs / 1000)} seconds.`), silenceMs);
    timer.unref?.();
  };

  async function speak(text) {
    waitFor('The speech provider sent no audio');
    // disableFallback: a failing provider is reported, instead of the text going to another one.
    const result = await tts.textToSpeechStream({ text, cfg: getConfig(), timeoutMs: SYNTHESIS_TIMEOUT_MS, disableFallback: true });
    if (!result.success || !result.audioStream) {
      const unsupported = result.attempts?.some(a => a.reasonCode === 'unsupported_for_streaming');
      return fail(result.error || 'Speech synthesis failed.', unsupported ? { unsupported } : undefined);
    }
    speech = { reader: result.audioStream.getReader(), release: result.release };
    if (closed) return stop(); // stopped while the provider was connecting
    if (result.fileExtension !== '.mp3') return fail(`The provider streams ${result.outputFormat}, not mp3.`, { unsupported: true });
    send({ type: 'start', mimeType: 'audio/mpeg' });
    for (;;) {
      const { done, value } = await speech.reader.read()
        .catch(e => { throw new Error(`The provider's audio broke off (${e?.message || e}).`); });
      if (closed) return;
      if (done) break;
      waitFor('The speech provider sent no audio');
      for (let i = 0; i < value.length; i += CHUNK) send(value.subarray(i, i + CHUNK));
      if (dc.bufferedAmount > HIGH_WATER) {
        clearTimeout(timer); // the browser's link is slow, not the provider
        await new Promise(resolve => {
          drained = resolve;
          if (dc.bufferedAmount <= LOW_WATER) resolve(); // drained before anyone listened
        });
        drained = null;
        if (closed) return;
        waitFor('The speech provider sent no audio');
      }
    }
    clearTimeout(timer);
    send({ type: 'end' });
    stop();
  }

  dc.bufferedAmountLowThreshold = LOW_WATER;
  dc.onbufferedamountlow = () => drained?.();
  dc.onclose = () => { closed = true; stop(); };
  dc.onmessage = event => {
    if (closed || requested) return;
    requested = true;
    let text;
    try { text = JSON.parse(event.data).text; } catch { /* reported below */ }
    if (typeof text !== 'string' || !text.trim()) return fail('No text to read.');
    if (!tts?.textToSpeechStream) return fail('This gateway cannot stream speech.', { unsupported: true });
    speak(text).catch(e => fail(e?.message || String(e)));
  };
  waitFor('No speech request arrived');
  return { close };
}
