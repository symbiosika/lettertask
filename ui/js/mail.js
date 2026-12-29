// Mail module of the main window: folder tree, message list, reading pane, mail actions.
import { call, openWindow, isMobile } from './api.js';
import { h, esc, $, load, store, debounce, dateGroup, dueGroup, fmtListDate, displayName, initials, avatarColor } from './util.js';
import { icon } from './icons.js';
import { isImap, isGoogle, kindLabel, kindClass, accountAvatar, accountLabel } from './accounts.js';
import { showMenu, showMenuAt, reportError, toast, confirmDialog, promptDialog, modal } from './dialogs.js';
import { chipHtml, getCategories, presetHex, swatchHtml, visibleCats, hiddenCats, isLaneCategory, laneCategory, laneName, isTaskMail } from './categories.js';
import { renderMessage, printMessage } from './mailview.js';
import { addrAttrs } from './contactcard.js';
import { openTagPicker, countTagUse } from './tagpicker.js';
import { fmtDueShort, fmtSnoozeTarget } from './snooze.js';
import { state, mailboxes, mailboxById, accountOfMailbox, foldersOf, folderById, wellKnown, loadFolders, lanesOf, loadLanes } from './state.js';
import { createBoard, viewToggle, laneOf } from './kanban.js';
import { recurrenceOf, recurrenceBadgeHtml, recurrenceMenuItems, recurrenceCategory, isRecurrenceCategory, recurrenceLabel } from './recurrence.js';
import { burst, celebrateEmptyInbox } from './confetti.js';

/** Pseudo folder id of the "Heute" view (all accounts). */
export const TODAY = '__today__';
export function isToday() { return state.current.folderId === TODAY; }
const today = { due: [], todo: [], count: 0 };
/** Pseudo folder id of the "Delegiert" view: delegated tasks of all accounts. */
export const DELEGATED = '__delegated__';
/** Max. time (ms) the empty list waits for the first sync before showing "empty". */
const SYNC_TIMEOUT = 30000;
export function isDelegated() { return state.current.folderId === DELEGATED; }
/** Views built from several accounts instead of one folder. */
export function isVirtual() { return isToday() || isDelegated(); }
/** Pseudo folder id of the "Geteilter Posteingang": the inboxes of all mailboxes in one list. */
export const ALLINBOX = '__allinbox__';
export function isAllInbox() { return state.current.folderId === ALLINBOX; }
/** Rows of several mailboxes (virtual views, shared inbox). */
function isMixed() { return isVirtual() || isAllInbox(); }
/** Colour of a mailbox: its account badge colour, else the avatar colour of the address. */
export function mailboxColor(mbId) {
  const mb = mailboxById(mbId);
  if (!mb) return '#9aa1ab';
  const acc = state.accounts.find((a) => a.id === mb.accountId);
  return (mb.kind === 'primary' && acc && acc.badge && acc.badge.color) || avatarColor(mb.address || mb.displayName);
}
/** Max. mails per mailbox in the shared inbox (grows with "load more"). */
const allInbox = { limit: 200, more: false };
/** Groups message ids by their mailbox (mixed views may select several). */
function byMailbox(ids) {
  const out = new Map();
  for (const id of ids) {
    const m = findItem(id);
    const mb = (m && m.mailboxId) || mbOf([id]);
    if (!out.has(mb)) out.set(mb, []);
    out.get(mb).push(id);
  }
  return out;
}
const delegations = { items: [], person: null };
/** Assignee address of a delegated task (hidden "[D_<address>]" category). */
export function delegateOf(m) {
  const c = (m.categories || []).find((x) => x.startsWith('[D_') && x.endsWith(']') && x.includes('@'));
  return c ? c.slice(3, -1) : null;
}
function delegateName(m) {
  const addr = delegateOf(m);
  const a = (m.to || []).find((x) => (x.address || '').toLowerCase() === addr);
  return (a && a.name) || addr;
}
import { openCategoryManager } from './settings.js';

const PAGE = 200;
// Kanban shows the newest mails of a folder; lanes stay small, an archive does not.
const KANBAN_LIMIT = 1000;
export const WK_ICON = { inbox: 'inbox', snoozed: 'snooze', drafts: 'drafts', sentitems: 'sent', deleteditems: 'trash', archive: 'archive', junkemail: 'junk', outbox: 'outbox' };
const WK_RANK = { inbox: 0, snoozed: 1, drafts: 2, sentitems: 3, deleteditems: 4, archive: 5, junkemail: 6, outbox: 7 };
const TOTAL_COUNT_FOLDERS = new Set(['drafts', 'outbox', 'junkemail']);
const TO_FOLDERS = new Set(['sentitems', 'drafts', 'outbox']);
const SORT_LABELS = { due: 'Wiedervorlage', received: 'Datum', from: 'Von', subject: 'Betreff', importance: 'Wichtigkeit', flag: 'Kennzeichnung', attachments: 'Anlage', categories: 'Kategorie' };
const FIELD_LABELS = { all: '', from: 'Von', to: 'An', subject: 'Betreff', body: 'Text' };

const els = {};
const list = {
  items: [], total: 0, unread: 0, canLoadOlder: false, loading: false,
  fetching: false, // first load of the current folder still running (list is empty, not "no items")
  syncing: null,   // folderId whose server sync is running
  sortBy: load('sortBy', 'received'), sortDesc: load('sortDesc', true),
  filter: { unreadOnly: false, flaggedOnly: false, category: null },
  text: '', search: null, // search: {text, items, opts} when server search results are shown
  selection: new Set(), cursor: null, anchor: null,
};
// The Wiedervorlage folder keeps its own order (by default: soonest first,
// grouped "Morgen", "Nächste Tage", …); the group headers can be switched off.
const snoozeSort = { by: load('snoozeSortBy', 'due'), desc: load('snoozeSortDesc', false), groups: load('snoozeGroups', true) };
/** Sort order of the current list: { by, desc }. */
function sortOf() { return inSnoozedFolder() ? snoozeSort : { by: list.sortBy, desc: list.sortDesc }; }
function setSortOf(by, desc) {
  if (inSnoozedFolder()) { snoozeSort.by = by; snoozeSort.desc = desc; store('snoozeSortBy', by); store('snoozeSortDesc', desc); return; }
  list.sortBy = by; list.sortDesc = desc; store('sortBy', by); store('sortDesc', desc);
}
/** Wiedervorlage list grouped by due time ("Morgen", "Nächste Woche", …). */
function dueGroupsOn() { return inSnoozedFolder() && !kanbanActive() && snoozeSort.groups && snoozeSort.by === 'due'; }
function setDueGroups(on) {
  snoozeSort.groups = on;
  store('snoozeGroups', on);
  if (on && snoozeSort.by !== 'due') { snoozeSort.by = 'due'; snoozeSort.desc = false; store('snoozeSortBy', 'due'); store('snoozeSortDesc', false); }
  reloadList({ keepCount: false }).catch(reportError);
}
let readToken = 0;
let markReadTimer = null;
// Actions on their way to the backend (id → { read?, gone?, n }): a list answer
// read before the backend took them must not show the old state again.
const inFlight = new Map();
let currentDetail = null;
let onCountsChanged = () => {};
let onSelectionChanged = () => {};
let view = load('mailView', 'list'); // 'list' | 'kanban'
let board = null;

/** Kanban is shown for the folder unless server search results are displayed. */
export function kanbanActive() { return view === 'kanban' && !list.search && !isMixed(); }
export function getView() { return view; }
export function setView(v) {
  if (v !== 'list' && v !== 'kanban') return;
  view = v;
  store('mailView', v);
  applyReadingPaneLayout();
  reloadList({ keepCount: false }).catch(reportError);
  if (kanbanActive()) board.focus(); else els.list.focus();
}
/** Posteingang of the selected mailbox as Kanban board (toolbar button). */
export async function openInboxKanban() {
  const mb = mailboxById(state.current.mailboxId) ? state.current.mailboxId : (mailboxes()[0] || {}).id;
  const inbox = mb && wellKnown(mb, 'inbox');
  if (!inbox) { toast('Kein Posteingang vorhanden.', 'error'); return; }
  if (state.current.mailboxId === mb && state.current.folderId === inbox.id) { setView('kanban'); return; }
  view = 'kanban';
  store('mailView', 'kanban');
  await selectFolder(mb, inbox.id);
  applyReadingPaneLayout();
}
export function toggleView() { setView(view === 'kanban' ? 'list' : 'kanban'); }
function kanbanPane() { return isMobile ? 'right' : (state.config && state.config.kanbanReadingPane) || load('kanbanPane', 'bottom'); }
/** Reading pane layout; on the phone the message opens as a full-screen layer. */
function readingPaneMode() { return isMobile ? 'right' : (state.config && state.config.readingPane) || 'right'; }
function currentAccount() { return accountOfMailbox(state.current.mailboxId); }
/** Mailbox the given messages belong to (the Heute view mixes accounts). */
function mbOf(ids) {
  if (!isMixed() && !list.search) return state.current.mailboxId;
  const m = ids && ids.length ? findItem(ids[0]) : null;
  return (m && m.mailboxId) || state.current.mailboxId;
}
export function currentLanes() { return lanesOf(currentAccount()); }

// ============================================================ setup
export function initMail({ navHost, contentHost, onCounts, onSelection }) {
  onCountsChanged = onCounts || onCountsChanged;
  onSelectionChanged = onSelection || onSelectionChanged;
  els.nav = navHost;
  els.content = contentHost;
  els.mailview = h('div.mailview#mailview');
  els.listpane = h('div.listpane#listpane');
  els.head = h('div.list-head',
    h('div.lh-title', h('span.folder-name'), h('span.lh-count'), h('span.busy.lh-busy', { title: 'Wird aktualisiert…' }), h('span.spacer'), h('div.lh-sort')),
    h('div.lh-tools'));
  els.searchbar = h('div.search-bar.hidden');
  els.list = h('div.msglist#msglist', { tabindex: '0', role: 'listbox', 'aria-label': 'Nachrichten', 'aria-multiselectable': 'true' });
  els.listpane.append(els.head, els.searchbar, els.list);
  els.split = h('div.splitter');
  els.read = h('div.readpane#readpane');
  els.board = h('div#board.hidden', { dataset: { testid: 'kanban-board' } });
  els.mailview.append(els.board, els.listpane, els.split, els.read);
  contentHost.appendChild(els.mailview);
  board = createBoard(els.board, {
    items: () => list.items,
    lanes: () => currentLanes(),
    accountId: () => currentAccount(),
    snoozed: () => { const f = currentFolder(); return !!(f && f.wellKnown === 'snoozed'); },
    isSelected: (id) => list.selection.has(id),
    cursor: () => list.cursor,
    hideNoLane: () => !!load('kanbanHideNoLane', false),
    paneMode: () => kanbanPane(),
    title: () => { const f = currentFolder(); return f ? f.displayName : ''; },
    count: () => list.total,
    loading: () => !!listLoading(),
    onSelect: (id, e) => {
      if (e && (e.ctrlKey || e.metaKey)) { if (list.selection.has(id)) list.selection.delete(id); else list.selection.add(id); }
      else if (e && e.shiftKey && list.anchor) selectRange(list.anchor, id);
      else { list.selection = new Set([id]); list.anchor = id; }
      list.cursor = id;
      paintSelection();
      selectionChanged();
    },
    onOpen: (id) => openMessage(findItem(id)),
    onSetLane: (ids, lane) => setLaneFor(ids, lane).catch(reportError),
    onContext: (id, x, y) => messageContextMenu(x, y),
    onDelete: (permanent) => deleteSelected(permanent).catch(reportError),
    dragPayload: () => ({ mailboxId: state.current.mailboxId, folderId: state.current.folderId, ids: [...list.selection] }),
    onToggleView: (v) => setView(v),
    onToggleNoLane: () => { store('kanbanHideNoLane', !load('kanbanHideNoLane', false)); renderList(); },
    onTogglePane: () => setKanbanPane(kanbanPane() === 'bottom' ? 'right' : 'bottom').catch(reportError),
    onEditLanes: () => hooks.openLaneSettings && hooks.openLaneSettings(currentAccount()),
  });

  applyReadingPaneLayout();
  setupListEvents();
  renderListHead();
}

async function setKanbanPane(mode) {
  store('kanbanPane', mode);
  if (state.config) {
    try { state.config = await call('save_config', { config: { ...state.config, kanbanReadingPane: mode } }, { silent: true }); } catch (e) { console.warn(e); }
    if (state.config && !state.config.kanbanReadingPane) state.config.kanbanReadingPane = mode;
  }
  applyReadingPaneLayout();
  renderList();
}

export function applyReadingPaneLayout() {
  const kb = kanbanActive();
  els.board.classList.toggle('hidden', !kb);
  els.listpane.classList.toggle('hidden', kb);
  els.mailview.classList.toggle('kanban', kb);
  if (kb) {
    const pane = kanbanPane();
    els.mailview.classList.toggle('bottom', pane === 'bottom');
    els.mailview.classList.remove('off');
    els.split.className = 'splitter' + (pane === 'bottom' ? ' h' : '');
    els.read.classList.remove('hidden');
    if (pane === 'bottom') { els.board.style.width = ''; els.board.style.height = load('boardHeight', 380) + 'px'; }
    else { els.board.style.height = ''; els.board.style.width = load('boardWidth', 760) + 'px'; }
    makeSplitter(els.split, els.board, pane === 'bottom' ? 'y' : 'x', pane === 'bottom' ? 'boardHeight' : 'boardWidth');
    return;
  }
  els.board.style.width = ''; els.board.style.height = '';
  const mode = readingPaneMode();
  els.mailview.classList.toggle('bottom', mode === 'bottom');
  els.mailview.classList.toggle('off', mode === 'off');
  els.split.className = 'splitter' + (mode === 'bottom' ? ' h' : '');
  els.split.classList.toggle('hidden', mode === 'off');
  els.read.classList.toggle('hidden', mode === 'off');
  if (mode === 'bottom') { els.listpane.style.width = ''; els.listpane.style.height = load('listHeight', 320) + 'px'; }
  else if (mode === 'right') { els.listpane.style.height = ''; els.listpane.style.width = load('listWidth2', 400) + 'px'; }
  else { els.listpane.style.width = ''; els.listpane.style.height = ''; }
  makeSplitter(els.split, els.listpane, mode === 'bottom' ? 'y' : 'x', mode === 'bottom' ? 'listHeight' : 'listWidth2');
}

export function makeSplitter(split, target, axis, key) {
  split.onmousedown = (e) => {
    e.preventDefault();
    const start = axis === 'x' ? e.clientX : e.clientY;
    const startSize = axis === 'x' ? target.offsetWidth : target.offsetHeight;
    const frames = document.querySelectorAll('iframe');
    frames.forEach((f) => (f.style.pointerEvents = 'none'));
    document.body.classList.add('resizing');
    const move = (ev) => {
      const d = (axis === 'x' ? ev.clientX : ev.clientY) - start;
      const size = Math.max(axis === 'x' ? 280 : 120, startSize + d);
      target.style[axis === 'x' ? 'width' : 'height'] = size + 'px';
    };
    const up = () => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      frames.forEach((f) => (f.style.pointerEvents = ''));
      document.body.classList.remove('resizing');
      store(key, axis === 'x' ? target.offsetWidth : target.offsetHeight);
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  };
}

export function showMailView(show) {
  els.mailview.classList.toggle('hidden', !show);
}

// ============================================================ folder tree
function expanded() { return new Set(load('expanded', [])); }
function setExpanded(key, on) {
  const s = expanded();
  if (on) s.add(key); else s.delete(key);
  store('expanded', [...s]);
}
function isExpanded(key) {
  if (key.startsWith('root|')) return !load('collapsedRoots', []).includes(key);
  return expanded().has(key);
}
function toggleExpand(key) {
  if (key.startsWith('root|')) {
    const c = new Set(load('collapsedRoots', []));
    if (c.has(key)) c.delete(key); else c.add(key);
    store('collapsedRoots', [...c]);
  } else {
    setExpanded(key, !isExpanded(key));
  }
  renderFolderTree();
}

function primaryMailbox() { return mailboxes().find((m) => m.kind === 'primary') || mailboxes()[0] || null; }

function favorites() {
  const fav = load('favorites2', null);
  if (fav) return fav;
  const mb = primaryMailbox();
  if (!mb) return [];
  return ['inbox', 'snoozed'].map((w) => {
    const f = wellKnown(mb.id, w);
    return f ? { mailboxId: mb.id, folderId: f.id } : null;
  }).filter(Boolean);
}
function setFavorites(f) { store('favorites2', f); renderFolderTree(); }

function folderCountHtml(f) {
  if (TOTAL_COUNT_FOLDERS.has(f.wellKnown)) return f.totalCount > 0 ? `<span class="count total">${f.totalCount}</span>` : '';
  if (f.wellKnown === 'snoozed') return f.totalCount > 0 ? `<span class="count total">${f.totalCount}</span>` : '';
  return f.unreadCount > 0 ? `<span class="count">${f.unreadCount}</span>` : '';
}

function sortFolders(fs) {
  return [...fs].sort((a, b) => ((WK_RANK[a.wellKnown] ?? 100) - (WK_RANK[b.wellKnown] ?? 100))
    || a.displayName.localeCompare(b.displayName, 'de', { sensitivity: 'base' }));
}

function folderNode(f, depth, opts = {}) {
  const hasChildren = !opts.flat && foldersOf(f.mailboxId).some((c) => c.parentId === f.id);
  const key = `${f.mailboxId}|${f.id}`;
  const open = hasChildren && isExpanded(key);
  const sel = state.mode === 'mail' && state.current.mailboxId === f.mailboxId && state.current.folderId === f.id && !(opts.flat && !opts.favorite);
  const unread = f.unreadCount > 0 && !TOTAL_COUNT_FOLDERS.has(f.wellKnown) && f.wellKnown !== 'snoozed';
  const node = h('div.tree-node' + (sel ? '.selected' : '') + (unread ? '.has-unread' : ''), {
    style: { paddingLeft: 8 + depth * 16 + 'px' }, dataset: { mailboxId: f.mailboxId, folderId: f.id, wk: f.wellKnown || '' }, title: f.displayName,
    role: 'treeitem', 'aria-selected': sel ? 'true' : 'false',
  });
  const tw = h('span.twisty' + (open ? '.open' : ''), { html: hasChildren ? icon(open ? 'chevronDown' : 'chevronRight', 14) : '' });
  if (hasChildren) tw.addEventListener('click', (e) => { e.stopPropagation(); toggleExpand(key); });
  node.append(tw, h('span.fic', { html: icon(WK_ICON[f.wellKnown] || 'folder', 18) }), h('span.fname', f.displayName), h('span.fcount', { html: folderCountHtml(f) }));
  node.addEventListener('click', () => selectFolder(f.mailboxId, f.id));
  node.addEventListener('contextmenu', (e) => { e.preventDefault(); folderContextMenu(f, e.clientX, e.clientY); });
  // drop target
  node.addEventListener('dragover', (e) => {
    if (!e.dataTransfer.types.includes('application/x-oc-messages')) return;
    e.preventDefault();
    const copy = isCopyDrag(e);
    e.dataTransfer.dropEffect = copy ? 'copy' : 'move';
    node.classList.add('drop-target');
    node.classList.toggle('drop-copy', copy);
  });
  node.addEventListener('dragleave', () => node.classList.remove('drop-target', 'drop-copy'));
  node.addEventListener('drop', (e) => {
    node.classList.remove('drop-target', 'drop-copy');
    const raw = e.dataTransfer.getData('application/x-oc-messages');
    if (!raw) return;
    e.preventDefault();
    const data = JSON.parse(raw);
    if (data.folderId === f.id && data.mailboxId === f.mailboxId) return;
    // Moving is the default; only a held Ctrl key (Option on macOS) copies.
    moveOrCopy(data.ids, f.id, isCopyDrag(e) ? 'copy' : 'move', f.mailboxId).catch(reportError);
  });
  const frag = [node];
  if (open) {
    for (const c of sortFolders(foldersOf(f.mailboxId).filter((c) => c.parentId === f.id))) frag.push(...folderNode(c, depth + 1));
  }
  return frag;
}

function sectionHeader(key, label, leading, extra = {}) {
  const open = isExpanded(key);
  const el = h('div.tree-root', { ...extra, role: 'button', 'aria-expanded': open ? 'true' : 'false' },
    h('span.twisty', { html: icon(open ? 'chevronDown' : 'chevronRight', 14) }),
    leading || null,
    h('span.tr-label', label));
  el.addEventListener('click', () => toggleExpand(key));
  return el;
}

export function renderFolderTree() {
  if (!els.nav) return;
  const scroll = els.nav.scrollTop;
  els.nav.innerHTML = '';
  // favorites
  const favKey = 'root|favorites';
  const favs = favorites().map((f) => folderById(f.mailboxId, f.folderId)).filter(Boolean);
  const favSec = h('div.tree-section.favorites', { role: 'tree', dataset: { section: 'favorites' } });
  favSec.appendChild(sectionHeader(favKey, 'Favoriten', null));
  if (isExpanded(favKey) && mailboxes().length) {
    const sel = state.mode === 'mail' && isToday();
    const node = h('div.tree-node.today-node' + (sel ? '.selected' : ''), { style: { paddingLeft: '8px' }, dataset: { testid: 'today-node', folderId: TODAY }, role: 'treeitem', 'aria-selected': sel ? 'true' : 'false', title: 'Heute fällige Aufgaben und erste Kanban-Lane' },
      h('span.twisty'), h('span.fic', { html: icon('sun', 18) }), h('span.fname', 'Heute'),
      h('span.fcount', { html: today.count ? `<span class="count" data-testid="today-count">${today.count}</span>` : '' }));
    node.addEventListener('click', () => selectFolder(state.current.mailboxId || mailboxes()[0].id, TODAY));
    favSec.appendChild(node);
    const dsel = state.mode === 'mail' && isDelegated();
    const dnode = h('div.tree-node.today-node' + (dsel ? '.selected' : ''), { style: { paddingLeft: '8px' }, dataset: { testid: 'delegated-node', folderId: DELEGATED }, role: 'treeitem', 'aria-selected': dsel ? 'true' : 'false', title: 'An andere Personen delegierte Aufgaben' },
      h('span.twisty'), h('span.fic', { html: icon('people', 18) }), h('span.fname', 'Delegiert'), h('span.fcount'));
    dnode.addEventListener('click', () => selectFolder(state.current.mailboxId || mailboxes()[0].id, DELEGATED));
    favSec.appendChild(dnode);
    if (mailboxes().length > 1) favSec.appendChild(allInboxNode());
  }
  if (isExpanded(favKey)) {
    for (const f of favs) {
      const [n] = folderNode(f, 0, { flat: true, favorite: true });
      n.dataset.favorite = '1';
      favSec.appendChild(n);
    }
    if (!favs.length) favSec.appendChild(h('div.tree-hint', 'Ordner per Rechtsklick hinzufügen'));
  }
  els.nav.appendChild(favSec);

  for (const mb of mailboxes()) {
    const key = 'root|' + mb.id;
    const sec = h('div.tree-section', { role: 'tree', dataset: { mailboxRoot: mb.id } });
    const acc = state.accounts.find((x) => x.id === mb.accountId);
    const av = accountAvatar(acc, 'xs', mb);
    const label = acc && acc.label && mb.kind === 'primary' ? acc.label : mb.address || mb.displayName;
    const root = sectionHeader(key, label, av, { title: mb.address });
    root.classList.add('account');
    if (mailboxes().length > 1) root.prepend(h('span.mb-bar', { style: { background: mailboxColor(mb.id) }, dataset: { testid: 'mb-bar' } }));
    if (acc) root.appendChild(h('span.kind-badge.sm.' + kindClass(acc), { title: isGoogle(acc) ? 'Google-Konto (IMAP/SMTP)' : isImap(acc) ? 'IMAP/SMTP-Konto' : 'Microsoft-365-Konto' }, kindLabel(acc)));
    root.addEventListener('contextmenu', (e) => { e.preventDefault(); mailboxContextMenu(mb, e.clientX, e.clientY); });
    sec.appendChild(root);
    if (isExpanded(key)) {
      const fs = foldersOf(mb.id);
      const ids = new Set(fs.map((f) => f.id));
      for (const f of sortFolders(fs.filter((f) => !f.parentId || !ids.has(f.parentId)))) sec.append(...folderNode(f, 0));
      if (!fs.length) sec.appendChild(h('div.tree-hint', 'Wird geladen…'));
    }
    els.nav.appendChild(sec);
  }
  els.nav.scrollTop = scroll;
}

/** "Geteilter Posteingang": all inboxes; also a drop target is not offered (which inbox?). */
function allInboxNode() {
  const sel = state.mode === 'mail' && isAllInbox();
  const unread = mailboxes().reduce((n, mb) => n + ((wellKnown(mb.id, 'inbox') || {}).unreadCount || 0), 0);
  const node = h('div.tree-node.today-node' + (sel ? '.selected' : '') + (unread ? '.has-unread' : ''), {
    style: { paddingLeft: '8px' }, dataset: { testid: 'allinbox-node', folderId: ALLINBOX }, role: 'treeitem', 'aria-selected': sel ? 'true' : 'false',
    title: 'Posteingänge aller Postfächer in einer Liste – der Farbbalken links zeigt das Postfach',
  }, h('span.twisty'), h('span.fic', { html: icon('inbox', 18) }), h('span.fname', 'Geteilter Posteingang'),
  h('span.fcount', { html: unread ? `<span class="count" data-testid="allinbox-count">${unread}</span>` : '' }));
  node.addEventListener('click', () => selectFolder(state.current.mailboxId || mailboxes()[0].id, ALLINBOX));
  return node;
}

function mailboxContextMenu(mb, x, y) {
  showMenu([
    { label: 'Ordner synchronisieren', icon: 'sync', onClick: async () => { await call('sync_folders', { mailboxId: mb.id }); await refreshFolders(mb.id); } },
    { label: 'Neuer Ordner…', icon: 'folder', onClick: () => newFolder(mb.id, null) },
  ], x, y);
}

function folderContextMenu(f, x, y) {
  const favs = favorites();
  const isFav = favs.some((v) => v.mailboxId === f.mailboxId && v.folderId === f.id);
  const canEmpty = f.wellKnown === 'deleteditems' || f.wellKnown === 'junkemail';
  showMenu([
    { label: 'Neuer Ordner…', icon: 'folder', onClick: () => newFolder(f.mailboxId, f.id) },
    { label: 'Ordner umbenennen…', disabled: !!f.wellKnown, onClick: async () => {
      const name = await promptDialog('Neuer Name:', { title: 'Ordner umbenennen', value: f.displayName });
      if (name && name !== f.displayName) { await call('rename_folder', { mailboxId: f.mailboxId, folderId: f.id, name }); await refreshFolders(f.mailboxId); }
    } },
    { label: 'Ordner löschen', icon: 'delete', disabled: !!f.wellKnown, onClick: async () => {
      if (await confirmDialog(`Möchten Sie den Ordner „${f.displayName}" und seinen gesamten Inhalt in den Ordner „Gelöschte Elemente" verschieben?`, { danger: true, ok: 'Ja', cancel: 'Nein' })) {
        await call('delete_folder', { mailboxId: f.mailboxId, folderId: f.id });
        if (state.current.folderId === f.id) { const inbox = wellKnown(f.mailboxId, 'inbox'); if (inbox) await selectFolder(f.mailboxId, inbox.id); }
        await refreshFolders(f.mailboxId);
      }
    } },
    { separator: true },
    { label: 'Alle als gelesen markieren', icon: 'mailOpen', disabled: !f.unreadCount, onClick: async () => {
      await call('mark_folder_read', { mailboxId: f.mailboxId, folderId: f.id });
      await refreshFolders(f.mailboxId);
      if (state.current.folderId === f.id) await reloadList();
    } },
    canEmpty ? { label: 'Ordner leeren', icon: 'trash', onClick: async () => {
      if (await confirmDialog(`Alle Elemente im Ordner „${f.displayName}" werden endgültig gelöscht. Fortfahren?`, { danger: true, ok: 'Ja', cancel: 'Nein', title: 'Ordner leeren' })) {
        await call('empty_folder', { mailboxId: f.mailboxId, folderId: f.id });
        await refreshFolders(f.mailboxId);
        if (state.current.folderId === f.id) await reloadList();
      }
    } } : null,
    { label: 'Ordner synchronisieren', icon: 'sync', onClick: async () => {
      await call('sync_folder', { mailboxId: f.mailboxId, folderId: f.id });
      await refreshFolders(f.mailboxId);
      if (state.current.folderId === f.id) await reloadList();
    } },
    { separator: true },
    isFav
      ? { label: 'Aus Favoriten entfernen', icon: 'star', onClick: () => setFavorites(favs.filter((v) => !(v.mailboxId === f.mailboxId && v.folderId === f.id))) }
      : { label: 'Zu Favoriten hinzufügen', icon: 'star', onClick: () => setFavorites([...favs, { mailboxId: f.mailboxId, folderId: f.id }]) },
  ].filter(Boolean), x, y);
}

async function newFolder(mailboxId, parentId) {
  const name = await promptDialog('Name des neuen Ordners:', { title: 'Neuen Ordner erstellen' });
  if (!name) return;
  await call('create_folder', { mailboxId, parentId, name });
  if (parentId) setExpanded(`${mailboxId}|${parentId}`, true);
  await refreshFolders(mailboxId);
}

export async function refreshFolders(mailboxId) {
  await loadFolders(mailboxId);
  renderFolderTree();
  renderListHead();
  onCountsChanged();
}

export async function selectFolder(mailboxId, folderId) {
  const changed = state.current.mailboxId !== mailboxId || state.current.folderId !== folderId;
  state.current = { mailboxId, folderId };
  store('lastFolder', state.current);
  if (changed) {
    list.selection.clear(); list.cursor = null; list.anchor = null; list.search = null; list.items = [];
    list.total = 0; list.unread = 0; list.canLoadOlder = false; list.fetching = true;
    list.filter = { unreadOnly: false, flaggedOnly: false, category: null };
    list.text = '';
    const sb = $('#search-input'); if (sb) sb.value = '';
    els.list.scrollTop = 0;
    showReading(null);
  }
  renderFolderTree();
  renderListHead();
  onSelectionChanged();
  if (folderId === TODAY || folderId === DELEGATED || folderId === ALLINBOX) {
    if (!mailboxById(mailboxId)) state.current.mailboxId = mailboxes()[0] && mailboxes()[0].id;
    if (changed) allInbox.limit = PAGE;
    applyReadingPaneLayout();
    if (changed) renderList();
    try { await reloadList(); } finally { if (isMixed()) { list.fetching = false; paintLoadingState(); } }
    if (folderId === ALLINBOX) {
      // Fresh data of every inbox in the background.
      Promise.all(mailboxes().map((mb) => {
        const inbox = wellKnown(mb.id, 'inbox');
        return inbox ? call('sync_folder', { mailboxId: mb.id, folderId: inbox.id }, { silent: true }).catch(() => {}) : null;
      })).then(() => (isAllInbox() ? reloadList({ ifChanged: true }) : null)).catch(() => {});
    }
    return;
  }
  applyReadingPaneLayout();
  if (changed) renderList(); // shows the loading state right away instead of the old folder
  call('set_active_folder', { mailboxId, folderId }, { silent: true }).catch(() => {});
  list.syncing = folderId;
  try { await reloadList(); } finally { if (state.current.folderId === folderId) list.fetching = false; }
  // An empty local cache (folder never opened) is not "no items" until the sync is done.
  if (state.current.folderId === folderId) paintLoadingState();
  const endSync = () => {
    if (list.syncing !== folderId) return;
    list.syncing = null;
    if (state.current.folderId === folderId) paintLoadingState();
  };
  // A sync that never answers must not keep the spinner forever: after SYNC_TIMEOUT the
  // list shows what it has (or "empty"); a late sync result still refreshes it.
  const giveUp = setTimeout(endSync, SYNC_TIMEOUT);
  // pull fresh data in the background
  call('sync_folder', { mailboxId, folderId }, { silent: true })
    .then(() => (state.current.folderId === folderId ? reloadList({ ifChanged: true }) : null))
    .catch(() => {})
    .finally(() => { clearTimeout(giveUp); endSync(); });
}

/** True while the list of the current folder is still being filled (first load or sync). */
function listLoading() {
  if (list.search) return false;
  return list.fetching || (list.syncing && list.syncing === state.current.folderId);
}

export function currentFolder() { return folderById(state.current.mailboxId, state.current.folderId); }
export function inSnoozedFolder() { const f = currentFolder(); return !!(f && f.wellKnown === 'snoozed') && !list.search; }

// ============================================================ list header
function renderListHead() {
  if (!els.head) return;
  const f = currentFolder();
  const title = els.head.querySelector('.folder-name');
  const count = els.head.querySelector('.lh-count');
  title.textContent = list.search ? 'Suchergebnisse' : isToday() ? 'Heute' : isDelegated() ? 'Delegiert' : isAllInbox() ? 'Geteilter Posteingang' : (f ? f.displayName : '');
  // The local cache of a large folder (e.g. Archiv) holds only the newest part:
  // without a filter the folder's server total is the honest number.
  const fl = list.filter;
  const unfiltered = !list.search && !isVirtual() && !fl.unreadOnly && !fl.flaggedOnly && !fl.category && !list.text;
  const serverTotal = unfiltered && f && f.totalCount > list.total ? f.totalCount : 0;
  const n = list.search ? list.search.items.length : serverTotal || list.total;
  count.textContent = n ? n.toLocaleString('de-DE') : '';
  count.title = list.search ? '' : serverTotal
    ? `${serverTotal.toLocaleString('de-DE')} Elemente, davon ${list.total.toLocaleString('de-DE')} lokal geladen – ältere werden beim Scrollen nachgeladen`
    : `${list.total} Elemente, ${list.unread} ungelesen`;
  const busy = els.head.querySelector('.lh-busy');
  if (busy) busy.classList.toggle('on', !!listLoading());
  const mb = mailboxById(state.current.mailboxId);
  document.title = isToday() ? 'Heute' : isDelegated() ? 'Delegiert' : isAllInbox() ? 'Geteilter Posteingang' : `${f ? f.displayName : 'Mail'}${mb ? ' – ' + mb.address : ''}`;

  const tools = els.head.querySelector('.lh-tools');
  tools.innerHTML = '';
  const chip = (label, on, fn, testid) => h('button.chip' + (on ? '.on' : ''), { type: 'button', onclick: fn, dataset: { testid } }, label);
  if (isToday() && !list.search) {
    const d = new Date();
    tools.appendChild(h('span.today-sub', `${['Sonntag', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag'][d.getDay()]}, ${d.getDate()}.${d.getMonth() + 1}. · ${today.due.length} fällig`));
  } else if (isDelegated() && !list.search) {
    // Filter by assignee.
    const people = new Map();
    for (const m of delegations.items) { const a = delegateOf(m); if (!people.has(a)) people.set(a, { name: delegateName(m), n: 0 }); people.get(a).n++; }
    const cur = delegations.person && people.get(delegations.person);
    const pBtn = h('button.chip' + (cur ? '.on' : ''), { type: 'button', dataset: { testid: 'filter-person' }, title: 'Nach Person filtern', html: `${icon('user', 14)} ${esc(cur ? cur.name : 'Alle Personen')} ${icon('chevronDown', 12)}` });
    pBtn.addEventListener('click', () => showMenuAt(pBtn, [
      { label: 'Alle Personen', checked: !delegations.person, onClick: () => setPerson(null) },
      { separator: true },
      ...[...people].sort((a, b) => a[1].name.localeCompare(b[1].name, 'de')).map(([addr, p]) => ({ label: `${p.name} (${p.n})`, checked: delegations.person === addr, onClick: () => setPerson(addr) })),
    ]));
    tools.appendChild(pBtn);
  } else if (!list.search) {
    tools.append(
      chip('Alle', !fl.unreadOnly && !fl.flaggedOnly && !fl.category, () => setFilter({ unreadOnly: false, flaggedOnly: false, category: null }), 'filter-all'),
      chip('Ungelesen', fl.unreadOnly, () => setFilter({ ...fl, unreadOnly: !fl.unreadOnly }), 'filter-unread'),
      chip('Gekennzeichnet', fl.flaggedOnly, () => setFilter({ ...fl, flaggedOnly: !fl.flaggedOnly }), 'filter-flagged'),
    );
    const catBtn = h('button.chip' + (fl.category ? '.on' : ''), { type: 'button', dataset: { testid: 'filter-category' }, title: 'Nach Kategorie filtern' });
    catBtn.innerHTML = fl.category
      ? `${swatchHtml(presetHex((getCategories(accountOfMailbox(state.current.mailboxId)).find((c) => c.displayName === fl.category) || {}).color), 9)} ${esc(fl.category)} ${icon('chevronDown', 12)}`
      : `${icon('tag', 14)} ${icon('chevronDown', 12)}`;
    catBtn.addEventListener('click', () => {
      const accountId = accountOfMailbox(state.current.mailboxId);
      showMenuAt(catBtn, [
        { label: 'Alle Kategorien', checked: !fl.category, onClick: () => setFilter({ ...fl, category: null }) },
        { separator: true },
        ...getCategories(accountId).map((c) => ({ label: c.displayName, iconHtml: swatchHtml(presetHex(c.color), 10), checked: fl.category === c.displayName, onClick: () => setFilter({ ...fl, category: c.displayName }) })),
      ]);
    });
    // Categories belong to one account: no category filter across mailboxes.
    if (!isAllInbox()) tools.appendChild(catBtn);
  }
  const sortHost = els.head.querySelector('.lh-sort');
  sortHost.innerHTML = '';
  if (!list.search && !isMixed()) sortHost.appendChild(viewToggle('list', (v) => setView(v), { compact: true }));
  const so = sortOf();
  const snoozedList = inSnoozedFolder();
  const sortBtn = h('button.chip.sort', { type: 'button', title: 'Sortieren', dataset: { testid: 'sort-menu' }, html: `${icon('sort', 14)}<span>${esc(SORT_LABELS[so.by] || 'Datum')}</span>` });
  sortBtn.addEventListener('click', () => showMenuAt(sortBtn, [
    { header: 'Sortieren nach' },
    ...[...(snoozedList ? ['due'] : []), 'received', 'from', 'subject', 'importance', 'flag', 'attachments'].map((k) => ({ label: SORT_LABELS[k], checked: so.by === k, onClick: () => sortBy(k, true), testid: `sort-${k}` })),
    { separator: true },
    { label: 'Absteigend', checked: so.desc, onClick: () => setSortDir(true) },
    { label: 'Aufsteigend', checked: !so.desc, onClick: () => setSortDir(false) },
    ...(snoozedList ? [{ separator: true }, { label: 'Nach Zeitraum gruppieren', checked: dueGroupsOn(), onClick: () => setDueGroups(!dueGroupsOn()), testid: 'sort-due-groups' }] : []),
  ]));
  const dirBtn = h('button.icon-btn.sm', { type: 'button', title: so.desc ? 'Absteigend' : 'Aufsteigend', html: icon(so.desc ? 'down' : 'up', 15), onclick: () => setSortDir(!so.desc) });
  if (!isVirtual()) sortHost.append(sortBtn, dirBtn);

  // search bar
  if (list.search) {
    const o = list.search.opts || {};
    const scope = o.scope === 'all' ? 'alle Ordner' : (f ? f.displayName : 'aktueller Ordner');
    els.searchbar.innerHTML = '';
    els.searchbar.classList.remove('local');
    els.searchbar.append(
      h('span', { html: icon('search', 15) }),
      h('span.sb-text', `Suchergebnisse für „${list.search.text}“`),
      h('span.sb-meta', [scope, FIELD_LABELS[o.field] ? 'nur ' + FIELD_LABELS[o.field] : '', o.hasAttachments ? 'mit Anhang' : ''].filter(Boolean).join(' · ')),
      h('button.icon-btn.sm', { type: 'button', title: 'Suche beenden (Esc)', dataset: { testid: 'search-close' }, html: icon('close', 14), onclick: () => clearSearch() }),
    );
    els.searchbar.classList.remove('hidden');
  } else if (list.text) {
    els.searchbar.innerHTML = '';
    els.searchbar.classList.add('local');
    els.searchbar.append(h('span', { html: icon('filter', 15) }), h('span.sb-text', `Gefiltert: „${list.text}“`),
      h('button.icon-btn.sm', { type: 'button', title: 'Filter entfernen', html: icon('close', 14), onclick: () => clearSearch() }));
    els.searchbar.classList.remove('hidden');
  } else {
    els.searchbar.classList.add('hidden');
  }
}

function setFilter(f) {
  list.filter = f;
  reloadList({ keepCount: false }).catch(reportError);
}

// ============================================================ list
function whileInFlight(ids, change, promise) {
  for (const id of ids) {
    const e = inFlight.get(id) || { n: 0 };
    Object.assign(e, change);
    e.n++;
    inFlight.set(id, e);
  }
  return promise.finally(() => {
    for (const id of ids) {
      const e = inFlight.get(id);
      if (e && --e.n <= 0) inFlight.delete(id);
    }
  }).catch((e) => {
    // The backend has undone it; show the mails as they are again.
    reloadList({ ifChanged: true }).catch(() => {});
    throw e;
  });
}

function withInFlight(items) {
  if (!inFlight.size) return items;
  return items.filter((m) => !(inFlight.get(m.id) || {}).gone).map((m) => {
    const e = inFlight.get(m.id);
    if (e && 'read' in e) m.isRead = e.read;
    return m;
  });
}

// List requests run one after another: a reload started while a page is being
// appended would otherwise come back with the old length and drop that page.
let listChain = Promise.resolve();
function serial(fn) {
  const run = listChain.then(fn, fn);
  listChain = run.catch(() => {});
  return run;
}

/** keepCount: keep the loaded length. ifChanged: skip the re-render when nothing changed (event-driven reloads). */
export function reloadList(opts = {}) { return serial(() => reloadListNow(opts)); }

async function reloadListNow({ keepCount = true, ifChanged = false } = {}) {
  const { mailboxId, folderId } = state.current;
  if (!mailboxId || !folderId) { renderList(); return; }
  if (list.search) { renderList(); return; }
  if (folderId === TODAY) { await loadToday(); return; }
  if (folderId === DELEGATED) { await loadDelegations(); return; }
  if (folderId === ALLINBOX) { await loadAllInbox({ ifChanged }); return; }
  const kb = kanbanActive();
  // Event-driven reloads keep exactly what is shown; growing the list is loadMore's job.
  const limit = kb ? KANBAN_LIMIT : !keepCount ? PAGE : ifChanged && list.items.length ? list.items.length : Math.max(PAGE, list.items.length);
  const accountId = accountOfMailbox(mailboxId);
  if (kb && !state.lanes.has(accountId)) await loadLanes(accountId);
  const so = sortOf();
  const res = await call('list_messages', {
    mailboxId, folderId, sortBy: kb ? 'received' : so.by, sortDesc: kb ? true : so.desc,
    unreadOnly: kb ? false : list.filter.unreadOnly, flaggedOnly: kb ? false : list.filter.flaggedOnly, category: kb ? null : list.filter.category,
    text: list.text || null, offset: 0, limit,
  }, { silent: true });
  if (state.current.folderId !== folderId) return;
  const fetched = res.items || [];
  const items = withInFlight(fetched);
  // The Wiedervorlage view also lists mails with a due date outside the
  // Wiedervorlage folder (e.g. follow-up flags set in Outlook), as the calendar does.
  let extra = [];
  const folder = currentFolder();
  if (folder && folder.wellKnown === 'snoozed' && !kb && !list.text && !list.filter.unreadOnly && !list.filter.flaggedOnly && !list.filter.category && items.length >= (res.total || 0)) {
    const due = await call('list_due', { end: new Date(Date.now() + 5 * 365 * 864e5).toISOString() }, { silent: true }).catch((e) => { console.warn(e); return []; });
    if (state.current.folderId !== folderId) return;
    const have = new Set(items.map((m) => m.id));
    extra = (due || []).filter((m) => m.mailboxId === mailboxId && m.folderId !== folderId && !have.has(m.id));
    if (extra.length && dueGroupsOn()) {
      // Grouped by time: due mails of other folders sort in where they belong.
      items.push(...extra);
      const dir = so.desc ? -1 : 1;
      const key = (m) => m.dueAt || '9999';
      items.sort((a, b) => (key(a) < key(b) ? -dir : key(a) > key(b) ? dir : 0));
    } else if (extra.length) {
      for (const m of items) m._section = 'Auf Wiedervorlage';
      for (const m of extra) { m._section = 'Fällig in anderen Ordnern'; items.push(m); }
    }
  }
  // Large folders (e.g. an archive with thousands of loaded rows) get many
  // "mail-changed" events; nothing changed → keep the DOM as it is.
  const same = ifChanged && list.items.length === items.length && JSON.stringify(list.items) === JSON.stringify(items);
  list.items = items;
  list.total = (res.total || 0) - (fetched.length - items.length) + extra.length;
  list.unread = (res.unread || 0) + extra.filter((m) => !m.isRead).length;
  list.canLoadOlder = !!res.canLoadOlder;
  const ids = new Set(list.items.map((m) => m.id));
  for (const id of [...list.selection]) if (!ids.has(id)) list.selection.delete(id);
  if (list.cursor && !ids.has(list.cursor)) list.cursor = null;
  if (same) { paintListFooter(); renderListHead(); onCountsChanged(); return; }
  renderList();
  onCountsChanged();
}

/** Next page of the local cache, appended to the list (no full re-render). */
function fetchNextPage(mailboxId, folderId) { return serial(() => fetchNextPageNow(mailboxId, folderId)); }

async function fetchNextPageNow(mailboxId, folderId) {
  const so = sortOf();
  const res = await call('list_messages', {
    mailboxId, folderId, sortBy: so.by, sortDesc: so.desc,
    unreadOnly: list.filter.unreadOnly, flaggedOnly: list.filter.flaggedOnly, category: list.filter.category,
    text: list.text || null, offset: list.items.length, limit: PAGE,
  }, { silent: true });
  if (state.current.folderId !== folderId || list.search) return false;
  const have = new Set(list.items.map((m) => m.id));
  const added = (res.items || []).filter((m) => !have.has(m.id));
  const from = list.items.length;
  list.items.push(...added);
  list.total = res.total; list.unread = res.unread ?? list.unread; list.canLoadOlder = !!res.canLoadOlder;
  return { from, added: added.length };
}

/** Lazy loading at the end of the list: next cached page, else older mails from the server. */
async function loadMore() {
  if (isAllInbox() && !list.loading && !list.search && allInbox.more) {
    list.loading = true;
    paintListFooter();
    allInbox.limit += PAGE;
    try { await reloadList(); } finally { list.loading = false; paintListFooter(); }
    return;
  }
  if (list.loading || list.search || kanbanActive() || isMixed()) return;
  const { mailboxId, folderId } = state.current;
  if (list.items.length < list.total) {
    list.loading = true;
    paintListFooter();
    try {
      const r = await fetchNextPage(mailboxId, folderId);
      if (r) appendRows(r.from);
    } finally { list.loading = false; paintListFooter(); }
  } else if (list.canLoadOlder) {
    list.loading = true;
    paintListFooter();
    let n = 0;
    try {
      n = await call('load_older', { mailboxId, folderId }, { silent: true });
      if (!n) list.canLoadOlder = false;
    } finally { list.loading = false; }
    if (state.current.folderId !== folderId) return;
    // Older mails sort to the end only in the default order; otherwise reload.
    if (n && sortOf().by === 'received' && sortOf().desc) {
      list.loading = true;
      try {
        const r = await fetchNextPage(mailboxId, folderId);
        if (r) appendRows(r.from);
      } finally { list.loading = false; }
    } else await reloadList();
    paintListFooter();
  }
}

function visibleItems() { return list.search ? list.search.items : list.items; }

function rowContext() {
  const f = currentFolder();
  const snoozedView = f && f.wellKnown === 'snoozed' && !list.search;
  return {
    toMode: (f && TO_FOLDERS.has(f.wellKnown) && !list.search) || (isDelegated() && !list.search),
    snoozedView,
    dueGroups: !!snoozedView && dueGroupsOn(),
    now: new Date(),
    accountId: accountOfMailbox(state.current.mailboxId),
    separators: !!(state.config ? state.config.showDateSeparators ?? true : true) && list.sortBy === 'received' && !list.search && !snoozedView && !isVirtual(),
  };
}

/** Section header of a row in Heute/Delegiert/Wiedervorlage, or null. */
function sectionOf(m, ctx) {
  if (list.search) return null;
  if (ctx.dueGroups) return dueGroup(m.dueAt, ctx.now).label;
  return (isVirtual() || ctx.snoozedView) && m._section ? m._section : null;
}

function groupOf(m, ctx) {
  const sec = sectionOf(m, ctx);
  if (sec) return sec;
  return ctx.separators ? dateGroup(m.receivedAt).key : null;
}

/** Rows for items[from…]; separators continue from the item before `from`. */
function buildRows(items, from, ctx) {
  const frag = document.createDocumentFragment();
  let lastGroup = from > 0 ? groupOf(items[from - 1], ctx) : null;
  for (let i = from; i < items.length; i++) {
    const m = items[i];
    const sec = sectionOf(m, ctx);
    if (sec && sec !== lastGroup) {
      lastGroup = sec;
      frag.appendChild(h('div.m-sep.today-sec', { dataset: { section: sec } }, sec));
    }
    if (ctx.separators) {
      const g = dateGroup(m.receivedAt);
      if (g.key !== lastGroup) {
        lastGroup = g.key;
        frag.appendChild(h('div.m-sep', { dataset: { group: g.key } }, g.label));
      }
    }
    frag.appendChild(msgRow(m, isMixed() || list.search ? accountOfMailbox(m.mailboxId || state.current.mailboxId) : ctx.accountId, ctx.toMode, ctx.snoozedView || (isVirtual() && m._due)));
  }
  return frag;
}

function renderList() {
  if (kanbanActive()) { board.render(); renderListHead(); return; }
  const scroll = els.list.scrollTop;
  const compact = state.config && state.config.listMode === 'compact';
  const items = visibleItems();
  const frag = buildRows(items, 0, rowContext());
  els.list.innerHTML = '';
  els.list.classList.toggle('compact', !!compact);
  els.list.appendChild(frag);
  paintListFooter();
  els.list.scrollTop = scroll;
  renderListHead();
}

/** Appends the rows of list.items[from…] after a lazy-loaded page. */
function appendRows(from) {
  if (kanbanActive() || list.search) { renderList(); return; }
  if (!els.list.querySelector('.msg') || from === 0) { renderList(); return; }
  for (const el of els.list.querySelectorAll(':scope > .load-more, :scope > .empty, :scope > .loading-state')) el.remove();
  els.list.appendChild(buildRows(list.items, from, rowContext()));
  paintListFooter();
  renderListHead();
  onCountsChanged();
}

/** Loading state changed (not the data): footer + header spinner, no row rebuild. */
function paintLoadingState() {
  if (kanbanActive()) { board.render(); return; }
  paintListFooter();
  renderListHead();
}

/** Empty/loading state or the "more" footer at the end of the list. */
function paintListFooter() {
  if (kanbanActive()) return;
  for (const el of els.list.querySelectorAll(':scope > .load-more, :scope > .empty, :scope > .loading-state')) el.remove();
  const items = visibleItems();
  if (!items.length && listLoading()) {
    els.list.appendChild(h('div.loading-state', { dataset: { testid: 'list-loading' } }, h('span.busy'), h('div', 'Nachrichten werden geladen…')));
  } else if (!items.length) {
    const q = list.search ? list.search.text : list.text;
    let action = null;
    if (isMobile && list.text && !list.search) {
      action = h('button.m-empty-action', { type: 'button', dataset: { testid: 'empty-server-search' }, html: icon('search', 18) + `<span>${mobileScope === 'all' ? 'Alle Ordner durchsuchen' : 'Ordner auf dem Server durchsuchen'}</span>` });
      action.addEventListener('click', () => serverSearch(list.text, { scope: mobileScope }).catch(reportError));
    } else if (isMobile && isToday()) {
      action = h('button.m-empty-action', { type: 'button', dataset: { testid: 'empty-new-task' }, html: icon('task', 18) + '<span>Aufgabe anlegen</span>' });
      action.addEventListener('click', () => { const mb = state.current.mailboxId; openWindow('task', mb ? { mailboxId: mb } : {}).catch(reportError); });
    }
    els.list.appendChild(h('div.empty', h('div.empty-ic', { html: icon(q ? 'search' : isToday() ? 'sun' : isDelegated() ? 'people' : 'inbox', 40) }),
      h('div', q ? `Keine Treffer für „${q}“${list.search ? (list.search.opts && list.search.opts.scope === 'all' ? ' in allen Ordnern.' : '.') : ' in den bereits geladenen Nachrichten.'}` : isToday() ? 'Für heute ist nichts mehr offen.' : isDelegated() ? 'Keine offenen delegierten Aufgaben.' : 'Keine Elemente in dieser Ansicht.'),
      action));
  } else if (!list.search && !isVirtual() && (list.items.length < list.total || list.canLoadOlder || list.loading)) {
    const foot = h('div.load-more', { dataset: { testid: 'list-more' } });
    if (list.loading) foot.append(h('span.busy.on.inline-busy'), ' Weitere Elemente werden geladen…');
    else foot.appendChild(h('button.linkbtn', { type: 'button', onclick: () => loadMore().catch(reportError) },
      list.items.length < list.total ? 'Weitere Elemente anzeigen' : 'Ältere Elemente vom Server laden'));
    els.list.appendChild(foot);
    footObserver().observe(foot);
  }
}

let footObs = null;
/** Lazy loading trigger: the footer comes near the visible area (scrolling or a short list). */
function footObserver() {
  if (!footObs) {
    footObs = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting && e.target.isConnected)) loadMore().catch(reportError);
    }, { root: els.list, rootMargin: '0px 0px 600px 0px' });
  }
  footObs.disconnect();
  return footObs;
}

const VERB = { reply: ['reply', 'Beantwortet'], replyAll: ['replyAll', 'Allen geantwortet'], forward: ['forward', 'Weitergeleitet'] };
/** Small reply/forward marker left of the subject, as in Outlook. */
function verbIcon(verb) {
  const v = VERB[verb];
  return v ? `<span class="m-verb" title="${v[1]}" data-testid="m-verb" data-verb="${verb}">${icon(v[0], 13)}</span>` : '';
}

function msgRow(m, accountId, toMode, snoozedView) {
  // Phone: a task shows as one (check mark, "Aufgabe") instead of a mail from yourself.
  const task = isMobile && isTaskMail(m);
  const who = task ? 'Aufgabe' : toMode ? (m.to || []).map(displayName).join(', ') : displayName(m.from);
  const avatarSrc = toMode ? (m.to && m.to[0]) || {} : (m.from || {});
  const sel = list.selection.has(m.id);
  const cls = 'div.msg' + (m.isRead ? '' : '.unread') + (sel ? '.selected' : '') + (list.cursor === m.id ? '.cursor' : '') + (m.flag === 'flagged' ? '.flagged' : '');
  const el = h(cls, { draggable: 'true', dataset: { id: m.id }, role: 'option', 'aria-selected': sel ? 'true' : 'false' });
  // Mixed lists: a bar on the far left in the colour of the source mailbox.
  const srcBar = isMixed() && m.mailboxId && mailboxes().length > 1;
  const flagIc = snoozedView ? '' : m.flag === 'flagged' ? icon('flag', 15, 'flagged') : m.flag === 'complete' ? icon('check', 15, 'done') : icon('flag', 15, 'ghost');
  const overdue = isVirtual() && m._due && m.dueAt && new Date(m.dueAt) < new Date();
  const time = isVirtual() && m._due && m.dueAt
    ? `<span class="m-due${overdue ? ' overdue' : ''}" title="Fällig ${esc(fmtSnoozeTarget(new Date(m.dueAt)))}">${icon('snooze', 13)} ${overdue ? 'überfällig ' : ''}${esc(fmtDueShort(m.dueAt))}</span>`
    : snoozedView && m.dueAt
    ? `<span class="m-due" title="Auf Wiedervorlage bis ${esc(fmtSnoozeTarget(new Date(m.dueAt)))}">${icon('snooze', 13)} bis ${esc(fmtDueShort(m.dueAt))}</span>`
    : esc(fmtListDate(m.receivedAt));
  const cats = visibleCats(m.categories).map((c) => chipHtml(accountId, c)).join('');
  el.innerHTML =
    (srcBar ? `<span class="m-src" data-testid="m-src" style="background:${mailboxColor(m.mailboxId)}" title="${esc((mailboxById(m.mailboxId) || {}).address || '')}"></span>` : '') +
    `<span class="m-dot readcell" title="${m.isRead ? 'Als ungelesen markieren' : 'Als gelesen markieren'}"></span>` +
    (task
      ? `<span class="avatar sm m-task-av" data-testid="m-task" title="Aufgabe">${icon('task', 20)}</span>`
      : `<span class="avatar sm" style="background:${avatarColor(avatarSrc.address || avatarSrc.name)}">${esc(initials(avatarSrc.name, avatarSrc.address))}</span>`) +
    `<div class="m-main">` +
      `<div class="m-l1"><span class="m-from" title="${esc(who)}"${(toMode ? (m.to || []).length === 1 : true) ? addrAttrs(avatarSrc) : ''}>${m.isDraft ? '<span class="draft-tag">Entwurf</span>' : ''}${esc(who || '(Unbekannt)')}</span><span class="m-time">${time}</span></div>` +
      `<div class="m-l2">${verbIcon(m.lastVerb)}<span class="m-subj" title="${esc(m.subject || '')}">${esc(m.subject || '(Kein Betreff)')}</span>` +
        `<span class="m-icons">${recurrenceBadgeHtml(recurrenceOf(m), { short: true })}${m.importance === 'high' ? icon('important', 14, 'imp') : ''}${m.hasAttachments ? icon('attach', 14) : ''}<span class="flagcell" title="Kennzeichnung umschalten">${flagIc}</span></span></div>` +
      `<div class="m-l3"><span class="m-prev">${esc(m.preview || '')}</span>${cats ? `<span class="m-cats">${cats}</span>` : ''}</div>` +
    `</div>` +
    `<div class="m-quick">` +
      `<button type="button" class="qa" data-qa="archive" title="Archivieren">${icon('archive', 16)}</button>` +
      `<button type="button" class="qa" data-qa="delete" title="Löschen">${icon('delete', 16)}</button>` +
      `<button type="button" class="qa" data-qa="read" title="${m.isRead ? 'Als ungelesen markieren' : 'Als gelesen markieren'}">${icon(m.isRead ? 'mail' : 'mailOpen', 16)}</button>` +
    `</div>`;
  return el;
}

function sortBy(key, fromMenu) {
  const so = sortOf();
  if (so.by === key && !fromMenu) setSortOf(key, !so.desc);
  else if (so.by !== key) setSortOf(key, key === 'received' || key === 'importance' || key === 'flag' || key === 'attachments');
  if (list.search) { list.search.items.sort(localComparator()); renderList(); }
  else reloadList({ keepCount: false }).catch(reportError);
}
function setSortDir(desc) {
  setSortOf(sortOf().by, desc);
  if (list.search) { list.search.items.sort(localComparator()); renderList(); }
  else reloadList({ keepCount: false }).catch(reportError);
}

function localComparator() {
  const dir = list.sortDesc ? -1 : 1;
  const key = {
    received: (m) => m.receivedAt, from: (m) => displayName(m.from).toLowerCase(), subject: (m) => (m.subject || '').toLowerCase(),
    importance: (m) => ({ low: 0, normal: 1, high: 2 }[m.importance] || 1), flag: (m) => ({ notFlagged: 0, complete: 1, flagged: 2 }[m.flag] || 0),
    attachments: (m) => (m.hasAttachments ? 1 : 0), categories: (m) => (m.categories || []).join(','),
  }[list.sortBy] || ((m) => m.receivedAt);
  return (a, b) => (key(a) < key(b) ? -dir : key(a) > key(b) ? dir : 0);
}

// ---------- search ----------
export const setLocalFilter = debounce((text) => {
  if (list.search) return;
  list.text = text.trim();
  reloadList({ keepCount: false }).catch(reportError);
}, 250);

/** opts: { scope: 'folder'|'all', field: 'all'|'from'|'to'|'subject'|'body', hasAttachments } */
export async function serverSearch(text, opts = {}) {
  text = text.trim();
  if (!text) { clearSearch(); return; }
  const { mailboxId, folderId } = state.current;
  if (!mailboxId) return;
  const args = { mailboxId, text, folderId: opts.scope === 'all' || folderId === TODAY || folderId === DELEGATED ? null : folderId };
  if (opts.field && opts.field !== 'all') args.field = opts.field;
  if (opts.hasAttachments) args.hasAttachments = true;
  const items = await call('search_messages', args);
  list.search = { text, items: items || [], opts };
  list.text = '';
  applyReadingPaneLayout();
  list.selection.clear(); list.cursor = null;
  showReading(null);
  renderList();
  onSelectionChanged();
}

export function isSearching() { return !!list.search || !!list.text; }

export function clearSearch() {
  const had = list.search || list.text;
  list.search = null;
  list.text = '';
  const sb = $('#search-input'); if (sb) sb.value = '';
  if (had) applyReadingPaneLayout();
  if (had) reloadList({ keepCount: false }).catch(reportError);
  else renderListHead();
}

// ---------- events & selection ----------
function rowId(el) { const r = el && el.closest && el.closest('.msg'); return r ? r.dataset.id : null; }
function findItem(id) { return visibleItems().find((m) => m.id === id) || null; }
function visibleOrder() { return kanbanActive() ? board.order() : Array.from(els.list.querySelectorAll('.msg')).map((r) => r.dataset.id); }

function setupListEvents() {
  const L = els.list;
  L.addEventListener('mousedown', (e) => {
    const id = rowId(e.target);
    if (!id || e.button !== 0) return;
    if (e.target.closest('.flagcell') || e.target.closest('.readcell') || e.target.closest('.qa')) return;
    if (e.ctrlKey || e.metaKey) {
      if (list.selection.has(id)) list.selection.delete(id); else list.selection.add(id);
      list.anchor = id;
    } else if (e.shiftKey && list.anchor) {
      selectRange(list.anchor, id);
    } else if (!list.selection.has(id) || list.selection.size === 1) {
      list.selection = new Set([id]); list.anchor = id;
    }
    list.cursor = id;
    paintSelection();
    selectionChanged();
  });
  L.addEventListener('click', (e) => {
    const id = rowId(e.target);
    if (!id) return;
    const m = findItem(id);
    const qa = e.target.closest('.qa');
    if (qa) {
      e.stopPropagation();
      if (qa.dataset.qa === 'archive') archiveIds([id]).catch(reportError);
      else if (qa.dataset.qa === 'delete') deleteIds([id], false).catch(reportError);
      else if (qa.dataset.qa === 'read') applyRead([id], !m.isRead).catch(reportError);
      return;
    }
    if (e.target.closest('.flagcell')) {
      const next = m.flag === 'flagged' ? 'complete' : m.flag === 'complete' ? 'notFlagged' : 'flagged';
      applyFlag([id], next).catch(reportError);
    } else if (e.target.closest('.readcell')) {
      applyRead([id], !m.isRead).catch(reportError);
    } else if (!e.ctrlKey && !e.shiftKey && list.selection.size > 1) {
      list.selection = new Set([id]); list.anchor = id; paintSelection(); selectionChanged();
    }
  });
  L.addEventListener('dblclick', (e) => { const id = rowId(e.target); if (id && !e.target.closest('.flagcell,.readcell,.qa')) openMessage(findItem(id)); });
  L.addEventListener('contextmenu', (e) => {
    const id = rowId(e.target);
    if (!id) return;
    e.preventDefault();
    if (!list.selection.has(id)) { list.selection = new Set([id]); list.cursor = id; list.anchor = id; paintSelection(); selectionChanged(); }
    messageContextMenu(e.clientX, e.clientY);
  });
  L.addEventListener('dragstart', (e) => {
    const id = rowId(e.target);
    if (!id) return;
    if (!list.selection.has(id)) { list.selection = new Set([id]); paintSelection(); selectionChanged(); }
    e.dataTransfer.setData('application/x-oc-messages', JSON.stringify({ mailboxId: mbOf([...list.selection]), folderId: state.current.folderId, ids: [...list.selection] }));
    e.dataTransfer.effectAllowed = 'copyMove';
  });
  L.addEventListener('scroll', () => {
    if (L.scrollTop + L.clientHeight > L.scrollHeight - 200) loadMore().catch(reportError);
  });
  L.addEventListener('keydown', (e) => {
    const order = visibleOrder();
    if (!order.length) return;
    let idx = order.indexOf(list.cursor);
    if (['ArrowDown', 'ArrowUp', 'Home', 'End', 'PageDown', 'PageUp'].includes(e.key)) {
      e.preventDefault();
      const page = Math.max(1, Math.floor(L.clientHeight / 64) - 1);
      if (e.key === 'ArrowDown') idx = Math.min(order.length - 1, idx + 1);
      else if (e.key === 'ArrowUp') idx = Math.max(0, idx < 0 ? 0 : idx - 1);
      else if (e.key === 'Home') idx = 0;
      else if (e.key === 'End') idx = order.length - 1;
      else if (e.key === 'PageDown') idx = Math.min(order.length - 1, idx + page);
      else idx = Math.max(0, idx - page);
      const id = order[idx];
      if (e.shiftKey && list.anchor) selectRange(list.anchor, id);
      else { list.selection = new Set([id]); list.anchor = id; }
      list.cursor = id;
      paintSelection();
      const r = L.querySelector(`.msg[data-id="${CSS.escape(id)}"]`);
      if (r) r.scrollIntoView({ block: 'nearest' });
      selectionChanged();
    } else if (e.key === 'a' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      list.selection = new Set(order);
      paintSelection(); selectionChanged();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (list.cursor) openMessage(findItem(list.cursor));
    } else if (e.key === 'Delete') {
      e.preventDefault();
      deleteSelected(e.shiftKey).catch(reportError);
    }
  });
}

function selectRange(a, b) {
  const order = visibleOrder();
  let i = order.indexOf(a), j = order.indexOf(b);
  if (i < 0) i = j;
  if (i > j) [i, j] = [j, i];
  list.selection = new Set(order.slice(i, j + 1));
}

function paintSelection() {
  if (kanbanActive()) { board.paintSelection(); return; }
  for (const r of els.list.querySelectorAll('.msg')) {
    const sel = list.selection.has(r.dataset.id);
    r.classList.toggle('selected', sel);
    r.setAttribute('aria-selected', sel ? 'true' : 'false');
    r.classList.toggle('cursor', r.dataset.id === list.cursor);
  }
}

const selectionChanged = debounce(() => {
  onCountsChanged();
  onSelectionChanged();
  if (list.selection.size === 1) showReading(findItem([...list.selection][0]));
  else if (list.selection.size > 1) showReading(null, `${list.selection.size} Elemente ausgewählt`);
  else showReading(null);
}, 50);

/** Selects exactly these messages (phone: swipe, long press, selection mode). */
// Phone search: the scope chip ("Alle Ordner" / "Dieser Ordner") the server search will use.
let mobileScope = 'all';
export function setMobileSearchScope(v) { mobileScope = v; if (list.text && !list.search) renderList(); }

export function selectAllVisible() { selectIds(visibleItems().map((m) => m.id)); }

export function selectIds(ids) {
  list.selection = new Set(ids);
  list.cursor = ids[0] || null; list.anchor = list.cursor;
  paintSelection();
  selectionChanged();
}

export function toggleSelectId(id) {
  if (list.selection.has(id)) list.selection.delete(id); else list.selection.add(id);
  list.cursor = id; list.anchor = id;
  paintSelection();
  selectionChanged();
}

export function getSelection() {
  const items = visibleItems().filter((m) => list.selection.has(m.id));
  return { mailboxId: mbOf(items.map((m) => m.id)), folderId: state.current.folderId, ids: items.map((m) => m.id), items };
}
export function listStats() { return { total: list.search ? list.search.items.length : list.total, unread: list.unread }; }

// ============================================================ reading pane
async function showReading(m, text) {
  clearTimeout(markReadTimer);
  const token = ++readToken;
  currentDetail = null;
  const mode = kanbanActive() ? kanbanPane() : readingPaneMode();
  if (!m) {
    els.read.innerHTML = '';
    els.read.appendChild(h('div.empty.reading', h('div.empty-ic', { html: icon(text ? 'mail' : 'mailOpen', 48) }), h('div', text || 'Wählen Sie eine Nachricht aus, um sie zu lesen.')));
    return;
  }
  if (mode === 'off') return;
  // Only when loading takes noticeably long (not cached yet) – avoids flicker for quick loads.
  const slow = setTimeout(() => {
    if (token !== readToken) return;
    els.read.innerHTML = '';
    els.read.appendChild(h('div.loading-state', { dataset: { testid: 'read-loading' } }, h('span.busy'), h('div', 'Nachricht wird geladen…')));
  }, 250);
  try {
    const mbId = m.mailboxId || state.current.mailboxId;
    // A reply to a delegated task (same thread) offers "Aufgabe erledigt & archivieren".
    const delegationP = call('find_delegation', { mailboxId: mbId, messageId: m.id }, { silent: true }).catch(() => null);
    const detail = await call('get_message', { mailboxId: mbId, messageId: m.id }, { silent: true }).finally(() => clearTimeout(slow));
    const delegation = await delegationP;
    if (token !== readToken) return;
    currentDetail = detail;
    // the phone shell adapts its bottom actions (a task gets "Erledigt")
    document.dispatchEvent(new CustomEvent('lt-detail', { detail: { message: { ...m, ...detail } } }));
    const accountId = accountOfMailbox(detail.mailboxId || state.current.mailboxId);
    renderMessage(els.read, detail, {
      accountId,
      config: state.config,
      snoozed: inSnoozedFolder(),
      onChanged: () => {},
      // An answered invitation is done: it leaves the inbox like in Outlook.
      onResponded: (_response, text) => archiveIds([m.id], { quiet: true, mailboxId: detail.mailboxId || state.current.mailboxId })
        .then(() => toast(text ? text.replace(/\.$/, '') + ' – Mail archiviert.' : 'Antwort gesendet – Einladung archiviert.'))
        .catch((e) => { console.warn(e); toast(text || 'Antwort gesendet.'); refreshFolders(detail.mailboxId).catch(() => {}); }),
      setCategories: (cats) => setCategoriesFor([{ m: findItem(m.id) || m, cats }]),
      setRecurrence: (rule) => setRecurrenceFor([m.id], rule),
      delegation: delegation ? { name: delegateName(delegation), subject: delegation.subject } : null,
      onDelegationDone: async () => {
        const mailboxId = detail.mailboxId || mbId;
        await archiveIds([m.id, delegation.id], { quiet: true, mailboxId });
        toast(`Aufgabe „${delegation.subject}“ erledigt – archiviert.`);
        if (isDelegated()) await reloadList();
      },
      onManageCategories: () => openCategoryManager(accountId),
      onAction: (name, anchor) => {
        if (name === 'more') showMenuAt(anchor, moreItems(true));
        else respond(name);
      },
    });
    scheduleMarkRead(m);
  } catch (e) {
    if (token !== readToken) return;
    els.read.innerHTML = '';
    els.read.appendChild(h('div.empty.reading', 'Die Nachricht konnte nicht geladen werden: ' + e.message));
  }
}

function scheduleMarkRead(m) {
  if (m.isRead) return;
  const delay = state.config ? state.config.markReadDelaySecs : 0;
  if (delay < 0) return;
  markReadTimer = setTimeout(() => {
    if (list.selection.size === 1 && list.selection.has(m.id)) applyRead([m.id], true).catch(reportError);
  }, delay * 1000);
}

export function currentMessage() { return currentDetail; }

/** Opens the tag picker: reading pane for one message, else anchored at `anchor`. */
export function openTagsForSelection(anchor) {
  const s = getSelection();
  if (!s.ids.length) { toast('Bitte wählen Sie zuerst eine Nachricht aus.'); return; }
  if (s.ids.length === 1 && els.read._openTagPicker && currentDetail && currentDetail.id === s.ids[0]) { els.read._openTagPicker(); return; }
  const accountId = accountOfMailbox(s.mailboxId);
  const common = () => {
    const items = getSelection().items;
    return getCategories(accountId).map((c) => c.displayName).filter((n) => items.length && items.every((m) => (m.categories || []).includes(n)));
  };
  const a = anchor || els.list.querySelector('.msg.selected') || els.head;
  openTagPicker(a, {
    accountId,
    assigned: common,
    onToggle: (name, on) => setCategoriesFor(getSelection().items.map((m) => {
      const cur = m.categories || [];
      return { m, cats: on ? (cur.includes(name) ? cur : [...cur, name]) : cur.filter((c) => c !== name) };
    })),
    onManage: () => openCategoryManager(accountId),
  });
}

// ============================================================ actions
function requireSelection() {
  const s = getSelection();
  if (!s.ids.length) { toast('Bitte wählen Sie zuerst ein Element aus.'); return null; }
  return s;
}

export function openMessage(m) {
  if (!m) return;
  if (m.isDraft) openWindow('compose', { mailboxId: m.mailboxId || state.current.mailboxId, draftId: m.id }).catch(reportError);
  else openWindow('message', { mailboxId: m.mailboxId || state.current.mailboxId, messageId: m.id, folderId: m.folderId || state.current.folderId }).catch(reportError);
}

export function newMail() {
  const mb = state.current.mailboxId || (mailboxes()[0] && mailboxes()[0].id);
  if (!mb) { toast('Bitte fügen Sie zuerst ein Konto hinzu.'); return; }
  openWindow('compose', { mailboxId: mb, mode: 'new' }).catch(reportError);
}

export function respond(mode) {
  const s = requireSelection();
  if (!s) return;
  const m = s.items[0];
  openWindow('compose', composeParams(m.mailboxId || s.mailboxId, mode, m.id)).catch(reportError);
}

/** Compose window parameters; "delegate" is a forward that becomes a delegated task. */
export function composeParams(mailboxId, mode, sourceMessageId) {
  return mode === 'delegate'
    ? { mailboxId, mode: 'forward', delegate: '1', sourceMessageId }
    : { mailboxId, mode, sourceMessageId };
}

function localUpdate(ids, fn) {
  const set = new Set(ids);
  for (const m of list.items) if (set.has(m.id)) fn(m);
  if (list.search) for (const m of list.search.items) if (set.has(m.id)) fn(m);
}

export async function applyRead(ids, isRead) {
  if (isMixed()) {
    const groups = byMailbox(ids);
    if (groups.size > 1) { await Promise.all([...groups.values()].map((g) => applyRead(g, isRead))); return; }
  }
  const { folderId } = state.current;
  const mailboxId = mbOf(ids);
  let delta = 0;
  localUpdate(ids, (m) => { if (m.isRead !== isRead) { delta += isRead ? -1 : 1; m.isRead = isRead; } });
  const f = folderById(mailboxId, folderId);
  if (f && !list.search) { f.unreadCount = Math.max(0, f.unreadCount + delta); list.unread = Math.max(0, list.unread + delta); }
  renderList(); renderFolderTree(); onCountsChanged();
  await whileInFlight(ids, { read: isRead }, call('set_read', { mailboxId, ids, isRead }, { silent: true }));
}

export async function applyFlag(ids, flag) {
  if (flag === 'complete') burst(rowEl(ids[0]));
  localUpdate(ids, (m) => { m.flag = flag; });
  renderList();
  await Promise.all([...byMailbox(ids)].map(([mailboxId, g]) => call('set_flag', { mailboxId, ids: g, flag }, { silent: true })));
  if (currentDetail && ids.includes(currentDetail.id)) refreshReading();
}

function refreshReading() {
  const s = getSelection();
  if (s.items.length === 1) showReading(s.items[0]);
}

export async function toggleRead() {
  const s = requireSelection();
  if (!s) return;
  const anyUnread = s.items.some((m) => !m.isRead);
  await applyRead(s.ids, anyUnread);
}
export async function markSelected(isRead) {
  const s = requireSelection();
  if (s) await applyRead(s.ids, isRead);
}

export async function setFlagSelected(flag) {
  const s = requireSelection();
  if (s) await applyFlag(s.ids, flag);
}
export async function toggleFlagSelected() {
  const s = requireSelection();
  if (!s) return;
  const allFlagged = s.items.every((m) => m.flag === 'flagged');
  await applyFlag(s.ids, allFlagged ? 'notFlagged' : 'flagged');
}

async function removeFromList(ids) {
  const order = visibleOrder();
  const set = new Set(ids);
  const lastIdx = Math.max(...ids.map((id) => order.indexOf(id)));
  const next = order.slice(lastIdx + 1).find((id) => !set.has(id)) || order.slice(0, Math.max(0, lastIdx)).reverse().find((id) => !set.has(id)) || null;
  const removedUnread = list.items.filter((m) => set.has(m.id) && !m.isRead).length;
  list.items = list.items.filter((m) => !set.has(m.id));
  if (list.search) list.search.items = list.search.items.filter((m) => !set.has(m.id));
  list.total = Math.max(0, list.total - ids.length);
  list.unread = Math.max(0, list.unread - removedUnread);
  list.selection = new Set(next ? [next] : []);
  list.cursor = next; list.anchor = next;
  renderList();
  selectionChanged();
}

export async function deleteSelected(permanent = false) {
  const s = requireSelection();
  if (s) await deleteIds(s.ids, permanent);
}

/** Phone: delete with a short "Rückgängig" window (permanent deletes keep their confirmation). */
export async function deleteSelectedUndoable() {
  const s = requireSelection(); if (!s) return;
  const ids = [...s.ids];
  const f = currentFolder();
  if (byMailbox(ids).size > 1 || (f && f.wellKnown === 'deleteditems' && !list.search)) return deleteIds(ids, false);
  const mailboxId = mbOf(ids);
  await removeFromList(ids);
  let undone = false;
  const timer = setTimeout(() => {
    if (undone) return;
    whileInFlight(ids, { gone: true }, call('delete_messages', { mailboxId, ids, permanent: false }))
      .then(() => refreshFolders(mailboxId)).then(() => checkInboxZero()).catch(reportError);
  }, 6000);
  toast(ids.length === 1 ? 'In „Gelöschte Elemente“ verschoben.' : `${ids.length} Elemente in „Gelöschte Elemente“ verschoben.`, 'info', 6000, {
    icon: 'delete',
    action: { label: 'Rückgängig', onClick: () => { undone = true; clearTimeout(timer); return reloadList({ keepCount: true }); } },
  });
}

async function deleteIds(ids, permanent) {
  const groups = byMailbox(ids);
  if (groups.size > 1) {
    if (permanent && !(await confirmDialog(`${ids.length} Elemente werden endgültig gelöscht. Fortfahren?`, { danger: true, ok: 'Endgültig löschen', cancel: 'Abbrechen', title: 'Endgültig löschen' }))) return;
    await removeFromList(ids);
    await Promise.all([...groups].map(async ([mailboxId, g]) => {
      await whileInFlight(g, { gone: true }, call('delete_messages', { mailboxId, ids: g, permanent }));
      await refreshFolders(mailboxId);
    }));
    checkInboxZero();
    return;
  }
  const mailboxId = mbOf(ids);
  const f = currentFolder();
  if (permanent || (f && f.wellKnown === 'deleteditems' && !list.search)) {
    const ok = await confirmDialog(ids.length === 1 ? 'Das ausgewählte Element wird endgültig gelöscht. Fortfahren?' : `${ids.length} Elemente werden endgültig gelöscht. Fortfahren?`, { danger: true, ok: 'Endgültig löschen', cancel: 'Abbrechen', title: 'Endgültig löschen' });
    if (!ok) return;
    permanent = true;
  }
  await removeFromList(ids);
  await whileInFlight(ids, { gone: true }, call('delete_messages', { mailboxId, ids, permanent }));
  await refreshFolders(mailboxId);
  checkInboxZero();
}

/** WebKit (the app on Linux and macOS), not Chromium (Windows). */
const IS_WEBKIT = /AppleWebKit/i.test(navigator.userAgent) && !/Chrom(e|ium)|Edg/i.test(navigator.userAgent);
/**
 * Ctrl held at this moment of the drag (Option on macOS, like Finder) → copy.
 * WebKit's drag events carry the modifiers of the last key event instead of the
 * current ones: after any Ctrl shortcut `ctrlKey` stays true and every drag
 * would copy. There the system narrows the allowed operations ("copyMove", see
 * the dragstart handlers) to "copy" while the key is really held.
 */
function isCopyDrag(e) {
  return IS_WEBKIT ? e.dataTransfer.effectAllowed === 'copy' : !!e.ctrlKey;
}

export async function moveOrCopy(ids, destFolderId, kind = 'move', destMailboxId = null) {
  // Mixed views: each mailbox moves its own mails (into another one: transfer).
  const groups = isMixed() || list.search ? byMailbox(ids) : null;
  if (groups && groups.size > 1) {
    const dest = destMailboxId || mbOf(ids);
    await Promise.all([...groups.values()].map((g) => moveOrCopy(g, destFolderId, kind, dest)));
    return;
  }
  const mailboxId = mbOf(ids);
  if (destMailboxId && destMailboxId !== mailboxId) return transfer(ids, mailboxId, destMailboxId, destFolderId, kind);
  const dest = folderById(mailboxId, destFolderId);
  if (kind === 'move' && dest && dest.wellKnown === 'archive') {
    const node = els.nav && els.nav.querySelector(`.tree-node[data-folder-id="${CSS.escape(destFolderId)}"]`);
    burst(node || rowEl(ids[0]));
  }
  if (kind === 'move') await removeFromList(ids);
  const run = call(kind === 'move' ? 'move_messages' : 'copy_messages', { mailboxId, ids, destFolderId });
  await (kind === 'move' ? whileInFlight(ids, { gone: true }, run) : run);
  toast(`${ids.length} ${ids.length === 1 ? 'Element' : 'Elemente'} ${kind === 'move' ? 'verschoben' : 'kopiert'} nach „${dest ? dest.displayName : ''}".`);
  await refreshFolders(mailboxId);
  if (kind === 'move') checkInboxZero();
}

/** Into a folder of another mailbox: the backend copies the whole message over. */
async function transfer(ids, mailboxId, destMailboxId, destFolderId, kind) {
  const dest = folderById(destMailboxId, destFolderId);
  const target = `„${dest ? dest.displayName : ''}" (${(mailboxById(destMailboxId) || {}).address || ''})`;
  const n = ids.length;
  const what = `${n} ${n === 1 ? 'Element' : 'Elemente'}`;
  toast(`${what} ${kind === 'move' ? 'werden verschoben' : 'werden kopiert'} nach ${target}…`, 'info');
  if (kind === 'move') await removeFromList(ids);
  try {
    const run = call('transfer_messages', { mailboxId, ids, destMailboxId, destFolderId, copy: kind === 'copy' });
    await (kind === 'move' ? whileInFlight(ids, { gone: true }, run) : run);
  } catch (e) {
    if (kind === 'move') await reloadList();
    throw e;
  }
  toast(`${what} ${kind === 'move' ? 'verschoben' : 'kopiert'} nach ${target}.`);
  await Promise.all([refreshFolders(mailboxId), refreshFolders(destMailboxId)]);
  if (kind === 'move') checkInboxZero();
}

/**
 * "Erledigt" for tasks (phone): gone from the list at once, archived after a
 * few seconds – "Rückgängig" in the toast cancels it before anything reaches
 * the server (archive_messages returns no new ids to move back).
 */
export async function completeSelected() {
  const s = requireSelection();
  if (!s) return;
  const ids = [...s.ids];
  const mailboxId = mbOf(ids);
  burst(rowEl(ids[0]));
  await removeFromList(ids);
  let undone = false;
  const timer = setTimeout(() => {
    if (undone) return;
    archiveOne(ids, { quiet: true, mailboxId, removed: true }).then(() => checkInboxZero()).catch(reportError);
  }, 6000);
  toast(ids.length === 1 ? 'Aufgabe erledigt.' : `${ids.length} Aufgaben erledigt.`, 'info', 6000, {
    icon: 'check',
    action: { label: 'Rückgängig', onClick: () => { undone = true; clearTimeout(timer); return reloadList({ keepCount: true }); } },
  });
}

export async function archiveSelected() {
  const s = requireSelection();
  if (s) await archiveIds(s.ids);
}

async function archiveIds(ids, opts = {}) {
  const groups = byMailbox(ids);
  if (groups.size > 1 && !opts.mailboxId) {
    burst(rowEl(ids[0]));
    await removeFromList(ids);
    await Promise.all([...groups].map(([mailboxId, g]) => archiveOne(g, { ...opts, quiet: true, mailboxId, removed: true })));
    if (!opts.quiet) toast(`${ids.length} Nachrichten archiviert.`);
    checkInboxZero();
    return;
  }
  return archiveOne(ids, opts);
}

async function archiveOne(ids, { quiet = false, mailboxId = mbOf(ids), removed = false } = {}) {
  const archive = wellKnown(mailboxId, 'archive');
  if (archive && archive.id === state.current.folderId && !list.search) { if (!quiet) toast('Die Nachricht befindet sich bereits im Archiv.'); return; }
  if (!removed) {
    burst(rowEl(ids[0]));
    await removeFromList(ids);
  }
  await whileInFlight(ids, { gone: true }, (async () => {
    try {
      // From the Wiedervorlage view (also due mails of other folders listed there): archived = done, no return.
      await call('archive_messages', inSnoozedFolder() ? { mailboxId, ids, clearDue: true } : { mailboxId, ids });
    } catch (e) {
      if (!/Unbekannter Befehl/.test(e.message) || !archive) throw e;
      await call('move_messages', { mailboxId, ids, destFolderId: archive.id });
    }
  })());
  if (!quiet) toast(ids.length === 1 ? 'Nachricht archiviert.' : `${ids.length} Nachrichten archiviert.`);
  await refreshFolders(mailboxId);
  if (!removed) checkInboxZero();
}

/** Auf Wiedervorlage bis `until` (Date). */
export async function snoozeSelected(until) {
  const s = requireSelection();
  if (!s) return;
  if (!(until instanceof Date) || isNaN(until) || until <= new Date()) { toast('Der Zeitpunkt muss in der Zukunft liegen.', 'error'); return; }
  await removeFromList(s.ids);
  const groups = byMailbox(s.ids);
  await Promise.all([...groups].map(([mailboxId, g]) => whileInFlight(g, { gone: true }, call('snooze_messages', { mailboxId, ids: g, until: until.toISOString() }))));
  toast(`Auf Wiedervorlage bis ${fmtSnoozeTarget(until)}.`);
  await Promise.all([...groups.keys()].map((mb) => refreshFolders(mb)));
  checkInboxZero();
}

export async function unsnoozeSelected() {
  const s = requireSelection();
  if (!s) return;
  await removeFromList(s.ids);
  await whileInFlight(s.ids, { gone: true }, call('unsnooze_messages', { mailboxId: s.mailboxId, ids: s.ids }));
  toast(s.ids.length === 1 ? 'Nachricht ist wieder im Posteingang.' : `${s.ids.length} Nachrichten sind wieder im Posteingang.`);
  await refreshFolders(s.mailboxId);
}

/** Menu items listing all folders of the current mailbox (indented). */
export function folderPickerItems(onPick, excludeId, mbId = state.current.mailboxId) {
  const fs = foldersOf(mbId);
  const ids = new Set(fs.map((f) => f.id));
  const out = [];
  const walk = (parent, depth) => {
    for (const f of sortFolders(fs.filter((x) => (parent === null ? !x.parentId || !ids.has(x.parentId) : x.parentId === parent)))) {
      if (f.wellKnown === 'snoozed') continue;
      out.push({ label: '   '.repeat(depth) + f.displayName, icon: WK_ICON[f.wellKnown] || 'folder', disabled: f.id === excludeId, onClick: () => onPick(f), testid: 'folder-pick-' + f.displayName });
      walk(f.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

export function moveMenuItems(kind = 'move') {
  const pick = (f) => {
    const s = requireSelection();
    if (s) return moveOrCopy(s.ids, f.id, kind, f.mailboxId);
  };
  const src = mbOf(getSelection().ids) || state.current.mailboxId;
  const items = folderPickerItems(pick, state.current.folderId, src);
  // Other mailboxes (e.g. Gmail ↔ Microsoft 365): one submenu each.
  const others = mailboxes().filter((m) => m.id !== src);
  if (others.length) {
    items.push({ separator: true });
    for (const m of others) {
      items.push({ label: m.address, icon: 'inbox', testid: 'mailbox-pick-' + m.address, submenu: () => folderPickerItems(pick, null, m.id) });
    }
  }
  return items;
}

export function categoryMenuItems() {
  const accountId = accountOfMailbox(state.current.mailboxId);
  const s = getSelection();
  const cats = getCategories(accountId);
  return [
    ...cats.slice(0, 20).map((c) => ({
      label: c.displayName, iconHtml: swatchHtml(presetHex(c.color), 10),
      checked: s.items.length > 0 && s.items.every((m) => (m.categories || []).includes(c.displayName)),
      testid: 'cat-' + c.displayName,
      onClick: () => toggleCategory(c.displayName),
    })),
    cats.length ? { separator: true } : null,
    { label: 'Alle Kategorien entfernen', disabled: !s.items.some((m) => visibleCats(m.categories).length), onClick: () => setCategoriesFor(s.items.map((m) => ({ m, cats: hiddenCats(m.categories) }))) },
    { label: 'Kategorien verwalten…', icon: 'settings', onClick: () => openCategoryManager(accountId) },
  ].filter(Boolean);
}

async function toggleCategory(name) {
  const s = requireSelection();
  if (!s) return;
  const all = s.items.every((m) => (m.categories || []).includes(name));
  if (!all) countTagUse([name]);
  await setCategoriesFor(s.items.map((m) => {
    const cur = m.categories || [];
    return { m, cats: all ? cur.filter((c) => c !== name) : cur.includes(name) ? cur : [...cur, name] };
  }));
}

async function setCategoriesFor(changes) {
  const groups = new Map();
  for (const { m, cats } of changes) {
    m.categories = cats;
    localUpdate([m.id], (x) => { x.categories = cats; });
    if (currentDetail && currentDetail.id === m.id) currentDetail.categories = cats;
    const k = JSON.stringify(cats);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(m.id);
  }
  renderList();
  for (const [k, ids] of groups) {
    for (const [mailboxId, g] of byMailbox(ids)) await call('set_categories', { mailboxId, ids: g, categories: JSON.parse(k) }, { silent: true });
  }
}

export function flagMenuItems() {
  return [
    { label: 'Kennzeichnen', icon: 'flag', onClick: () => setFlagSelected('flagged') },
    { label: 'Als erledigt markieren', icon: 'check', onClick: () => setFlagSelected('complete') },
    { label: 'Kennzeichnung entfernen', onClick: () => setFlagSelected('notFlagged') },
  ];
}

export async function showSource() {
  const s = requireSelection();
  if (!s) return;
  const src = await call('get_message_source', { mailboxId: s.mailboxId, messageId: s.ids[0] });
  const ta = h('textarea.input.selectable.source', { readOnly: true });
  ta.value = src || '';
  await modal({ title: 'Nachrichtenquelle – ' + (s.items[0].subject || ''), body: ta, width: 860, buttons: [{ label: 'Schließen', value: true, primary: true }] });
}

export function moreItems(fromReadingPane) {
  const s = getSelection();
  const single = s.items.length === 1;
  const anyUnread = s.items.some((m) => !m.isRead);
  return [
    anyUnread
      ? { label: 'Als gelesen markieren', icon: 'mailOpen', shortcut: 'Strg+Q', onClick: () => markSelected(true) }
      : { label: 'Als ungelesen markieren', icon: 'mail', shortcut: 'Strg+U', onClick: () => markSelected(false) },
    { label: 'Kennzeichnung', icon: 'flag', submenu: flagMenuItems },
    { label: 'Wiederholung', icon: 'repeat', submenu: recurrenceSubmenu, testid: 'more-recurrence' },
    { label: 'Verschieben', icon: 'move', submenu: () => moveMenuItems('move') },
    { separator: true },
    { label: 'In neuem Fenster öffnen', icon: 'open', disabled: !single, onClick: () => openMessage(s.items[0]) },
    fromReadingPane ? { label: 'Drucken', icon: 'print', onClick: () => printMessage(els.read) } : null,
    { label: 'Quelltext anzeigen', icon: 'source', disabled: !single, onClick: () => showSource() },
  ].filter(Boolean);
}

export function snoozeMenuItems(buildOptions) {
  return buildOptions();
}

function messageContextMenu(x, y) {
  const s = getSelection();
  const single = s.items.length === 1;
  const anyUnread = s.items.some((m) => !m.isRead);
  showMenu([
    { label: 'Öffnen', icon: 'open', disabled: !single, onClick: () => openMessage(s.items[0]) },
    { separator: true },
    { label: 'Antworten', icon: 'reply', disabled: !single, shortcut: 'Strg+R', onClick: () => respond('reply') },
    { label: 'Allen antworten', icon: 'replyAll', disabled: !single, shortcut: 'Strg+Umschalt+R', onClick: () => respond('replyAll') },
    { label: 'Weiterleiten', icon: 'forward', disabled: !single, shortcut: 'Strg+F', onClick: () => respond('forward') },
    { label: 'Delegieren…', icon: 'people', disabled: !single, onClick: () => respond('delegate'), testid: 'ctx-delegate' },
    { separator: true },
    anyUnread
      ? { label: 'Als gelesen markieren', icon: 'mailOpen', shortcut: 'Strg+Q', onClick: () => markSelected(true) }
      : { label: 'Als ungelesen markieren', icon: 'mail', shortcut: 'Strg+U', onClick: () => markSelected(false) },
    { label: 'Kategorisieren', icon: 'tag', shortcut: 'T', submenu: categoryMenuItems },
    { label: 'Kennzeichnung', icon: 'flag', submenu: flagMenuItems },
    { label: s.items.some((m) => m.dueAt) ? 'Wiedervorlage verschieben' : 'Auf Wiedervorlage', icon: 'snooze', shortcut: 'S', submenu: () => (hooks.snoozeItems ? hooks.snoozeItems() : []), testid: 'ctx-snooze' },
    { label: 'Kanban-Lane', icon: 'kanban', submenu: laneMenuItems, testid: 'ctx-lane' },
    { label: 'Wiederholung', icon: 'repeat', submenu: recurrenceSubmenu, testid: 'ctx-recurrence' },
    { separator: true },
    { label: 'Archivieren', icon: 'archive', shortcut: 'E', onClick: () => archiveSelected(), testid: 'ctx-archive' },
    { label: 'Verschieben', icon: 'move', submenu: () => moveMenuItems('move'), testid: 'ctx-move' },
    { label: 'Kopieren', icon: 'copy', submenu: () => moveMenuItems('copy') },
    { label: 'Löschen', icon: 'delete', shortcut: 'Entf', onClick: () => deleteSelected(false), testid: 'ctx-delete' },
    { separator: true },
    { label: 'Quelltext anzeigen', icon: 'source', disabled: !single, onClick: () => showSource() },
  ], x, y);
}

/** Set by the shell (snooze menu items are built there). */
export const hooks = { snoozeItems: null, openLaneSettings: null };

/** Called by the shell when backend events arrive. */
export async function onMailChanged(p) {
  const tasks = [];
  if (p && p.mailboxId) tasks.push(refreshFolders(p.mailboxId));
  if (isVirtual()) tasks.push(reloadList());
  else if (isAllInbox()) {
    const inbox = p && p.mailboxId && wellKnown(p.mailboxId, 'inbox');
    if (!p || !p.folderId || (inbox && inbox.id === p.folderId)) tasks.push(reloadList({ ifChanged: true }));
  }
  else if (p && p.mailboxId === state.current.mailboxId && (!p.folderId || p.folderId === state.current.folderId)) tasks.push(reloadList({ ifChanged: !kanbanActive() }));
  refreshTodayCount();
  await Promise.all(tasks);
}

// ============================================================ Heute
/** Loads the "Heute" view: due mails of all accounts + first Kanban lane per account. */
async function loadToday() {
  let res;
  try { res = await call('list_today', {}, { silent: true }); } catch (e) { res = { due: [], todo: [] }; console.warn(e); }
  if (!isToday()) return;
  const seen = new Set();
  const items = [];
  const due = [...(res.due || [])].sort((a, b) => String(a.dueAt || '').localeCompare(String(b.dueAt || '')));
  for (const m of due) { if (seen.has(m.id)) continue; seen.add(m.id); items.push({ ...m, _section: 'Heute fällig', _due: true }); }
  const multi = (res.todo || []).length > 1;
  for (const t of res.todo || []) {
    const acc = state.accounts.find((a) => a.id === t.accountId);
    const label = multi && acc ? `${t.lane} · ${accountLabel(acc)}` : t.lane;
    for (const m of t.items || []) { if (seen.has(m.id)) continue; seen.add(m.id); items.push({ ...m, _section: label }); }
  }
  today.due = due;
  today.todo = res.todo || [];
  setTodayCount(items.length);
  list.items = items;
  list.total = items.length;
  list.unread = items.filter((m) => !m.isRead).length;
  list.canLoadOlder = false;
  const ids = new Set(items.map((m) => m.id));
  for (const id of [...list.selection]) if (!ids.has(id)) list.selection.delete(id);
  if (list.cursor && !ids.has(list.cursor)) list.cursor = null;
  renderList();
  onCountsChanged();
}

// ============================================================ Geteilter Posteingang
/** Inboxes of all mailboxes, merged in the chosen order. */
async function loadAllInbox({ ifChanged = false } = {}) {
  const parts = await Promise.all(mailboxes().map(async (mb) => {
    const inbox = wellKnown(mb.id, 'inbox');
    if (!inbox) return null;
    try {
      const res = await call('list_messages', {
        mailboxId: mb.id, folderId: inbox.id, sortBy: list.sortBy, sortDesc: list.sortDesc,
        unreadOnly: list.filter.unreadOnly, flaggedOnly: list.filter.flaggedOnly, category: null,
        text: list.text || null, offset: 0, limit: allInbox.limit,
      }, { silent: true });
      return { mb, res };
    } catch (e) { console.warn(e); return null; }
  }));
  if (!isAllInbox()) return;
  let items = [];
  let total = 0, unread = 0, more = false;
  for (const p of parts) {
    if (!p) continue;
    items.push(...(p.res.items || []).map((m) => ({ ...m, mailboxId: m.mailboxId || p.mb.id })));
    total += p.res.total || 0;
    unread += p.res.unread || 0;
    if ((p.res.items || []).length < (p.res.total || 0)) more = true;
  }
  items = withInFlight(items).sort(localComparator());
  allInbox.more = more;
  const same = ifChanged && list.items.length === items.length && JSON.stringify(list.items) === JSON.stringify(items);
  list.items = items;
  list.total = total;
  list.unread = unread;
  list.canLoadOlder = false;
  const ids = new Set(items.map((m) => m.id));
  for (const id of [...list.selection]) if (!ids.has(id)) list.selection.delete(id);
  if (list.cursor && !ids.has(list.cursor)) list.cursor = null;
  if (same) { paintListFooter(); renderListHead(); onCountsChanged(); return; }
  renderList();
  onCountsChanged();
}

// ============================================================ Delegiert
/** Loads the "Delegiert" view: open delegated tasks of all accounts, grouped by assignee. */
async function loadDelegations() {
  let res;
  try { res = await call('list_delegations', {}, { silent: true }); } catch (e) { res = []; console.warn(e); }
  if (!isDelegated()) return;
  delegations.items = res || [];
  if (delegations.person && !delegations.items.some((m) => delegateOf(m) === delegations.person)) delegations.person = null;
  // Grouped by person (alphabetical); within a person the backend order (due first) stays.
  const items = delegations.items
    .filter((m) => !delegations.person || delegateOf(m) === delegations.person)
    .map((m) => ({ ...m, _section: delegateName(m), _due: !!m.dueAt }))
    .map((m, i) => [m, i])
    .sort((a, b) => a[0]._section.localeCompare(b[0]._section, 'de') || a[1] - b[1])
    .map(([m]) => m);
  list.items = items;
  list.total = items.length;
  list.unread = items.filter((m) => !m.isRead).length;
  list.canLoadOlder = false;
  const ids = new Set(items.map((m) => m.id));
  for (const id of [...list.selection]) if (!ids.has(id)) list.selection.delete(id);
  if (list.cursor && !ids.has(list.cursor)) list.cursor = null;
  renderList();
  onCountsChanged();
}

function setPerson(addr) {
  delegations.person = addr;
  renderListHead();
  reloadList({ keepCount: false }).catch(reportError);
}

function setTodayCount(n) {
  if (today.count === n) return;
  today.count = n;
  renderFolderTree();
}

export function todayCount() { return today.count; }

/** Badge in the sidebar: due today + first-lane items (deduplicated). */
export const refreshTodayCount = debounce(async () => {
  if (!mailboxes().length) return;
  try {
    const res = await call('list_today', {}, { silent: true });
    const ids = new Set([...(res.due || []).map((m) => m.id), ...(res.todo || []).flatMap((t) => (t.items || []).map((m) => m.id))]);
    setTodayCount(ids.size);
  } catch { /* backend without list_today */ }
}, 400);

// ============================================================ recurrence
export async function setRecurrenceFor(ids, rule) {
  const mailboxId = mbOf(ids);
  localUpdate(ids, (m) => {
    m.recurrence = rule;
    m.categories = [...(m.categories || []).filter((c) => !isRecurrenceCategory(c)), ...(rule ? [recurrenceCategory(rule)] : [])];
  });
  renderList();
  await call('set_recurrence', { mailboxId, ids, recurrence: rule || null }, { silent: true });
  toast(rule ? `Wiederholung: ${recurrenceLabel(rule)}. Beim Archivieren wird die nächste Wiederholung eingeplant.` : 'Wiederholung entfernt.');
}

function recurrenceSubmenu() {
  const s = getSelection();
  const current = s.items.length && s.items.every((m) => recurrenceOf(m) === recurrenceOf(s.items[0])) ? recurrenceOf(s.items[0]) : undefined;
  return recurrenceMenuItems(current === undefined ? '__mixed__' : current, (k) => setRecurrenceFor(s.ids, k).catch(reportError));
}

// ============================================================ confetti helpers
function rowEl(id) {
  if (!id) return null;
  const sel = `[data-id="${CSS.escape(id)}"]`;
  return (kanbanActive() ? els.board.querySelector('.kb-card' + sel) : els.list.querySelector('.msg' + sel)) || null;
}

/** Big, calm celebration when the inbox of the current account is empty after an action. */
function checkInboxZero() {
  const f = currentFolder();
  if (!f || f.wellKnown !== 'inbox' || list.search || list.text) return;
  if (list.items.length === 0 && list.total === 0) celebrateEmptyInbox(els.mailview);
}

export function focusList() { if (kanbanActive()) board.focus(); else els.list.focus(); }

// ============================================================ Kanban lanes
/** Moves messages into `lane` (null = no lane); keeps all other categories. Undo via toast. */
export async function setLaneFor(ids, lane) {
  const mailboxId = mbOf(ids);
  const lanes = currentLanes();
  if (lane && !lanes.includes(lane)) { toast(`Die Lane „${lane}“ existiert nicht.`, 'error'); return; }
  const before = new Map();
  for (const id of ids) { const m = findItem(id); if (m) before.set(id, laneOf(m, lanes) || null); }
  const apply = (id, l) => localUpdate([id], (m) => {
    m.categories = [...(m.categories || []).filter((c) => !isLaneCategory(c) || !lanes.includes(laneName(c))), ...(l ? [laneCategory(l)] : [])];
  });
  for (const id of ids) apply(id, lane);
  renderList();
  if (currentDetail && ids.includes(currentDetail.id)) currentDetail.categories = (findItem(currentDetail.id) || currentDetail).categories;
  try {
    await call('set_lane', { mailboxId, ids, lane: lane || null }, { silent: true });
  } catch (e) {
    for (const [id, l] of before) apply(id, l);
    renderList();
    throw e;
  }
  const label = lane ? `„${lane}“` : '„Ohne Lane“';
  toast(ids.length === 1 ? `Nach ${label} verschoben.` : `${ids.length} Nachrichten nach ${label} verschoben.`, 'info', 5000, {
    action: { label: 'Rückgängig', onClick: async () => {
      const groups = new Map();
      for (const [id, l] of before) { const k = l || ''; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(id); }
      for (const [id, l] of before) apply(id, l);
      renderList();
      for (const [k, gids] of groups) await call('set_lane', { mailboxId, ids: gids, lane: k || null }, { silent: true });
    } },
  });
}

/** Keyboard 1–9: lane N of the current account. */
export async function setLaneByIndex(n) {
  const s = getSelection();
  if (!s.ids.length) return;
  const lanes = currentLanes();
  if (!lanes.length) { toast('Noch keine Kanban-Lanes – in den Einstellungen unter „Kanban“ anlegen.'); return; }
  const lane = lanes[n - 1];
  if (!lane) return;
  await setLaneFor(s.ids, lane);
}

export function laneMenuItems() {
  const s = getSelection();
  const lanes = currentLanes();
  return [
    ...lanes.map((l, i) => ({
      label: l, shortcut: i < 9 ? String(i + 1) : '', checked: s.items.length > 0 && s.items.every((m) => laneOf(m, lanes) === l),
      onClick: () => setLaneFor(s.ids, l), testid: 'lane-' + l,
    })),
    lanes.length ? { separator: true } : null,
    { label: 'Ohne Lane', disabled: !s.items.some((m) => laneOf(m, lanes)), onClick: () => setLaneFor(s.ids, null) },
    { label: 'Lanes bearbeiten…', icon: 'settings', onClick: () => hooks.openLaneSettings && hooks.openLaneSettings(currentAccount()) },
  ].filter(Boolean);
}

export async function onLanesChanged(accountId) {
  await loadLanes(accountId);
  if (accountId === currentAccount()) renderList();
}
