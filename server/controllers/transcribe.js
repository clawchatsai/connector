import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { send, sendError } from '../util/http.js';

const OPENAI_URL = 'https://api.openai.com/v1/audio/transcriptions';
const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
// Under the browser's 30 s request timeout (clawchats frontend/transport.js), so the user sees our reason, not its.
const LOCAL_TIMEOUT_MS = 25_000;
const CONFIG_PATH = 'plugins.entries.connector.config.transcription';

/**
 * Parse the plugin's `transcription` config: null when it isn't set (recordings go to OpenAI), `{ url, keyFile }` when
 * valid, `{ error }` when malformed. A malformed value is never read as "not set": the user asked for recordings to
 * stay off OpenAI, so every request is refused until it is fixed.
 */
export function parseTranscription(value) {
  if (value === undefined) return null;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { error: 'it must be an object like { "url": "https://…/v1/audio/transcriptions", "keyFile": "~/…" }' };
  const extra = Object.keys(value).filter(k => k !== 'url' && k !== 'keyFile');
  if (extra.length) return { error: `unknown key ${extra.join(', ')} (only "url" and "keyFile")` };
  const url = typeof value.url === 'string' && URL.canParse(value.url) ? new URL(value.url) : null;
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) return { error: '"url" must be an http(s) URL without a user name or password' };
  if (typeof value.keyFile !== 'string' || !/^(~\/|\/)./.test(value.keyFile)) return { error: '"keyFile" must be an absolute or ~/ path' };
  return { url: url.href, keyFile: value.keyFile.replace(/^~(?=\/)/, os.homedir()) };
}

/** The gateway config's `transcription` setting, parsed; a malformed one is logged once, at plugin start. */
export function loadTranscription(config, { pluginId = 'connector', logError = console.error } = {}) {
  const parsed = parseTranscription(config?.plugins?.entries?.[pluginId]?.config?.transcription);
  if (parsed?.error) logError(`[clawchats] The connector's transcription setting (${CONFIG_PATH}) is invalid: ${parsed.error}. Dictation is refused until it is fixed.`);
  return parsed;
}

/** The multipart upload both servers take: the recording as the browser made it, plus the model and format fields. */
function buildUpload(audio, contentType) {
  const ext = contentType.includes('wav') ? 'wav' : contentType.includes('mp4') || contentType.includes('m4a') ? 'm4a' : contentType.includes('ogg') ? 'ogg' : 'webm';
  const boundary = '----WhisperBoundary' + Date.now();
  const body = Buffer.concat([
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="audio.${ext}"\r\nContent-Type: ${contentType}\r\n\r\n`,
    audio,
    `\r\n--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\nwhisper-1\r\n`,
    `--${boundary}\r\nContent-Disposition: form-data; name="response_format"\r\n\r\njson\r\n`,
    `--${boundary}--\r\n`,
  ].map(p => typeof p === 'string' ? Buffer.from(p) : p));
  return { body, type: `multipart/form-data; boundary=${boundary}` };
}

/** Send the recording to the configured server and nowhere else; every failure is a 502 that says why. */
async function transcribeLocally(res, { url, keyFile, error }, upload, timeoutMs) {
  const fail = (reason, detail = '') => {
    console.error(`[transcribe] ${reason}${detail && `: ${detail}`}`);
    return sendError(res, 502, reason);
  };
  if (error) return fail('The local transcription setting is invalid; see the gateway log', error);

  // Read per request, so a rotated key needs no reload. Checked here because fetch quotes a bad header value, key
  // included, in its error message.
  let key;
  try { key = (await fs.promises.readFile(keyFile, 'utf8')).trim(); }
  catch (e) { return fail("Can't read the local transcription key file", `${path.basename(keyFile)} ${e.code}`); }
  if (!/^[\x21-\x7e]+$/.test(key)) return fail('The local transcription key file is empty or not a single key');

  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': upload.type },
      body: upload.body,
      redirect: 'error', // the recording goes to the configured server only
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await resp.text();
    if (!resp.ok) return fail(`The local transcription server returned HTTP ${resp.status}`, text.slice(0, 300).replaceAll(key, '<key>'));
    let result;
    try { result = JSON.parse(text); } catch { /* reported below */ }
    if (typeof result?.text !== 'string') return fail('The local transcription server sent no transcript');
    return send(res, 200, { text: result.text });
  } catch (e) {
    if (e.name === 'TimeoutError') return fail(`The local transcription server didn't answer within ${timeoutMs / 1000} s`);
    return fail("Can't reach the local transcription server", e.cause?.code || e.cause?.message || e.message);
  }
}

export async function handleTranscribe(req, res, opts = {}) {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const audioBuffer = Buffer.concat(chunks);

    if (audioBuffer.length === 0) return send(res, 400, { error: 'No audio data' });
    if (audioBuffer.length > MAX_AUDIO_BYTES) return send(res, 400, { error: 'Audio too large (max 25MB)' });

    const upload = buildUpload(audioBuffer, req.headers['content-type'] || 'audio/webm');
    // Set (even if invalid): this server only, never OpenAI.
    if (opts.transcription) return await transcribeLocally(res, opts.transcription, upload, opts.timeoutMs ?? LOCAL_TIMEOUT_MS);

    // API key is resolved by the plugin host (src/index.ts) and passed via opts.openaiApiKey.
    const apiKey = opts.openaiApiKey;
    if (!apiKey) return send(res, 500, { error: 'No OpenAI API key configured' });

    const resp = await fetch(OPENAI_URL, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': upload.type },
      body: upload.body,
    });

    if (!resp.ok) {
      console.error('Whisper API error:', resp.status, await resp.text());
      return send(res, 502, { error: `Whisper API error: ${resp.status}` });
    }
    const result = await resp.json();
    return send(res, 200, { text: result.text || '' });
  } catch (err) {
    console.error('Transcribe error:', err);
    return send(res, 500, { error: err.message });
  }
}
