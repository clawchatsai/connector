import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createChatAbort } from './chat-abort.js';

function gateway() {
  const calls = [];
  const request = async (method, params) => {
    calls.push({ method, params });
    if (method === 'sessions.describe') return { session: { key: params.key, sessionId: 'phys-1' } };
    return { ok: true };
  };
  return { calls, request, aborts: () => calls.filter(c => c.method === 'chat.abort').map(c => c.params) };
}

test('Stop carries the session fence', async () => {
  const g = gateway();
  const a = createChatAbort(g.request);
  const sessionId = await a.sessionIdOf('k');
  assert.equal(sessionId, 'phys-1');
  await a.abort({ sessionKey: 'k', runId: 'r1', sessionId });
  assert.deepEqual(g.aborts(), [{ sessionKey: 'k', runId: 'r1', sessionId: 'phys-1' }]);
});

test('no fence without both runId and sessionId', async () => {
  const g = gateway();
  const a = createChatAbort(g.request);
  await a.abort({ sessionKey: 'k', runId: 'r1', sessionId: null });
  await a.abort({ sessionKey: 'k', sessionId: 's' });
  assert.deepEqual(g.aborts(), [{ sessionKey: 'k', runId: 'r1' }, { sessionKey: 'k', runId: undefined }]);
});

test('a refused fenced abort is never retried without the fence', async () => {
  let n = 0;
  const request = async () => { n++; throw Object.assign(new Error('sessionId does not match'), { gatewayCode: 'INVALID_REQUEST' }); };
  await assert.rejects(createChatAbort(request).abort({ sessionKey: 'k', runId: 'r', sessionId: 's' }), /does not match/);
  assert.equal(n, 1);
});

test('describe failure: null, so the abort goes unfenced', async () => {
  const a = createChatAbort(async () => { throw new Error('down'); });
  assert.equal(await a.sessionIdOf('k'), null);
});
