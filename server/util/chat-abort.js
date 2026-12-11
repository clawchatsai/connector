// chat.abort with the physical-session fence: `sessionId` next to the exact `runId` means a Stop lands only on the
// session the run started in, never on the one that replaced it (owner hit /new, the session was made again).

/**
 * @param {(m: string, p: object, t?: number) => Promise<any>} request  gateway RPC
 */
export function createChatAbort(request) {
  return {
    /** The session's physical id, to fence a later abort (null on failure). */
    async sessionIdOf(sessionKey) {
      const r = await request('sessions.describe', { key: sessionKey }, 5000).catch(() => null);
      return typeof r?.session?.sessionId === 'string' && r.session.sessionId ? r.session.sessionId : null;
    },
    /** Abort one run, fenced to its session when both its runId and sessionId are known. */
    abort({ sessionKey, runId, sessionId }) {
      return request('chat.abort', { sessionKey, runId, ...(sessionId && runId ? { sessionId } : {}) });
    },
  };
}
