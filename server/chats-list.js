// clawchats.chats.list: the ClawChats sidebar (projects and their chats) for clients that aren't a browser
// (the Even G2 glasses through omi-server). Read-only gateway method, scope operator.read.
//
// Which sessions are chats is the lens's call (server/session-lens.js): the roster goes through the same
// filter as a browser's sessions.list. Grouping, order and titles mirror the browser store
// (clawchats frontend/chat-store.js projects() / threads() / threadTitle()); keep the two in step.
// Nested children (spawned sub-agent chats) are left out: open their parent.

const DEFAULT_PROJECT = 'Default';
const PLACEHOLDER_TITLE = 'New chat';
const PAGE = 1000;
const MAX_PAGES = 50;
// Session rows this answer carries per chat (the glasses show title, unread, running and subagents).
const PREVIEW_MAX = 200;

/** chat-store.js projectOf */
export function projectOf(row) {
  return (row && typeof row.category === 'string' && row.category.trim()) ? row.category : DEFAULT_PROJECT;
}

/** chat-store.js activityAt */
export function activityAt(row) {
  return row.lastInteractionAt || row.lastActivityAt || row.updatedAt || row.createdAt || 0;
}

function hasOwnCategory(row) {
  return typeof row.category === 'string' && row.category.trim().length > 0;
}

/** chat-store.js isNested: a spawned child, unless it is a persistent session placed in its own group. */
export function isNested(row) {
  return !!(row && row.ccParentKey) && (/^agent:[^:]+:subagent:/.test(row.key || '') || !hasOwnCategory(row));
}

/** chat-store.js threadTitle (Control UI sidebar precedence); team chats' fallback names live in the browser. */
export function threadTitle(row) {
  const t = row && (row.label || row.displayName || row.derivedTitle || row.autoLabel);
  return (typeof t === 'string' && t.trim()) ? t.trim() : PLACEHOLDER_TITLE;
}

/** chat-store.js threads() order: completed last; pinned first by pinnedAt; then most recent activity. */
export function compareThreads(a, b) {
  if (!!a.archived !== !!b.archived) return a.archived ? 1 : -1;
  if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
  if (a.pinned) return (a.pinnedAt || 0) - (b.pinnedAt || 0);
  return activityAt(b) - activityAt(a);
}

/**
 * Group lens-visible rows into projects, as the sidebar does.
 * @param {object[]} rows    rows the lens let through (trimmed, with ccParentKey)
 * @param {string[]} groups  gateway session groups, in position order
 */
export function groupChats(rows, groups) {
  const names = [...groups];
  if (!names.includes(DEFAULT_PROJECT)) names.unshift(DEFAULT_PROJECT);
  const listed = rows.filter(r => r && !r.incognito && !isNested(r));
  for (const r of listed) { const p = projectOf(r); if (!names.includes(p)) names.push(p); }
  return names.map(name => {
    const chats = listed.filter(r => projectOf(r) === name).sort(compareThreads).map(r => ({
      key: r.key,
      title: threadTitle(r),
      unread: !!r.unread && !r.archived,
      // Mark-as-read guard (chat-store markRead: expectedMarkedUnreadAt), so a newer "mark unread" wins.
      markedUnreadAt: r.markedUnreadAt ?? null,
      pinned: !!r.pinned,
      completed: !!r.archived,
      running: !!r.hasActiveRun,
      // Something it spawned is at work, at any depth (sub-chats too): idle itself, but not done (sidebar "Subagents working").
      subagents: r.hasActiveSubagentRun === true,
      activityAt: activityAt(r),
      ...(typeof r.lastMessagePreview === 'string' && r.lastMessagePreview ? { preview: r.lastMessagePreview.slice(0, PREVIEW_MAX) } : {}),
    }));
    return { name, unread: chats.filter(c => c.unread).length, chats };
  });
}

/**
 * The method body. `request` is the connector's gateway RPC; `lens` the SessionLens.
 * `styles` (optional) returns the project styles extras ({ [project]: { preset, … } }): a project's saved new-chat
 * preset goes with it, so a client creating a chat there starts it the way the web app does (project-preset.js).
 * Returns { projects: [{ name, unread, preset?, chats: [{ key, title, unread, markedUnreadAt, pinned, completed, running, subagents, activityAt, preview? }] }] }.
 */
export async function listChats({ lens, request, styles }) {
  if (!lens || !request) throw new Error('ClawChats connector is not running yet');
  const rows = [];
  let offset;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await request('sessions.list', {
      excludeSubagents: false, excludeCron: true, excludeSystem: true,
      archived: 'all', limit: PAGE, includeDerivedTitles: true, ...(offset != null ? { offset } : {}),
    }, 60000);
    rows.push(...(res?.sessions || []));
    if (!res?.hasMore || res.nextOffset == null) break;
    offset = res.nextOffset;
  }
  // Through the lens, as a browser's list is (it learns the whole roster first: children can precede parents).
  const visible = lens.visibleRows(rows);
  const g = await request('sessions.groups.list', {}, 15000);
  const groups = ((g && g.groups) || []).slice().sort((a, b) => a.position - b.position).map(x => x.name);
  const projects = groupChats(visible, groups);
  let st = {};
  try { st = (styles && styles()) || {}; } catch { st = {}; } // no presets beats no list
  for (const p of projects) { const preset = st[p.name]?.preset; if (preset && typeof preset === 'object') p.preset = preset; }
  return { projects };
}
