// `switch_agent`: on an Omi call, the agent he is talking to puts him through to another one ("put me through to Homia Ops")
// or back home ("back to Homia"). omi-server makes the switch: it sees this tool start in the call's chat (the gateway's
// session.tool event) and reports what became of it through the gateway method clawchats.omi.switched. The tool waits for
// that report, so it never claims a switch that didn't happen. Design: omi-server specs/agent-handoff.md.

const ACK_MS = 4_000;      // omi-server answers at once when a call is live in this chat; silence = no call
const DONE_MS = 40_000;    // hanging up (10 s) + the new call coming up (20 s), and some
const EARLY_MS = 10_000;   // a report can beat the tool's own start: kept this long
const STATUSES = ['started', 'done', 'failed'];

const NO_CALL = 'Not switched: no Omi call is live in this chat right now. Tell him so; if he asks again, try again.';
const UNKNOWN = 'The switch started, but whether it went through is unknown. Don\'t tell him it worked.';

/** Reports from omi-server matched to waiting tool calls, by chat and target (the two sides have different tool-call ids). */
export function createSwitchDesk({ ackMs = ACK_MS, doneMs = DONE_MS, now = Date.now } = {}) {
  const waiting = new Map(); // chat → { to, report(r) }: the latest request in a chat; an earlier one is over
  const early = new Map();   // chat → { to, reports, at }
  return {
    /** Wait for the outcome of `to`, asked for in chat `key`: { ok: true } or { error }. */
    wait(key, to, signal) {
      return new Promise(resolve => {
        let timer;
        const finish = r => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', aborted);
          if (waiting.get(key) === entry) waiting.delete(key);
          resolve(r);
        };
        const aborted = () => finish({ error: 'Cancelled: he asked for something else.' });
        const entry = {
          to,
          finish,
          report({ status, message }) {
            if (status === 'done') return finish({ ok: true });
            if (status === 'failed') return finish({ error: message || 'The switch failed; he is still on this call.' });
            clearTimeout(timer);
            timer = setTimeout(() => finish({ error: UNKNOWN }), doneMs);
          },
        };
        waiting.get(key)?.finish({ error: 'Replaced by a newer switch request.' });
        waiting.set(key, entry);
        timer = setTimeout(() => finish({ error: NO_CALL }), ackMs);
        if (signal?.aborted) return aborted();
        signal?.addEventListener('abort', aborted);
        const e = early.get(key);
        early.delete(key);
        if (e?.to === to && now() - e.at < EARLY_MS) for (const r of e.reports) entry.report(r);
      });
    },
    /** clawchats.omi.switched: { sessionKey, to, status: started|done|failed, message? }. Throws on a malformed report. */
    report(p) {
      const { sessionKey: key, to, status } = p ?? {};
      if (typeof key !== 'string' || !key || typeof to !== 'string' || !to || !STATUSES.includes(status)) throw new Error('needs sessionKey, to and status (started, done or failed)');
      const r = { status, message: typeof p.message === 'string' ? p.message.slice(0, 500) : '' };
      const w = waiting.get(key);
      if (w?.to === to) { w.report(r); return { waiting: true }; }
      for (const [k, e] of early) if (now() - e.at >= EARLY_MS) early.delete(k);
      // Only the first report of a switch opens an entry: a late "done" of a cancelled request must not answer the next one.
      const e = early.get(key);
      if (e?.to === to && status !== 'started') e.reports.push(r);
      else if (status !== 'done') early.set(key, { to, reports: [r], at: now() });
      return { waiting: false };
    },
  };
}

const spoken = row => (row.names[0] ?? row.agent).replace(/(^|\s)\S/g, c => c.toUpperCase());

/**
 * Who chat `key` can switch to: { id, name, also }[]; [] = not an Omi chat (Talks in, or a chat on the handoff list). Home goes
 * by its agent's own id, which is what the agents reach for ("homia"); "home" when Talks in isn't chosen yet.
 */
export function switchTargets(config, key) {
  const here = config.handoff.find(r => r.chat === key);
  if (!here && key !== config.homeChat) return [];
  const home = config.homeChat?.split(':')[1] ?? 'home';
  const agents = config.handoff.filter(r => r.chat !== key && r.agent !== home).map(r => ({ id: r.agent, name: spoken(r), also: r.names.slice(1) }));
  return key === config.homeChat ? agents : [{ id: home, name: 'their main assistant (home)', also: [], home: true }, ...agents];
}

const compact = s => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
/** The target an agent means by `to`: its id, else its id or a name however it is written ("HomiaDev" for main = "homia dev").
 *  Same rule as omi-server (handoff.ts switchTarget), which reads the same `to`. */
export function findTarget(targets, to) {
  const c = compact(to);
  return targets.find(t => t.id === to) ?? (c ? targets.find(t => [t.id, t.name, ...t.also].some(n => compact(n) === c)) ?? (c === 'home' ? targets.find(t => t.home) : undefined) : undefined);
}

/**
 * Told to the agent wherever the tool is on offer (registerTool promptGuidance). Without it a real agent passed the question
 * on itself (sessions_send) instead of putting him through, and after one failed try it stopped trying (2026-12-21).
 */
export const SWITCH_GUIDANCE = '## Putting the user through to another agent\n'
  + 'The user talks to you in this chat on voice calls (Talk sessions). "Put me through to ...", "switch me to ...", "let me talk to ..." and "back to Homia" ask you to move their call to that agent. '
  + '`switch_agent({ to: "<agent id>" })` does that, and nothing else can: call it first, before anything else, every time they ask. '
  + 'What they add for that agent ("... and ask if ...") goes in `question`; they will talk to it themselves, so don\'t look it up, and don\'t message the agent for them. '
  + 'Never say you can\'t transfer them without having called it for this request: it returns whether it worked.';

const result = obj => ({ content: [{ type: 'text', text: JSON.stringify(obj) }], details: obj });

/** The tool descriptor (plugin tool factory v2). `getConfig()` = the validated omi settings, null until the app runs. */
export function switchAgentTool(getConfig, desk) {
  return {
    contextVersion: 2,
    create(context) {
      const key = context?.sessionKey;
      const config = getConfig();
      const targets = key && config ? switchTargets(config, key) : [];
      if (!targets.length) return null;
      return {
        name: 'switch_agent',
        label: 'Switch agent',
        description: 'Put the user through to another agent: their voice call moves to that agent and ends here. '
          + 'Use it when they ask to talk to one themselves ("put me through to …", "switch me to …", "let me talk to …", "back to Homia"). '
          + 'Not for passing on a message, asking an agent something for them, or talk about an agent. '
          + 'Call it right away and say nothing first; it returns what really happened. Agents: '
          + targets.map(t => `${t.id} = ${t.name}${t.also.length ? ` (also ${t.also.join(', ')})` : ''}`).join('; ') + '.',
        parameters: {
          type: 'object', additionalProperties: false, required: ['to'],
          properties: {
            // No enum: the gateway refuses anything outside it before the tool runs, and agents also pass names ("HomiaDev").
            to: { type: 'string', minLength: 1, maxLength: 64, description: `The agent he asked for: ${targets.map(t => t.id).join(', ')}` },
            question: { type: 'string', maxLength: 1000, description: 'What he already said he wants from that agent, in his words. Leave out if nothing.' },
          },
        },
        async execute(_id, params, signal) {
          const t = findTarget(targets, params?.to);
          if (!t) return result({ error: `Unknown agent. Use one of: ${targets.map(x => `${x.id} (${x.name})`).join(', ')}` });
          const r = await desk.wait(key, params.to, signal); // omi-server reports with the same words
          return result(r.ok ? { status: 'switched', to: t.id, note: `He is on the line with ${t.name} now and no longer hears you. Nothing more to say.` } : r);
        },
      };
    },
  };
}
