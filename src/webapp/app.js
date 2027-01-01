const { Terminal } = require('@xterm/xterm');
const { FitAddon } = require('@xterm/addon-fit');
const { ClipboardAddon } = require('@xterm/addon-clipboard');
const { liveCountForView, mobileSessionsForView } = require('./mobile-session-model');
const { sessionMatchesQuery } = require('../shared/session-model');
const {
  NAMED_KEYS,
  MODIFIERS,
  comboSequence,
  comboLabel,
  describeSequence,
  normalizeComboKey,
  normalizeQuickKeyEntry,
} = require('../shared/quick-key');
const { createSpring, createVelocityTracker, project, rubberband } = require('../shared/spring');
const { pathReference } = require('../shared/terminal-path');
const { createSpeedMeter, fractionOf, secondsLeft, summarizeUploads } = require('./upload-progress');
const { t, applyStaticI18n, setLocale, getLocale, detectLocale } = require('./i18n');

const LIST_REFRESH_MS = 15000;
const PING_INTERVAL_MS = 25000;
const THEME_KEY = 'tmux-desk-web-theme';
const LANG_KEY = 'tmux-desk-web-lang'; // 'zh' | 'en'; unset = follow system
const CUSTOM_KEYS_KEY = 'tmux-desk-web-custom-keys'; // legacy text-only keys, migrated on first load
const QUICKKEYS_KEY = 'tmux-desk-web-quickkeys';
const BALL_KEY = 'tmux-desk-web-ball';

// Preset keys the user can add to the quick bar. `ctrl` is the sticky-Ctrl
// toggle; the rest send a fixed escape/control sequence.
const PRESET_KEYS = {
  esc: { label: 'Esc', seq: '\x1b' },
  tab: { label: 'Tab', seq: '\t' },
  enter: { label: '⏎', seq: '\r' },
  backspace: { label: '⌫', seq: '\x7f' },
  ctrl: { label: 'Ctrl', ctrl: true },
  prefix: { label: '⌃B', seq: '\x02' },
  'ctrl-c': { label: '⌃C', seq: '\x03' },
  'ctrl-d': { label: '⌃D', seq: '\x04' },
  'ctrl-z': { label: '⌃Z', seq: '\x1a' },
  'ctrl-l': { label: '⌃L', seq: '\x0c' },
  'ctrl-r': { label: '⌃R', seq: '\x12' },
  'ctrl-u': { label: '⌃U', seq: '\x15' },
  'ctrl-a': { label: '⌃A', seq: '\x01' },
  'ctrl-e': { label: '⌃E', seq: '\x05' },
  up: { label: '↑', seq: '\x1b[A' },
  down: { label: '↓', seq: '\x1b[B' },
  left: { label: '←', seq: '\x1b[D' },
  right: { label: '→', seq: '\x1b[C' },
};

const DEFAULT_QUICKKEYS = [
  { type: 'preset', id: 'esc' },
  { type: 'preset', id: 'up' },
  { type: 'preset', id: 'ctrl-c' },
  { type: 'preset', id: 'enter' },
  { type: 'preset', id: 'left' },
  { type: 'preset', id: 'down' },
  { type: 'preset', id: 'right' },
  { type: 'text', label: '/btw', text: '/btw', enter: true },
  { type: 'text', label: '/usage', text: '/usage', enter: true },
  { type: 'text', label: '/new', text: '/new', enter: true },
  { type: 'text', label: '/resume', text: '/resume', enter: true },
  { type: 'text', label: '/context', text: '/context', enter: true },
  { type: 'preset', id: 'backspace' },
];
const THEME_META_COLORS = { light: '#f2f4f7', dark: '#15191d' };
const TOUCH_SCROLL_SLOP = 8;
const TERMINAL_THEMES = {
  light: {
    background: '#fbfbfc', foreground: '#20242c', cursor: '#1769e0', cursorAccent: '#ffffff',
    selectionBackground: '#b9d4ff99', black: '#20242c', red: '#c9343f', green: '#177245',
    yellow: '#8a6200', blue: '#1769e0', magenta: '#8750ad', cyan: '#087f8c', white: '#e8ebef',
    brightBlack: '#6f7785', brightRed: '#d84b56', brightGreen: '#268657', brightYellow: '#a77700',
    brightBlue: '#3281ee', brightMagenta: '#9b67be', brightCyan: '#1594a1', brightWhite: '#ffffff',
  },
  dark: {
    background: '#111318', foreground: '#d8dde7', cursor: '#8bb8ff', cursorAccent: '#111318',
    selectionBackground: '#31588a99', black: '#20242d', red: '#f06a74', green: '#68d391',
    yellow: '#e7b75d', blue: '#74a9f5', magenta: '#c495e8', cyan: '#67c6d2', white: '#d8dde7',
    brightBlack: '#727b8c', brightRed: '#ff7c86', brightGreen: '#7ae3a3', brightYellow: '#f4c76f',
    brightBlue: '#8bb8ff', brightMagenta: '#d5a8f3', brightCyan: '#7dd8e3', brightWhite: '#ffffff',
  },
};

const state = {
  token: '',
  share: '',
  currentView: 'list',
  sessions: [],
  preferences: { tags: [], favorites: [], sessionTags: {}, tabOrders: {} },
  listView: { kind: 'all' },
  // Host filter: null = every host, 'local' = 本机, or a relayed source id.
  hostFilter: null,
  // Search box text. Narrows the list within the active host/view filters; the
  // chip counts stay totals, as the desktop sidebar's do.
  query: '',
  currentSession: null,
  grouped: null,
  windows: [],
  ws: null,
  wsSessionId: null,
  // The server has attached us: input sent now reaches the pane. An open socket
  // alone doesn't mean that yet.
  wsReady: false,
  pingTimer: null,
  reconnectAttempts: 0,
  reconnectTimer: null,
  listRefreshTimer: null,
  ctrlActive: false,
  manualClose: false,
  theme: 'light',
  term: null,
  fitAddon: null,
  termTextarea: null,
  keyboardActive: false,
  relockTimer: null,
  composing: false,
  quickKeys: [],
  // In-progress custom combo in the editor sheet (modifiers + one key).
  comboDraft: { key: '', ctrl: false, alt: false, shift: false, meta: false },
  // Non-null when the open session lives on a relayed remote host: its quick-key
  // bar overrides the local one for display/sending, and is read-only here.
  remoteQuickKeys: null,
  panelOpen: false,
  // Session files sheet. path/parent come from the host, which confines them to
  // the session's own pane directories; token drops answers from stale loads.
  files: {
    sessionId: null, path: null, parent: null, entries: [], error: null,
    loading: false, selected: null, token: 0, uploadDir: null,
  },
};

const el = (id) => document.getElementById(id);

function getToken() {
  return new URLSearchParams(window.location.search).get('token') || '';
}

function getShare() {
  return new URLSearchParams(window.location.search).get('share') || '';
}

function applySharedSessionMode() {
  const shared = Boolean(state.share);
  document.documentElement.dataset.sharedSession = String(shared);
  document.querySelectorAll('.shared-mode-badge').forEach((badge) => { badge.hidden = !shared; });
  el('workspace-filters').hidden = shared;
  if (el('host-filters')) el('host-filters').hidden = shared;
  // A share link carries exactly one session; there is nothing to search.
  el('list-search').hidden = shared;
  el('back-btn').hidden = shared;
  if (shared) closeSessionTagsModal();
}

function apiUrl(path, params = {}) {
  const url = new URL(path, window.location.origin);
  if (state.share) url.searchParams.set('share', state.share);
  else if (state.token) url.searchParams.set('token', state.token);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}

async function fetchJson(url, options) {
  const response = await fetch(url, options);
  let body;
  try {
    body = await response.json();
  } catch {
    throw new Error(t('error.badResponse'));
  }
  if (!response.ok || !body.ok) throw new Error(body.error || t('error.requestFailed'));
  return body;
}

function showToast(message) {
  const toast = el('toast');
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => { toast.hidden = true; }, 2500);
}

function showView(name) {
  state.currentView = name;
  el('view-list').hidden = name !== 'list';
  el('view-terminal').hidden = name !== 'terminal';
  // The floating quick bar shows over a live terminal on every client. On
  // desktop the on-screen-keyboard button is hidden (see setupKeyboardGate) and
  // the textarea stays editable, but the quick-key / copy actions are still
  // useful — e.g. one-tap /usage, /new — so the ball is no longer desktop-gated.
  const ball = el('quickball');
  if (ball) ball.hidden = name !== 'terminal';
  if (name !== 'terminal') closeQuickPanel();
  placeUploadTray();
}

function storedTheme() {
  try {
    const value = localStorage.getItem(THEME_KEY);
    return value === 'dark' || value === 'light' ? value : 'light';
  } catch {
    return 'light';
  }
}

function applyTheme(theme) {
  state.theme = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = state.theme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_META_COLORS[state.theme]);
  const icon = state.theme === 'dark' ? '☀︎' : '☾';
  document.querySelectorAll('.theme-btn').forEach((button) => { button.textContent = icon; });
  if (state.term) state.term.options.theme = TERMINAL_THEMES[state.theme];
  try { localStorage.setItem(THEME_KEY, state.theme); } catch {}
}

function toggleTheme() {
  applyTheme(state.theme === 'dark' ? 'light' : 'dark');
}

// Language: default follows the system; a manual pick is remembered per device.
function storedLanguage() {
  try {
    const value = localStorage.getItem(LANG_KEY);
    return value === 'zh' || value === 'en' ? value : null;
  } catch {
    return null;
  }
}

function applyStoredLanguage() {
  setLocale(storedLanguage() || detectLocale());
  updateLangButton();
}

function updateLangButton() {
  const button = document.getElementById('lang-btn');
  if (!button) return;
  // Show the current language; tapping switches to the other.
  button.textContent = getLocale() === 'zh' ? '中' : 'EN';
  button.setAttribute('aria-label', getLocale() === 'zh' ? '切换到英文' : 'Switch to Chinese');
}

function toggleLanguage() {
  const next = getLocale() === 'zh' ? 'en' : 'zh';
  try { localStorage.setItem(LANG_KEY, next); } catch { /* private mode */ }
  setLocale(next);
  relocalize();
}

// Re-apply every translated string after a language change, without reloading.
function relocalize() {
  applyStaticI18n();
  updateLangButton();
  renderHostFilters();
  renderWorkspaceFilters();
  if (state.currentView === 'list' && state.sessions.length) {
    setListState({ loading: false, error: null, sessions: currentListSessions() });
  }
  renderQuickKeys();
  if (!el('files-modal').hidden) renderFilesList();
  repaintAllUploads();
  if (!el('quickedit-modal').hidden) {
    renderQuickPresets();
    renderQuickComboBuilder({ rebuild: true });
    renderQuickCurrent();
  }
  syncFullscreenButton();
}

function normalizePreferenceProjection(value) {
  const preferences = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return {
    tags: Array.isArray(preferences.tags) ? preferences.tags.filter((tag) => (
      tag && typeof tag.id === 'string' && typeof tag.name === 'string' && typeof tag.color === 'string'
    )) : [],
    favorites: Array.isArray(preferences.favorites)
      ? preferences.favorites.filter((name) => typeof name === 'string')
      : [],
    sessionTags: preferences.sessionTags
      && typeof preferences.sessionTags === 'object'
      && !Array.isArray(preferences.sessionTags)
      ? preferences.sessionTags
      : {},
    tabOrders: preferences.tabOrders
      && typeof preferences.tabOrders === 'object'
      && !Array.isArray(preferences.tabOrders)
      ? preferences.tabOrders
      : {},
    webQuickKeys: Array.isArray(preferences.webQuickKeys) ? preferences.webQuickKeys : [],
  };
}

function sameListView(left, right) {
  return left?.kind === right?.kind && left?.tagId === right?.tagId;
}

function ensureListView() {
  if (state.listView.kind !== 'tag') return;
  if (!state.preferences.tags.some((tag) => tag.id === state.listView.tagId)) {
    state.listView = { kind: 'all' };
  }
}

// Sessions on the host the user filtered to (null = every host). Local sessions
// carry no `source`; relayed remote sessions carry `source.id`.
function sessionsOnHost(sessions, hostKey) {
  if (hostKey === null || hostKey === undefined) return sessions;
  if (hostKey === 'local') return sessions.filter((s) => !(s && s.source && s.source.id));
  return sessions.filter((s) => s && s.source && s.source.id === hostKey);
}

function hostFilteredSessions() {
  return sessionsOnHost(state.sessions, state.hostFilter);
}

// Distinct hosts present in the current aggregated session list.
function availableHosts() {
  const remotes = [];
  const seen = new Set();
  let hasLocal = false;
  for (const session of state.sessions) {
    if (session && session.source && session.source.id) {
      if (!seen.has(session.source.id)) {
        seen.add(session.source.id);
        remotes.push({ id: session.source.id, label: (session.source.label && String(session.source.label)) || session.source.id });
      }
    } else if (session && typeof session.name === 'string') {
      hasLocal = true;
    }
  }
  return { hasLocal, remotes };
}

// Drop a stale host filter (host disconnected / no longer relaying) back to all.
function ensureHostFilter() {
  if (state.hostFilter === null) return;
  const { hasLocal, remotes } = availableHosts();
  if (state.hostFilter === 'local') {
    if (!hasLocal) state.hostFilter = null;
    return;
  }
  if (!remotes.some((host) => host.id === state.hostFilter)) state.hostFilter = null;
}

function currentListSessions() {
  return mobileSessionsForView(hostFilteredSessions(), state.preferences, state.listView)
    .filter((session) => sessionMatchesQuery(session, state.query));
}

function setSearchQuery(value) {
  state.query = String(value ?? '');
  const input = el('session-search');
  if (input.value !== state.query) input.value = state.query;
  el('session-search-clear').hidden = !state.query;
  setListState({ loading: false, error: null, sessions: currentListSessions() });
}

function setupSessionSearch() {
  const input = el('session-search');
  input.addEventListener('input', () => setSearchQuery(input.value));
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      // First Escape clears, second one leaves the field.
      event.preventDefault();
      if (input.value) setSearchQuery('');
      else input.blur();
    } else if (event.key === 'Enter') {
      // The phone keyboard's "Search" key: the list is already filtered live,
      // so this just puts the keyboard away to reveal the results.
      event.preventDefault();
      input.blur();
    }
  });
  bindTap(el('session-search-clear'), () => {
    setSearchQuery('');
    input.focus();
  });
  // "/" jumps to the box from anywhere on the list (desktop browsers), the
  // way most web lists do — ⌘F/Ctrl+F stays the browser's own find.
  document.addEventListener('keydown', (event) => {
    if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return;
    if (state.currentView !== 'list' || state.share) return;
    const target = event.target;
    if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
    event.preventDefault();
    input.focus();
    input.select();
  });
}

function sessionsForShare(sessions) {
  if (!state.share) return sessions;
  return sessions.filter(Boolean).slice(0, 1);
}

function currentListLabel() {
  if (state.listView.kind === 'favorites') return t('filter.favorites');
  if (state.listView.kind === 'tag') {
    return state.preferences.tags.find((tag) => tag.id === state.listView.tagId)?.name || 'Tag';
  }
  return t('filter.all');
}

function startOfDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

function formatRelativeTime(epochSeconds) {
  if (!epochSeconds) return '';
  const now = new Date();
  const then = new Date(epochSeconds * 1000);
  const diffSec = Math.max(0, Math.floor((now.getTime() - then.getTime()) / 1000));
  if (diffSec < 60) return t('time.justNow');
  if (diffSec < 3600) return t('time.minutesAgo', { n: Math.floor(diffSec / 60) });
  if (diffSec < 86400) return t('time.hoursAgo', { n: Math.floor(diffSec / 3600) });
  const dayDiff = Math.round((startOfDay(now) - startOfDay(then)) / 86400000);
  if (dayDiff <= 1) return t('time.yesterday');
  if (dayDiff < 7) return t('time.daysAgo', { n: dayDiff });
  const mm = String(then.getMonth() + 1).padStart(2, '0');
  const dd = String(then.getDate()).padStart(2, '0');
  return `${mm}-${dd}`;
}

function setListState({ loading = false, error = null, sessions = null }) {
  el('list-loading').hidden = !loading;
  el('list-error').hidden = error === null;
  if (error !== null) el('list-error-text').textContent = error;
  el('list-empty').hidden = sessions === null || sessions.length > 0;
  if (sessions !== null) {
    const emptyText = el('list-empty').querySelector('p');
    emptyText.textContent = state.share
      ? t('list.emptyShared')
      : state.query.trim()
        ? t('list.noMatch', { query: state.query.trim() })
      : state.listView.kind === 'all'
        ? t('list.emptyAll')
        : t('list.emptyFiltered', { label: currentListLabel() });
    renderSessionList(sessions);
  }
}

function createWorkspaceFilter(view, label, count, tag = null) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `workspace-filter${sameListView(view, state.listView) ? ' active' : ''}`;
  button.setAttribute('aria-pressed', String(sameListView(view, state.listView)));
  button.title = t('filter.titleCount', { label, count });
  if (tag) {
    button.dataset.tagColor = tag.color;
    const dot = document.createElement('span');
    dot.className = 'tag-color-dot';
    dot.setAttribute('aria-hidden', 'true');
    button.appendChild(dot);
  }
  const text = document.createElement('span');
  text.className = 'workspace-filter-label';
  text.textContent = label;
  const badge = document.createElement('span');
  badge.className = 'workspace-filter-count';
  badge.textContent = String(count);
  button.append(text, badge);
  button.addEventListener('click', () => {
    state.listView = view;
    renderWorkspaceFilters();
    setListState({ loading: false, error: null, sessions: currentListSessions() });
  });
  return button;
}

function renderWorkspaceFilters() {
  ensureListView();
  const filters = el('workspace-filters');
  if (state.share) {
    filters.replaceChildren();
    filters.hidden = true;
    return;
  }
  filters.hidden = false;
  const views = [
    { view: { kind: 'all' }, label: t('filter.all') },
    { view: { kind: 'favorites' }, label: t('filter.favorites') },
    ...state.preferences.tags.map((tag) => ({
      view: { kind: 'tag', tagId: tag.id },
      label: tag.name,
      tag,
    })),
  ];
  filters.replaceChildren(...views.map(({ view, label, tag }) => createWorkspaceFilter(
    view,
    label,
    liveCountForView(hostFilteredSessions(), state.preferences, view),
    tag,
  )));
  filters.querySelector('.workspace-filter.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function createHostFilter(hostKey, label, count) {
  const active = state.hostFilter === hostKey;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `workspace-filter${active ? ' active' : ''}`;
  button.setAttribute('aria-pressed', String(active));
  button.title = t('filter.titleCount', { label, count });
  const text = document.createElement('span');
  text.className = 'workspace-filter-label';
  text.textContent = label;
  const badge = document.createElement('span');
  badge.className = 'workspace-filter-count';
  badge.textContent = String(count);
  button.append(text, badge);
  button.addEventListener('click', () => {
    state.hostFilter = hostKey;
    renderHostFilters();
    ensureListView();
    renderWorkspaceFilters();
    setListState({ loading: false, error: null, sessions: currentListSessions() });
  });
  return button;
}

// Host filter row (above the all/favorites/tag filters). Only shown when the
// aggregated list actually spans more than one host — mirrors the desktop
// source switcher, but as a touch-friendly chip row.
function renderHostFilters() {
  const nav = el('host-filters');
  if (!nav) return;
  ensureHostFilter();
  const { hasLocal, remotes } = availableHosts();
  const distinctHostCount = (hasLocal ? 1 : 0) + remotes.length;
  if (state.share || distinctHostCount < 2) {
    nav.replaceChildren();
    nav.hidden = true;
    return;
  }
  nav.hidden = false;
  const prefs = state.preferences;
  const countOn = (hostKey) => mobileSessionsForView(sessionsOnHost(state.sessions, hostKey), prefs, { kind: 'all' }).length;
  const chips = [createHostFilter(null, t('host.all'), countOn(null))];
  if (hasLocal) chips.push(createHostFilter('local', t('host.local'), countOn('local')));
  for (const host of remotes) chips.push(createHostFilter(host.id, host.label, countOn(host.id)));
  nav.replaceChildren(...chips);
  nav.querySelector('.workspace-filter.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function tagsForSession(sessionName) {
  const ids = Array.isArray(state.preferences.sessionTags[sessionName])
    ? state.preferences.sessionTags[sessionName]
    : [];
  const selected = new Set(ids);
  return state.preferences.tags.filter((tag) => selected.has(tag.id));
}

function renderSessionList(sessions) {
  const list = el('session-list');
  list.innerHTML = '';
  for (const session of sessions) {
    const li = document.createElement('li');
    li.className = 'session-card';

    const head = document.createElement('div');
    head.className = 'session-card-head';
    const dot = document.createElement('span');
    dot.className = `status-dot${session.attached ? ' attached' : ''}`;
    const name = document.createElement('span');
    name.className = 'session-name';
    name.textContent = session.name || session.id;
    // Which host this session lives on: local sessions show 本机, relayed remote
    // sessions show the alias configured for that remote connection.
    const host = document.createElement('span');
    host.className = `session-host${session.source ? ' remote' : ''}`;
    host.textContent = session.source && session.source.label ? session.source.label : t('list.localHost');
    head.append(name, host, dot);

    const sub = document.createElement('div');
    sub.className = 'session-sub';
    sub.textContent = t('list.sessionSub', {
      windows: session.windows ?? 0,
      panes: session.paneCount ?? 0,
      cmd: session.activeCommand || '-',
    });

    const meta = document.createElement('div');
    meta.className = 'session-meta';
    meta.textContent = [session.path || '', formatRelativeTime(session.activity)].filter(Boolean).join(' · ');

    li.append(head, sub, meta);
    if (!state.share) {
      const footer = document.createElement('div');
      footer.className = 'session-card-footer';
      const tagList = document.createElement('div');
      tagList.className = 'session-tags';
      tagList.setAttribute('aria-label', t('list.tagsAssociatedAria'));
      for (const tag of tagsForSession(session.name)) {
        const pill = document.createElement('span');
        pill.className = 'session-tag-pill';
        pill.dataset.tagColor = tag.color;
        pill.textContent = tag.name;
        pill.title = tag.name;
        tagList.appendChild(pill);
      }
      const manageTags = document.createElement('button');
      manageTags.type = 'button';
      manageTags.className = 'session-tag-button';
      manageTags.textContent = 'Tag';
      manageTags.setAttribute('aria-label', t('list.manageTagsAria', { name: session.name }));
      manageTags.addEventListener('click', (event) => {
        event.stopPropagation();
        openSessionTagsModal(session);
      });
      footer.append(tagList, manageTags);
      li.appendChild(footer);
    }
    li.addEventListener('click', () => openSession(session));
    li.tabIndex = 0;
    li.setAttribute('role', 'button');
    li.addEventListener('keydown', (event) => {
      if (event.target !== li) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openSession(session);
      }
    });
    list.appendChild(li);
  }
}

async function loadSessions() {
  setListState({ loading: true, error: null });
  try {
    const body = await fetchJson(apiUrl('/api/sessions'));
    const sessions = Array.isArray(body.sessions) ? body.sessions : [];
    state.sessions = sessionsForShare(sessions);
    state.preferences = normalizePreferenceProjection(body.preferences);
    applyServerQuickKeys(state.preferences.webQuickKeys);
    ensureListView();
    renderHostFilters();
    renderWorkspaceFilters();
    setListState({ loading: false, error: null, sessions: currentListSessions() });
    if (state.share && state.currentView === 'list' && state.sessions.length === 1) {
      openSession(state.sessions[0]);
    }
  } catch (err) {
    setListState({ loading: false, error: err.message || t('error.loadFailed') });
  }
}

function closeSessionTagsModal() {
  const modal = el('session-tags-modal');
  modal.hidden = true;
  el('session-tags-form').removeAttribute('data-session-name');
}

function openSessionTagsModal(session) {
  if (state.share) return;
  const form = el('session-tags-form');
  const list = el('session-tags-list');
  const selectedIds = new Set(Array.isArray(state.preferences.sessionTags[session.name])
    ? state.preferences.sessionTags[session.name]
    : []);
  form.dataset.sessionName = session.name;
  el('session-tags-message').textContent = session.name;
  list.replaceChildren();
  for (const tag of state.preferences.tags) {
    const row = document.createElement('label');
    row.className = 'tag-check-row';
    row.dataset.tagColor = tag.color;
    const dot = document.createElement('span');
    dot.className = 'tag-color-dot';
    dot.setAttribute('aria-hidden', 'true');
    const name = document.createElement('span');
    name.textContent = tag.name;
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.name = 'tagId';
    checkbox.value = tag.id;
    checkbox.checked = selectedIds.has(tag.id);
    row.append(dot, name, checkbox);
    list.appendChild(row);
  }
  if (!state.preferences.tags.length) {
    const empty = document.createElement('p');
    empty.className = 'tag-check-empty';
    empty.textContent = t('sheet.noTagsHint');
    list.appendChild(empty);
  }
  el('session-tags-save').disabled = !state.preferences.tags.length;
  el('session-tags-modal').hidden = false;
  requestAnimationFrame(() => list.querySelector('input')?.focus());
}

async function saveSessionTags(event) {
  event.preventDefault();
  const form = el('session-tags-form');
  const sessionName = form.dataset.sessionName;
  if (!sessionName) return;
  const saveButton = el('session-tags-save');
  const checkedTagIds = [...form.querySelectorAll('input[name="tagId"]:checked')]
    .map((input) => input.value);
  saveButton.disabled = true;
  saveButton.textContent = t('common.saving');
  try {
    const body = await fetchJson(apiUrl('/api/session-tags'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionName, tagIds: checkedTagIds }),
    });
    state.preferences = normalizePreferenceProjection(body.preferences);
    ensureListView();
    renderHostFilters();
    renderWorkspaceFilters();
    setListState({ loading: false, error: null, sessions: currentListSessions() });
    closeSessionTagsModal();
    showToast(t('toast.tagSaved'));
  } catch (error) {
    showToast(error.message || t('toast.tagSaveFailed'));
  } finally {
    saveButton.textContent = t('common.save');
    saveButton.disabled = !state.preferences.tags.length;
  }
}

function startListAutoRefresh() {
  clearInterval(state.listRefreshTimer);
  state.listRefreshTimer = setInterval(() => {
    if (state.currentView === 'list' && document.visibilityState === 'visible') loadSessions();
  }, LIST_REFRESH_MS);
}

function ensureTerminalCreated() {
  if (state.term) return;
  const term = new Terminal({
    fontSize: 13,
    fontFamily: '"Tmux Desk Mono", Menlo, Monaco, monospace',
    cursorBlink: true,
    scrollback: 3000,
    theme: TERMINAL_THEMES[state.theme],
  });
  const fitAddon = new FitAddon();
  term.loadAddon(fitAddon);
  // Lets tmux's OSC52 (set-clipboard external + the "clipboard" terminal
  // feature TerminalManager.attach() now requests) reach the phone's system
  // clipboard — xterm.js otherwise ignores OSC52 entirely. tmux sends the
  // OSC52 selection parameter as an EMPTY string, which the addon's default
  // provider drops (it only acts on "c"), so accept both here.
  term.loadAddon(new ClipboardAddon(undefined, {
    async readText(selection) {
      if (selection !== 'c' && selection !== '') return '';
      return navigator.clipboard.readText();
    },
    async writeText(selection, text) {
      if (selection !== 'c' && selection !== '' && selection !== 'p' && selection !== 's') return;
      return navigator.clipboard.writeText(text);
    },
  }));
  term.open(el('terminal-container'));
  term.onData((data) => handleTerminalInput(data));
  state.term = term;
  state.fitAddon = fitAddon;
  setupKeyboardGate();
}

// iOS only shows the on-screen keyboard for a focus() call when the focused
// field is actually editable at that moment — readonly + inputmode="none"
// together suppress it (inputmode alone isn't reliably honored on older
// Safari) while still letting a physical/Bluetooth keyboard reach xterm via
// keydown, and without touching the input path used by the toolbar keys
// (those call sendWsInput() directly over the websocket, never through this
// textarea). Toggled explicitly via the keyboard-btn toolbar button.
// Whether this client has a precise pointer (mouse / trackpad). Desktop browsers
// — including touchscreen laptops — report a fine pointer; phones/tablets do not.
// The soft-keyboard gate below only makes sense where there IS an on-screen
// keyboard to suppress; on desktop it must never engage, because setting the
// xterm textarea readonly kills IME composition (Latin keys still reach xterm via
// keydown, so ASCII works while Chinese input appears "disabled").
function hasFinePointer() {
  return !!(window.matchMedia && window.matchMedia('(any-pointer: fine)').matches);
}

function setupKeyboardGate() {
  const textarea = state.term?.element?.querySelector('.xterm-helper-textarea');
  if (!textarea) return;
  state.termTextarea = textarea;
  // Desktop: keep the textarea permanently editable so IME composition works.
  // Skip the lock and the blur-relock listener entirely, and hide the "键盘"
  // quick-bar button — it only exists to raise the on-screen keyboard, which
  // desktop browsers don't have.
  if (hasFinePointer()) {
    unlockKeyboard();
    el('keyboard-btn')?.setAttribute('hidden', '');
    return;
  }
  lockKeyboard();
  textarea.addEventListener('blur', onTextareaBlur);
  textarea.addEventListener('focus', () => { clearTimeout(state.relockTimer); });
  // While an IME composition is active, never re-lock — locking sets the
  // textarea readonly, which drops the committed text (notably Chinese
  // full-width punctuation on iOS/iPadOS).
  textarea.addEventListener('compositionstart', () => { state.composing = true; clearTimeout(state.relockTimer); });
  textarea.addEventListener('compositionend', () => { state.composing = false; });
}

function onTextareaBlur() {
  // The Chinese IME's punctuation panel briefly blurs the textarea; re-locking
  // it synchronously swallows the punctuation. Defer the re-lock and skip it if
  // focus (or a composition) has come back by then.
  clearTimeout(state.relockTimer);
  state.relockTimer = setTimeout(() => {
    if (!state.composing && document.activeElement !== state.termTextarea) lockKeyboard();
  }, 500);
}

function lockKeyboard() {
  const textarea = state.termTextarea;
  if (!textarea) return;
  clearTimeout(state.relockTimer);
  textarea.setAttribute('readonly', 'readonly');
  textarea.setAttribute('inputmode', 'none');
  state.keyboardActive = false;
  el('keyboard-btn')?.classList.remove('active');
}

function unlockKeyboard() {
  const textarea = state.termTextarea;
  if (!textarea) return;
  clearTimeout(state.relockTimer);
  textarea.removeAttribute('readonly');
  textarea.removeAttribute('inputmode');
  state.keyboardActive = true;
  el('keyboard-btn')?.classList.add('active');
}

function toggleKeyboard() {
  const textarea = state.termTextarea;
  if (!state.term || !textarea) return;
  // On desktop the textarea stays editable (see setupKeyboardGate); locking it
  // would kill IME, so the button just (re)focuses the terminal.
  if (hasFinePointer()) {
    unlockKeyboard();
    try { textarea.focus({ preventScroll: true }); } catch { textarea.focus(); }
    return;
  }
  if (state.keyboardActive) {
    textarea.blur();
    lockKeyboard();
  } else {
    unlockKeyboard();
    // Focus the real IME textarea synchronously inside the tap gesture: iOS only
    // raises the keyboard for a focus() made editable in the same user gesture,
    // and term.focus() is frequently a no-op there (the "needs 3 taps" bug).
    try { textarea.focus({ preventScroll: true }); } catch { textarea.focus(); }
  }
}

function handleTerminalInput(data) {
  if (state.ctrlActive && data.length === 1 && /[a-zA-Z]/.test(data)) {
    const code = data.toUpperCase().charCodeAt(0) & 31;
    sendWsInput(String.fromCharCode(code));
    setCtrlActive(false);
    return;
  }
  sendWsInput(data);
}

function setCtrlActive(active) {
  state.ctrlActive = active;
  document.querySelectorAll('.qk-ctrl').forEach((button) => button.classList.toggle('active', active));
}

// xterm.js has no native long-press text selection on touch, and tmux runs
// with mouse mode on globally so touches drive tmux's own mouse tracking
// instead of producing a local xterm selection. This dumps the visible
// scrollback into a plain <pre> the OS can natively select/copy from.
const COPY_OVERLAY_MAX_LINES = 2000;

function getTerminalBufferText(term, maxLines = COPY_OVERLAY_MAX_LINES) {
  const buffer = term?.buffer?.active;
  if (!buffer) return '';
  const total = buffer.length;
  const start = Math.max(0, total - maxLines);
  const lines = [];
  for (let y = start; y < total; y += 1) {
    const line = buffer.getLine(y);
    if (!line) continue;
    lines.push(line.translateToString(true));
  }
  return lines.join('\n').replace(/\s+$/, '');
}

function openCopyOverlay() {
  if (!state.term) return;
  el('copy-modal-text').textContent = getTerminalBufferText(state.term);
  el('copy-modal').hidden = false;
}

function closeCopyOverlay() {
  el('copy-modal').hidden = true;
}

async function copyOverlayText() {
  const pre = el('copy-modal-text');
  const text = pre.textContent || '';
  try {
    await navigator.clipboard.writeText(text);
    showToast(t('toast.copied'));
  } catch {
    // Clipboard API unavailable/denied: select the text so the user can
    // still copy it manually (long-press → 拷贝 on iOS/Android).
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(pre);
    selection.removeAllRanges();
    selection.addRange(range);
    showToast(t('toast.copyManual'));
  }
}

function sendWsJson(payload) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(payload));
}

function sendWsInput(data) {
  sendWsJson({ type: 'input', data });
}

// Ask the server to emit a focus-in report on our tmux client (see the
// 'focus' handler in web-server.js). Safe to call any time; no-op when the
// socket is down or we're not on the terminal view.
function notifyClientFocus() {
  if (state.currentView !== 'terminal') return;
  sendWsJson({ type: 'focus' });
}

function fitAndNotify() {
  if (state.currentView !== 'terminal' || !state.term) return;
  try {
    state.fitAddon.fit();
    sendWsJson({ type: 'resize', cols: state.term.cols, rows: state.term.rows });
  } catch {}
}

function wsUrlFor(sessionId) {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const cols = state.term ? state.term.cols : 80;
  const rows = state.term ? state.term.rows : 24;
  const params = new URLSearchParams({
    session: sessionId,
    cols: String(cols),
    rows: String(rows),
  });
  if (state.share) params.set('share', state.share);
  else if (state.token) params.set('token', state.token);
  return `${protocol}//${window.location.host}/ws?${params.toString()}`;
}

const RECONNECT_MAX = 10;

// Growing backoff, capped at 30s: 1s, 2s, 4s, 8s, 16s, then 30s.
function reconnectDelay(attempt) {
  return Math.min(1000 * 2 ** (attempt - 1), 30000);
}

// Public entry: (re)connect fresh, resetting the auto-reconnect counter.
function connectWebSocket(sessionId) {
  state.reconnectAttempts = 0;
  clearTimeout(state.reconnectTimer);
  openSocket(sessionId);
}

function openSocket(sessionId) {
  clearInterval(state.pingTimer);
  if (state.ws) {
    state.manualClose = true;
    state.ws.close();
  }
  state.manualClose = false;
  state.wsReady = false;
  state.wsSessionId = sessionId;
  hideDisconnectBanner();
  const ws = new WebSocket(wsUrlFor(sessionId));
  state.ws = ws;

  ws.onopen = () => {
    state.reconnectAttempts = 0;
    clearTimeout(state.reconnectTimer);
    hideDisconnectBanner();
    state.pingTimer = setInterval(() => sendWsJson({ type: 'ping' }), PING_INTERVAL_MS);
  };
  ws.onmessage = (event) => handleWsMessage(event);
  ws.onclose = () => {
    // A replaced socket closes late; it must not mark its successor as down.
    if (state.ws === ws) {
      state.wsReady = false;
      scheduleUploadsPaint();
    }
    clearInterval(state.pingTimer);
    if (!state.manualClose && state.currentView === 'terminal' && state.wsSessionId === sessionId) {
      scheduleReconnect(sessionId);
    }
  };
  ws.onerror = () => {};
}

// Auto-reconnect on an unexpected drop: retry with growing
// delay up to RECONNECT_MAX times, surfacing progress; only after all attempts
// fail do we fall back to a manual "重连" button.
function scheduleReconnect(sessionId) {
  state.reconnectAttempts += 1;
  if (state.reconnectAttempts > RECONNECT_MAX) {
    showDisconnectBanner({ reconnecting: false });
    return;
  }
  showDisconnectBanner({ reconnecting: true, attempt: state.reconnectAttempts });
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = setTimeout(() => {
    if (state.manualClose || state.currentView !== 'terminal' || state.wsSessionId !== sessionId) return;
    openSocket(sessionId);
  }, reconnectDelay(state.reconnectAttempts));
}

function handleWsMessage(event) {
  let msg;
  try {
    msg = JSON.parse(event.data);
  } catch {
    return;
  }
  switch (msg.type) {
    case 'ready':
      state.grouped = msg.grouped;
      state.wsReady = true;
      scheduleUploadsPaint();
      state.term.focus();
      loadWindows(msg.grouped);
      break;
    case 'data':
      state.term.write(msg.data);
      break;
    case 'exit':
      showToast(t('toast.sessionEnded'));
      backToList();
      break;
    case 'error':
      showToast(msg.message || t('toast.genericError'));
      break;
    default:
      break;
  }
}

function showDisconnectBanner({ reconnecting = false, attempt = 0 } = {}) {
  const banner = el('disconnect-banner');
  const label = banner.querySelector('span');
  const button = el('reconnect-btn');
  if (reconnecting) {
    if (label) label.textContent = t('reconnect.progress', { n: attempt, max: RECONNECT_MAX });
    if (button) button.hidden = true;
  } else {
    if (label) label.textContent = t('reconnect.disconnected');
    if (button) button.hidden = false;
  }
  banner.hidden = false;
}

function hideDisconnectBanner() {
  el('disconnect-banner').hidden = true;
}

async function loadWindows(sessionId) {
  try {
    const body = await fetchJson(apiUrl('/api/session-detail', { session: sessionId }));
    state.windows = (body.windows || []).slice().sort((a, b) => a.index - b.index);
    renderWindowPicker();
  } catch (err) {
    showToast(err.message || t('error.loadWindowsFailed'));
  }
}

function renderWindowPicker() {
  const picker = el('window-picker');
  picker.replaceChildren();
  for (const win of state.windows) {
    const option = document.createElement('option');
    option.value = String(win.index);
    option.textContent = `${win.index}: ${win.name}`;
    option.selected = Boolean(win.active);
    picker.appendChild(option);
  }
  picker.hidden = state.windows.length <= 1;
}

async function selectWindow(windowIndex) {
  if (!state.grouped) return;
  state.windows = state.windows.map((w) => ({ ...w, active: w.index === windowIndex }));
  renderWindowPicker();
  try {
    await fetchJson(apiUrl('/api/select-window'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ grouped: state.grouped, windowIndex }),
    });
    await loadWindows(state.grouped);
  } catch (err) {
    showToast(err.message || t('error.switchWindowFailed'));
  }
  state.term.focus();
}

function openSession(session) {
  state.currentSession = session;
  state.grouped = null;
  state.windows = [];
  el('term-title').textContent = session.name || session.id;
  renderWindowPicker();
  syncQuickKeysForSession(session);
  showView('terminal');
  ensureTerminalCreated();
  state.term.reset();
  requestAnimationFrame(() => {
    state.fitAddon.fit();
    connectWebSocket(session.id);
  });
}

function backToList() {
  state.manualClose = true;
  clearInterval(state.pingTimer);
  clearTimeout(state.reconnectTimer);
  state.reconnectAttempts = 0;
  if (state.ws) state.ws.close();
  state.ws = null;
  state.wsReady = false;
  hideDisconnectBanner();
  setCtrlActive(false);
  state.remoteQuickKeys = null;
  closeFilesSheet();
  showView('list');
  loadSessions();
}

// ---- Quick bar: a customizable, draggable floating key panel --------------

function normalizeQuickKey(item) {
  return normalizeQuickKeyEntry(item, { isPreset: (id) => Boolean(PRESET_KEYS[id]) });
}

function loadQuickKeys() {
  let stored = null;
  try { stored = JSON.parse(localStorage.getItem(QUICKKEYS_KEY)); } catch { stored = null; }
  if (Array.isArray(stored)) {
    state.quickKeys = stored.map(normalizeQuickKey).filter(Boolean).slice(0, 40);
    return;
  }
  // First run: seed defaults, then fold in any legacy text-only custom keys.
  const keys = [...DEFAULT_QUICKKEYS];
  try {
    const legacy = JSON.parse(localStorage.getItem(CUSTOM_KEYS_KEY) || '[]');
    if (Array.isArray(legacy)) {
      for (const item of legacy) {
        if (item && typeof item.label === 'string' && typeof item.text === 'string') {
          keys.push({ type: 'text', label: item.label.slice(0, 16), text: item.text.slice(0, 200), enter: item.enter !== false });
        }
      }
    }
  } catch { /* ignore malformed legacy data */ }
  state.quickKeys = keys;
  saveQuickKeys();
}

function saveQuickKeys() {
  // localStorage is a per-device cache / offline fallback; the machine running
  // tmux-desk is the shared source of truth so every phone sees the same bar.
  try { localStorage.setItem(QUICKKEYS_KEY, JSON.stringify(state.quickKeys)); } catch { /* private mode */ }
  pushQuickKeysToServer();
}

function pushQuickKeysToServer() {
  if (!state.token) return;
  fetchJson(apiUrl('/api/quick-keys'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(state.quickKeys),
  }).catch(() => { /* offline — the localStorage copy re-syncs on next edit */ });
}

// Pull the latest shared bar on demand (opening the panel / editor), so a change
// made on another device shows up without waiting for a session-list refresh.
function refreshQuickKeysFromServer() {
  if (!state.token) return;
  fetchJson(apiUrl('/api/quick-keys'))
    .then((body) => applyServerQuickKeys(body.keys))
    .catch(() => { /* offline — keep the local copy */ });
}

// Reconcile with the shared copy on this machine, delivered alongside the
// session list. A non-empty shared copy wins; an empty one gets seeded from this
// device so the first phone to edit publishes its bar to the rest.
function applyServerQuickKeys(serverKeys) {
  const normalized = (Array.isArray(serverKeys) ? serverKeys : []).map(normalizeQuickKey).filter(Boolean);
  if (normalized.length) {
    if (JSON.stringify(normalized) === JSON.stringify(state.quickKeys)) return;
    state.quickKeys = normalized;
    try { localStorage.setItem(QUICKKEYS_KEY, JSON.stringify(state.quickKeys)); } catch { /* private mode */ }
    renderQuickKeys();
    if (!el('quickedit-modal').hidden) renderQuickCurrent();
  } else if (state.quickKeys.length) {
    pushQuickKeysToServer();
  }
}

function quickKeyLabel(key) {
  if (key.type === 'preset') return PRESET_KEYS[key.id]?.label ?? key.id;
  if (key.type === 'combo') return comboLabel(key);
  return key.label;
}

// The bar actually shown/typed: a relayed remote session's bar wins over the
// local one so the floating shortcuts follow the session's owning host.
function effectiveQuickKeys() {
  return Array.isArray(state.remoteQuickKeys) ? state.remoteQuickKeys : state.quickKeys;
}

// Remote sessions are a read-only takeover, so their relayed bar can't be edited
// from here (edits would otherwise silently mutate this device's local bar).
function quickKeysReadonly() {
  return Array.isArray(state.remoteQuickKeys);
}

// Load the quick-key bar for the session being opened. Remote sessions carry a
// source; ask the server for that host's bar (it relays upstream). Local
// sessions clear the override and fall back to this device's own bar.
async function syncQuickKeysForSession(session) {
  if (!session || !session.source) {
    state.remoteQuickKeys = null;
    renderQuickKeys();
    return;
  }
  try {
    const body = await fetchJson(apiUrl('/api/quick-keys', { session: session.id }));
    const keys = (Array.isArray(body.keys) ? body.keys : []).map(normalizeQuickKey).filter(Boolean);
    state.remoteQuickKeys = keys.length ? keys : null;
  } catch {
    state.remoteQuickKeys = null;
  }
  renderQuickKeys();
}

function renderQuickKeys() {
  const container = el('quickpanel-keys');
  if (!container) return;
  container.replaceChildren(...effectiveQuickKeys().map((key, index) => {
    const button = document.createElement('button');
    button.className = 'qk-btn';
    button.type = 'button';
    button.textContent = quickKeyLabel(key);
    if (key.type === 'preset' && PRESET_KEYS[key.id]?.ctrl) button.classList.add('qk-ctrl');
    if (key.type === 'text') button.title = key.text + (key.enter ? ' ⏎' : '');
    if (key.type === 'combo') button.title = describeSequence(comboSequence(key));
    bindTap(button, () => runQuickKey(index));
    return button;
  }));
  if (state.ctrlActive) setCtrlActive(true);
}

function runQuickKey(index) {
  const key = effectiveQuickKeys()[index];
  if (!key) return;
  if (key.type === 'preset') {
    const preset = PRESET_KEYS[key.id];
    if (!preset) return;
    if (preset.ctrl) { setCtrlActive(!state.ctrlActive); return; }
    sendWsInput(preset.seq);
  } else if (key.type === 'combo') {
    const sequence = comboSequence(key);
    if (sequence) sendWsInput(sequence);
  } else {
    sendWsInput(key.text);
    if (key.enter) sendWsInput('\r');
  }
  if (state.keyboardActive) state.term?.focus();
}

// ---- Quick-bar editor sheet ----

function renderQuickPresets() {
  const container = el('qk-presets');
  if (!container) return;
  container.replaceChildren(...Object.entries(PRESET_KEYS).map(([id, preset]) => {
    const button = document.createElement('button');
    button.className = 'qk-preset';
    button.type = 'button';
    button.textContent = preset.label;
    button.addEventListener('click', () => {
      if (quickKeysReadonly()) return;
      state.quickKeys.push({ type: 'preset', id });
      saveQuickKeys();
      renderQuickKeys();
      renderQuickCurrent();
    });
    return button;
  }));
}

// ---- Custom combo builder (⌃⌥⇧⌘ + one key) ----

// Physical-keyboard `event.key` values that map onto a named combo key. Plain
// characters aren't listed: they're taken from the event's key verbatim.
// Names shown in the builder. Kept as plain key names (not translated): they're
// what's printed on the keyboard in both locales.
const MOD_NAMES = { ctrl: 'Ctrl', alt: 'Option', shift: 'Shift', meta: 'Cmd' };
const NAMED_KEY_TITLES = {
  enter: 'Enter', tab: 'Tab', escape: 'Esc', backspace: 'Backspace', space: 'Space',
  up: 'Up', down: 'Down', left: 'Left', right: 'Right',
  home: 'Home', end: 'End', insert: 'Insert', delete: 'Delete',
  pageup: 'PageUp', pagedown: 'PageDown',
};

const RECORDED_KEY_NAMES = {
  Escape: 'escape', Tab: 'tab', Enter: 'enter', Backspace: 'backspace', ' ': 'space',
  ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right',
  Home: 'home', End: 'end', Insert: 'insert', Delete: 'delete',
  PageUp: 'pageup', PageDown: 'pagedown',
};

function renderQuickComboMods() {
  const container = el('qk-combo-mods');
  if (!container) return;
  container.replaceChildren(...MODIFIERS.map((mod) => {
    const button = document.createElement('button');
    button.className = 'qk-mod';
    button.type = 'button';
    button.dataset.mod = mod.id;
    button.textContent = `${mod.symbol} ${MOD_NAMES[mod.id]}`;
    button.setAttribute('aria-pressed', String(Boolean(state.comboDraft[mod.id])));
    button.classList.toggle('active', Boolean(state.comboDraft[mod.id]));
    button.addEventListener('click', () => {
      state.comboDraft[mod.id] = !state.comboDraft[mod.id];
      renderQuickComboBuilder();
    });
    return button;
  }));
}

function renderQuickComboNamed() {
  const select = el('qk-combo-named');
  if (!select) return;
  const blank = document.createElement('option');
  blank.value = '';
  blank.textContent = t('quick.comboNamedBlank');
  const options = Object.entries(NAMED_KEYS).map(([id, spec]) => {
    const option = document.createElement('option');
    option.value = id;
    const name = NAMED_KEY_TITLES[id] || spec.label;
    option.textContent = name === spec.label ? name : `${spec.label} ${name}`;
    return option;
  });
  select.replaceChildren(blank, ...options);
  const draftKey = state.comboDraft.key;
  select.value = NAMED_KEYS[draftKey] ? draftKey : '';
}

// Repaint the whole builder from `state.comboDraft` (chips, key fields, preview).
function renderQuickComboBuilder({ rebuild = false } = {}) {
  const form = el('qk-add-combo');
  if (!form) return;
  renderQuickComboMods();
  if (rebuild) renderQuickComboNamed();
  const named = el('qk-combo-named');
  const charInput = el('qk-combo-key');
  const key = state.comboDraft.key;
  const isNamed = Boolean(NAMED_KEYS[key]);
  named.value = isNamed ? key : '';
  if (charInput.value !== (isNamed ? '' : key)) charInput.value = isNamed ? '' : key;

  const preview = el('qk-combo-preview');
  const hint = el('qk-combo-hint');
  if (!key) {
    preview.textContent = t('quick.comboPreviewEmpty');
    hint.hidden = true;
    return;
  }
  const sequence = comboSequence(state.comboDraft);
  preview.textContent = `${comboLabel(state.comboDraft)}  →  ${describeSequence(sequence)}`;
  // Two caveats worth surfacing, verified against tmux 3.7:
  //  - ⌘/Super doesn't exist in tmux's key model at all; it re-encodes it as ⌥.
  //  - Everything else legacy can't express (Ctrl+Shift…) goes out as CSI u,
  //    which tmux downgrades for apps that never asked for extended keys.
  if (state.comboDraft.meta) {
    hint.textContent = t('quick.comboMetaHint');
    hint.hidden = false;
  } else if (/^\x1b\[\d+(;\d+)?u$/.test(sequence)) {
    hint.textContent = t('quick.comboExtendedHint');
    hint.hidden = false;
  } else {
    hint.hidden = true;
  }
}

function setComboDraftKey(key) {
  state.comboDraft.key = normalizeComboKey(key) || '';
  renderQuickComboBuilder();
}

// Record a real key press when a physical keyboard is attached. Plain typing is
// left to the input event so soft keyboards still work; we only intercept keys
// that carry a modifier or are a named key we can encode.
function recordComboKeydown(event) {
  if (event.key === 'Shift' || event.key === 'Control' || event.key === 'Alt' || event.key === 'Meta') return;
  const named = RECORDED_KEY_NAMES[event.key];
  const printable = [...(event.key || '')].length === 1 ? event.key : null;
  const hasModifier = event.ctrlKey || event.altKey || event.metaKey;
  if (!named && !(printable && hasModifier)) return;
  event.preventDefault();
  event.stopPropagation();
  state.comboDraft.ctrl = event.ctrlKey;
  state.comboDraft.alt = event.altKey;
  state.comboDraft.meta = event.metaKey;
  // A shifted character already arrives shifted (⇧2 → "@"), so only keep Shift
  // for named keys and letters, where it changes the encoding rather than the char.
  state.comboDraft.shift = event.shiftKey && (Boolean(named) || /^[A-Za-z]$/.test(printable || ''));
  state.comboDraft.key = named || (state.comboDraft.shift ? printable.toLowerCase() : printable);
  renderQuickComboBuilder();
}

function addQuickComboKey(event) {
  event.preventDefault();
  if (quickKeysReadonly()) return;
  if (!state.comboDraft.key) { showToast(t('toast.pickComboKey')); return; }
  const combo = { type: 'combo', key: state.comboDraft.key };
  for (const mod of MODIFIERS) {
    if (state.comboDraft[mod.id]) combo[mod.id] = true;
  }
  state.quickKeys.push(combo);
  saveQuickKeys();
  renderQuickKeys();
  renderQuickCurrent();
  state.comboDraft = { key: '', ctrl: false, alt: false, shift: false, meta: false };
  renderQuickComboBuilder();
}

function renderQuickCurrent() {
  const list = el('qk-current');
  if (!list) return;
  const readonly = quickKeysReadonly();
  const keys = effectiveQuickKeys();
  if (!keys.length) {
    const empty = document.createElement('p');
    empty.className = 'qk-empty';
    empty.textContent = t('quick.empty');
    list.replaceChildren(empty);
    return;
  }
  list.replaceChildren(...keys.map((key, index) => {
    const row = document.createElement('div');
    row.className = 'qk-row';
    row.dataset.index = String(index);
    const label = document.createElement('span');
    label.className = 'qk-row-label';
    label.textContent = quickKeyLabel(key);
    const meta = document.createElement('span');
    meta.className = 'qk-row-meta';
    if (key.type === 'text') meta.textContent = key.text + (key.enter ? ' ⏎' : '');
    else if (key.type === 'combo') meta.textContent = describeSequence(comboSequence(key));
    else meta.textContent = t('quick.keyTypeMeta');
    if (readonly) {
      // Relayed remote bar: display only, no drag handle / delete.
      row.append(label, meta);
      return row;
    }
    const handle = document.createElement('span');
    handle.className = 'qk-handle';
    handle.textContent = '≡';
    handle.setAttribute('aria-label', t('quick.dragHandleAria'));
    handle.addEventListener('pointerdown', (event) => startQkDrag(event, index));
    const remove = document.createElement('button');
    remove.className = 'btn secondary btn-sm';
    remove.type = 'button';
    remove.textContent = t('common.delete');
    remove.addEventListener('click', () => {
      state.quickKeys.splice(index, 1);
      saveQuickKeys();
      renderQuickKeys();
      renderQuickCurrent();
    });
    row.append(handle, label, meta, remove);
    return row;
  }));
}

// Pointer-based drag reordering (works for both touch and mouse) of the saved
// keys. The drag doesn't reshuffle the DOM live; it marks the insertion point
// and commits on release.
function startQkDrag(event, fromIndex) {
  event.preventDefault();
  const list = el('qk-current');
  const rows = [...list.querySelectorAll('.qk-row')];
  const dragRow = rows[fromIndex];
  dragRow?.classList.add('dragging');

  const insertionIndexAt = (y) => {
    for (let i = 0; i < rows.length; i += 1) {
      const rect = rows[i].getBoundingClientRect();
      if (y < rect.top + rect.height / 2) return i;
    }
    return rows.length;
  };
  const mark = (insertion) => {
    rows.forEach((row, i) => {
      row.classList.toggle('drop-before', i === insertion);
      row.classList.toggle('drop-after', insertion === rows.length && i === rows.length - 1);
    });
  };

  const onMove = (moveEvent) => mark(insertionIndexAt(moveEvent.clientY));
  const onUp = (upEvent) => {
    document.removeEventListener('pointermove', onMove);
    document.removeEventListener('pointerup', onUp);
    document.removeEventListener('pointercancel', onUp);
    const insertion = insertionIndexAt(upEvent.clientY);
    const to = fromIndex < insertion ? insertion - 1 : insertion;
    if (to !== fromIndex && to >= 0 && to < state.quickKeys.length) {
      const [item] = state.quickKeys.splice(fromIndex, 1);
      state.quickKeys.splice(to, 0, item);
      saveQuickKeys();
      renderQuickKeys();
    }
    renderQuickCurrent();
  };
  document.addEventListener('pointermove', onMove);
  document.addEventListener('pointerup', onUp);
  document.addEventListener('pointercancel', onUp);
}

function openQuickEdit() {
  const readonly = quickKeysReadonly();
  // The add/preset/reset controls edit this device's local bar; hide them while a
  // read-only remote bar is on screen so the editor matches what's shown.
  document.querySelectorAll('#quickedit-modal .qk-editable').forEach((node) => { node.hidden = readonly; });
  el('qk-readonly-note').hidden = !readonly;
  if (!readonly) refreshQuickKeysFromServer();
  renderQuickPresets();
  renderQuickComboBuilder({ rebuild: true });
  renderQuickCurrent();
  el('quickedit-modal').hidden = false;
}

function closeQuickEdit() {
  el('quickedit-modal').hidden = true;
}

function addQuickTextKey(event) {
  event.preventDefault();
  if (quickKeysReadonly()) return;
  const label = el('qk-text-label').value.trim().slice(0, 16);
  const text = el('qk-text-value').value.slice(0, 200);
  if (!label || !text) { showToast(t('toast.fillLabelAndText')); return; }
  state.quickKeys.push({ type: 'text', label, text, enter: el('qk-text-enter').checked });
  saveQuickKeys();
  renderQuickKeys();
  renderQuickCurrent();
  el('qk-text-label').value = '';
  el('qk-text-value').value = '';
  el('qk-text-enter').checked = false;
  el('qk-text-label').focus();
}

function resetQuickKeys() {
  if (quickKeysReadonly()) return;
  state.quickKeys = [...DEFAULT_QUICKKEYS];
  saveQuickKeys();
  renderQuickKeys();
  renderQuickCurrent();
}

// ---- The floating ball (drag to move, tap to open) ----

/* Safe-area insets, measured off the #safe-probe element (see styles.css for why
   a probe and not a custom property). Launched from the home screen the webview
   is full-bleed, so anything positioned from JS has to keep clear of the notch
   and the rounded corners itself — the CSS padding that protects the topbars
   can't reach here. */
function safeInsets() {
  const probe = el('safe-probe');
  if (!probe) return { top: 0, right: 0, bottom: 0, left: 0 };
  const style = getComputedStyle(probe);
  const read = (name) => {
    const value = parseFloat(style[name]);
    return Number.isFinite(value) ? value : 0;
  };
  return {
    top: read('paddingTop'),
    right: read('paddingRight'),
    bottom: read('paddingBottom'),
    left: read('paddingLeft'),
  };
}

function openQuickPanel() {
  state.panelOpen = true;
  refreshQuickKeysFromServer();
  const panel = el('quickpanel');
  panel.hidden = false;
  positionQuickPanel();
  el('quickball').setAttribute('aria-expanded', 'true');
}

function closeQuickPanel() {
  state.panelOpen = false;
  el('quickpanel').hidden = true;
  el('quickball').setAttribute('aria-expanded', 'false');
}

function toggleQuickPanel() {
  if (state.panelOpen) closeQuickPanel();
  else openQuickPanel();
}

// Anchor the panel next to the ball, opening toward the side with more room and
// clamped inside the viewport.
function positionQuickPanel() {
  const panel = el('quickpanel');
  const ball = el('quickball');
  if (!panel || !ball || panel.hidden) return;
  const ballRect = ball.getBoundingClientRect();
  const margin = 8;
  const safe = safeInsets();
  const pw = panel.offsetWidth;
  const ph = panel.offsetHeight;
  const openLeft = ballRect.left + ballRect.width / 2 > window.innerWidth / 2;
  let left = openLeft ? ballRect.left - pw - margin : ballRect.right + margin;
  left = Math.max(safe.left + margin, Math.min(left, window.innerWidth - safe.right - pw - margin));
  let top = ballRect.top + ballRect.height / 2 - ph / 2;
  top = Math.max(safe.top + margin, Math.min(top, window.innerHeight - safe.bottom - ph - margin));
  panel.style.left = `${left}px`;
  panel.style.top = `${top}px`;
}

function loadBallPosition() {
  const ball = el('quickball');
  if (!ball) return;
  let pos = null;
  try { pos = JSON.parse(localStorage.getItem(BALL_KEY)); } catch { pos = null; }
  const size = 56;
  const safe = safeInsets();
  const defaultPos = {
    x: window.innerWidth - safe.right - size - 12,
    y: Math.round(window.innerHeight * 0.62),
  };
  applyBallPosition(pos && Number.isFinite(pos.x) && Number.isFinite(pos.y) ? pos : defaultPos);
}

function ballBounds() {
  const ball = el('quickball');
  const size = ball.offsetWidth || 56;
  const margin = 6;
  const safe = safeInsets();
  return {
    size,
    minX: safe.left + margin,
    maxX: window.innerWidth - safe.right - size - margin,
    minY: safe.top + margin,
    maxY: window.innerHeight - safe.bottom - size - margin,
  };
}

function applyBallPosition({ x, y }) {
  const ball = el('quickball');
  const b = ballBounds();
  ball.style.left = `${Math.max(b.minX, Math.min(x, b.maxX))}px`;
  ball.style.top = `${Math.max(b.minY, Math.min(y, b.maxY))}px`;
}

/* While the finger is down the ball tracks 1:1, but past an edge it resists
   progressively instead of stopping dead — a hard clamp reads as frozen. */
function applyBallDragPosition({ x, y }) {
  const ball = el('quickball');
  const b = ballBounds();
  const soften = (value, min, max, span) => {
    if (value < min) return min + rubberband(value - min, span);
    if (value > max) return max + rubberband(value - max, span);
    return value;
  };
  ball.style.left = `${soften(x, b.minX, b.maxX, window.innerWidth)}px`;
  ball.style.top = `${soften(y, b.minY, b.maxY, window.innerHeight)}px`;
}

function saveBallPosition() {
  const ball = el('quickball');
  const pos = { x: parseFloat(ball.style.left) || 0, y: parseFloat(ball.style.top) || 0 };
  try { localStorage.setItem(BALL_KEY, JSON.stringify(pos)); } catch { /* private mode */ }
}

function setupQuickball() {
  const ball = el('quickball');
  if (!ball) return;
  loadBallPosition();

  let dragging = false;
  let moved = false;
  let startX = 0;
  let startY = 0;
  let originLeft = 0;
  let originTop = 0;
  const trackX = createVelocityTracker();
  const trackY = createVelocityTracker();
  // X and Y get independent springs: one spring on the 2D distance desyncs as
  // soon as the two axes carry different velocities.
  const write = () => { ball.style.left = `${springX.value}px`; ball.style.top = `${springY.value}px`; };
  const springX = createSpring({ damping: 0.8, response: 0.4, onFrame: write });
  const springY = createSpring({ damping: 0.8, response: 0.4, onFrame: write, onRest: saveBallPosition });

  ball.addEventListener('pointerdown', (event) => {
    dragging = true;
    moved = false;
    // Grab the ball wherever it is *right now*, mid-flight included, so an
    // in-progress snap can be caught and redirected instead of finishing first.
    springX.stop();
    springY.stop();
    startX = event.clientX;
    startY = event.clientY;
    originLeft = parseFloat(ball.style.left) || 0;
    originTop = parseFloat(ball.style.top) || 0;
    trackX.reset();
    trackY.reset();
    trackX.add(event.clientX, event.timeStamp);
    trackY.add(event.clientY, event.timeStamp);
    ball.setPointerCapture(event.pointerId);
    event.preventDefault();
  });

  ball.addEventListener('pointermove', (event) => {
    if (!dragging) return;
    const dx = event.clientX - startX;
    const dy = event.clientY - startY;
    trackX.add(event.clientX, event.timeStamp);
    trackY.add(event.clientY, event.timeStamp);
    if (!moved && Math.hypot(dx, dy) < 6) return;
    moved = true;
    if (state.panelOpen) closeQuickPanel();
    applyBallDragPosition({ x: originLeft + dx, y: originTop + dy });
  });

  const endDrag = (event) => {
    if (!dragging) return;
    dragging = false;
    try { ball.releasePointerCapture(event.pointerId); } catch { /* already released */ }
    if (!moved) {
      toggleQuickPanel();
      return;
    }
    const b = ballBounds();
    const left = parseFloat(ball.style.left) || 0;
    const top = parseFloat(ball.style.top) || 0;
    const vx = trackX.velocity();
    const vy = trackY.velocity();
    // Snap to the edge nearest where the flick was *going*, not where the finger
    // let go — that's what makes a throw feel like a throw.
    const projectedCenter = left + b.size / 2 + project(vx);
    const snapLeft = projectedCenter < window.innerWidth / 2 ? b.minX : b.maxX;
    const projectedTop = Math.max(b.minY, Math.min(top + project(vy), b.maxY));
    springX.set(left, vx);
    springY.set(top, vy);
    springX.target(snapLeft, vx);
    springY.target(projectedTop, vy);
  };
  ball.addEventListener('pointerup', endDrag);
  ball.addEventListener('pointercancel', endDrag);

  window.addEventListener('resize', () => {
    applyBallPosition({ x: parseFloat(ball.style.left) || 0, y: parseFloat(ball.style.top) || 0 });
    if (state.panelOpen) positionQuickPanel();
  });
  // Tapping outside the panel (and not on the ball) closes it.
  document.addEventListener('pointerdown', (event) => {
    if (!state.panelOpen) return;
    if (el('quickpanel').contains(event.target) || event.target === ball) return;
    closeQuickPanel();
  });
}

// ---- Fullscreen -----------------------------------------------------------

function isStandalone() {
  return window.navigator.standalone === true
    || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
}

function fullscreenSupported() {
  const root = document.documentElement;
  return typeof root.requestFullscreen === 'function' || typeof root.webkitRequestFullscreen === 'function';
}

function setupFullscreen() {
  const button = el('fullscreen-btn');
  if (!button) return;
  // Already launched from the home screen: the chrome is gone, nothing to do.
  if (isStandalone()) { button.hidden = true; return; }
  button.hidden = false;
  button.addEventListener('click', toggleFullscreen);
  document.addEventListener('fullscreenchange', syncFullscreenButton);
}

function toggleFullscreen() {
  const root = document.documentElement;
  const active = document.fullscreenElement || document.webkitFullscreenElement;
  if (active) {
    (document.exitFullscreen || document.webkitExitFullscreen || (() => {})).call(document);
    return;
  }
  if (fullscreenSupported()) {
    (root.requestFullscreen || root.webkitRequestFullscreen).call(root).catch(() => {
      showToast(t('toast.fullscreenDenied'));
    });
  } else {
    // iOS/iPadOS Safari won't fullscreen arbitrary elements — the home-screen
    // web app is the only way to drop the address bar there.
    showToast(t('toast.fullscreenSafariHint'));
  }
}

function syncFullscreenButton() {
  const button = el('fullscreen-btn');
  if (!button) return;
  const active = document.fullscreenElement || document.webkitFullscreenElement;
  button.classList.toggle('active', Boolean(active));
  button.setAttribute('aria-label', active ? t('fullscreen.exit') : t('fullscreen.enter'));
}

// Shared tap binding for toolbar-style buttons: avoids the ~300ms synthetic
// click delay and the double-fire some mobile browsers produce for
// touchend+click on the same tap.
function bindTap(button, handler) {
  if (!button) return;
  button.addEventListener('mousedown', (event) => event.preventDefault());
  button.addEventListener('touchstart', (event) => event.preventDefault(), { passive: false });
  // iOS：touchstart 已 preventDefault，不会再合成 click，动作在 touchend 执行
  button.addEventListener('touchend', (event) => {
    event.preventDefault();
    handler();
  });
  button.addEventListener('click', () => handler());
}

/* ---- Upload tray ----------------------------------------------------------
   Every upload — referenced into the terminal or put in a session folder — is
   one row here, with its own progress and speed plus a total for the run. It is
   deliberately not modal: nothing waits for it, and it never takes focus from
   the terminal, so typing, scrolling and switching sessions carry on.

   Uploads run in two lanes, each strictly in order: a multi-GB file going into a
   folder must not hold up a screenshot on its way to the prompt. */

const UPLOAD_TICK_MS = 500;
const UPLOAD_CLEAR_MS = 5000;
const UPLOAD_BOTTOM_GAP = 64; // as in styles.css: clears a toast

const uploads = {
  items: [],
  // Bumped whenever uploads start from idle; the "2/5" totals cover one run.
  run: 0,
  meter: createSpeedMeter(),
  lanes: { terminal: Promise.resolve(), files: Promise.resolve() },
  expanded: false,
  ticker: null,
  clearTimer: null,
  frame: null,
  cursorCovered: 0,
};

const isUploadActive = (item) => item.status === 'queued' || item.status === 'running';
const uploadCanceled = () => Object.assign(new Error(t('files.canceled')), { canceled: true });

/* specs: { name, total, session, send(item), ... }. onBatchDone gets the items
   that made it, once the whole batch has been dealt with. */
function enqueueUploads(lane, specs, onBatchDone) {
  clearTimeout(uploads.clearTimer);
  if (!uploads.items.some(isUploadActive)) {
    uploads.run += 1;
    uploads.meter.reset();
    dropUploads(isUploadDismissable);
  }
  const batch = specs.map((spec) => ({
    status: 'queued', phase: null, loaded: 0, error: null, xhr: null, cancelRequested: false,
    path: null, reference: null, run: uploads.run, meter: createSpeedMeter(), dirty: true, ...spec,
  }));
  uploads.items.push(...batch);
  if (!uploads.ticker) uploads.ticker = setInterval(tickUploads, UPLOAD_TICK_MS);
  scheduleUploadsPaint();
  uploads.lanes[lane] = uploads.lanes[lane].then(async () => {
    const done = [];
    for (const item of batch) if (await runUpload(item)) done.push(item);
    if (done.length) onBatchDone(done);
  }).catch((error) => console.error('[uploads]', error)).then(settleUploads);
}

async function runUpload(item) {
  if (item.status !== 'queued') return false; // canceled while waiting, or rejected up front
  updateUpload(item, { status: 'running', phase: 'preparing' });
  try {
    await item.send(item);
    trackUploadBytes(item, item.total);
    updateUpload(item, { status: 'done' });
  } catch (error) {
    updateUpload(item, { status: error.canceled ? 'canceled' : 'failed', error: filesErrorMessage(error) });
  }
  releaseUpload(item);
  return item.status === 'done';
}

// Drop what pins the file's bytes in memory; the row itself can outlive them.
function releaseUpload(item) {
  item.send = null;
  item.xhr = null;
}

function cancelUpload(item) {
  if (item.status === 'queued') {
    updateUpload(item, { status: 'canceled' });
    releaseUpload(item);
    settleUploads();
  } else if (item.status === 'running') {
    item.cancelRequested = true; // still encoding: there is no request to abort yet
    item.xhr?.abort();
  }
}

// Nothing left to do: let what needs no attention go away by itself. Failures
// stay until dismissed, and so do files still waiting to be referenced.
function settleUploads() {
  if (uploads.items.some(isUploadActive)) return;
  clearTimeout(uploads.clearTimer);
  uploads.clearTimer = setTimeout(() => dropUploads(isUploadDismissable), UPLOAD_CLEAR_MS);
  scheduleUploadsPaint();
}

const isUploadDismissable = (item) => item.status === 'canceled' || (item.status === 'done' && !item.reference);

function dropUploads(predicate) {
  uploads.items = uploads.items.filter((item) => {
    if (!predicate(item)) return true;
    item.parts?.row.remove();
    return false;
  });
  if (!uploads.items.length) {
    clearInterval(uploads.ticker);
    uploads.ticker = null;
  }
  scheduleUploadsPaint();
}

function updateUpload(item, patch) {
  Object.assign(item, patch, { dirty: true });
  scheduleUploadsPaint();
}

function trackUploadBytes(item, loaded) {
  const now = performance.now();
  const delta = loaded - item.loaded;
  item.meter.add(delta, now);
  uploads.meter.add(delta, now);
  updateUpload(item, { loaded });
}

/* POST one body, reporting progress in *file* bytes: a base64 body is a third
   bigger than the file it carries, and that overhead isn't the user's. XHR
   because fetch has no upload progress. */
function postUpload(item, url, body, contentType) {
  return new Promise((resolve, reject) => {
    if (item.cancelRequested) { reject(uploadCanceled()); return; }
    const xhr = new XMLHttpRequest();
    item.xhr = xhr;
    xhr.open('POST', url);
    xhr.setRequestHeader('Content-Type', contentType);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) trackUploadBytes(item, fractionOf(event.loaded, event.total) * item.total);
    };
    // Everything is on the wire but the host (or the one behind it, for a
    // relayed session) hasn't answered yet.
    xhr.upload.onload = () => updateUpload(item, { phase: 'confirming' });
    xhr.onload = () => {
      let reply = null;
      try { reply = JSON.parse(xhr.responseText); } catch { /* non-JSON */ }
      if (xhr.status >= 200 && xhr.status < 300 && reply && reply.ok) resolve(reply);
      else reject(new Error((reply && reply.error) || t('error.requestFailed')));
    };
    xhr.onerror = () => reject(new Error(t('files.networkError')));
    xhr.onabort = () => reject(uploadCanceled());
    item.meter.start(performance.now());
    uploads.meter.start(performance.now());
    updateUpload(item, { phase: 'sending' });
    xhr.send(body);
  });
}

// ---- tray rendering

// The tray floats over the terminal, but sits in the layout of the session list
// and the files sheet, where there is room to give it.
function placeUploadTray() {
  const slot = el(!el('files-modal').hidden ? 'upload-slot-files'
    : state.currentView === 'terminal' ? 'upload-slot-terminal' : 'upload-slot-list');
  const tray = el('upload-tray');
  if (tray.parentElement !== slot) slot.append(tray);
  paintUploads();
}

// Progress events outpace the screen; fold them into one paint per frame.
function scheduleUploadsPaint() {
  if (uploads.frame !== null) return;
  uploads.frame = requestAnimationFrame(() => {
    uploads.frame = null;
    paintUploads();
  });
}

// Runs while there is a tray to look after. A stalled upload sends no progress
// events, so the falling speed only shows if something repaints without them.
function tickUploads() {
  const running = uploads.items.filter((item) => item.status === 'running');
  for (const item of running) item.dirty = true;
  if (running.length) scheduleUploadsPaint();
  keepTrayOffCursor();
}

/* The prompt usually sits at the bottom, away from the tray — but in a fresh
   session it is right at the top, underneath it. When the tray covers the line
   being typed on, move it to the other end. Two ticks in a row, because a TUI
   redrawing parks the cursor all over the place; and never when the other end
   would cover it too (a tall list over a small screen), or it would bounce. */
function keepTrayOffCursor({ immediately = false } = {}) {
  const slot = el('upload-slot-terminal');
  const tray = el('upload-tray');
  const screen = el('terminal-container').querySelector('.xterm-screen')?.getBoundingClientRect();
  if (tray.hidden || tray.parentElement !== slot || !screen?.height) return;
  const rowHeight = screen.height / state.term.rows;
  const cursor = screen.top + state.term.buffer.active.cursorY * rowHeight;
  const { top, height } = tray.getBoundingClientRect();
  const view = el('view-terminal').getBoundingClientRect();
  const covers = (trayTop) => cursor + 2 * rowHeight > trayTop && cursor - rowHeight < trayTop + height;
  const atBottom = slot.dataset.edge === 'bottom';
  const otherTop = atBottom ? slot.getBoundingClientRect().top : view.bottom - UPLOAD_BOTTOM_GAP - height;
  uploads.cursorCovered = covers(top) && !covers(otherTop) ? uploads.cursorCovered + 1 : 0;
  if (uploads.cursorCovered < (immediately ? 1 : 2)) return;
  uploads.cursorCovered = 0;
  slot.dataset.edge = atBottom ? 'top' : 'bottom';
}

function repaintAllUploads() {
  for (const item of uploads.items) item.dirty = true;
  scheduleUploadsPaint();
}

function formatTimeLeft(seconds) {
  if (seconds < 60) return t('uploads.secondsLeft', { n: seconds });
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return t('uploads.minutesLeft', { n: minutes });
  return t('uploads.hoursLeft', { h: Math.floor(minutes / 60), m: minutes % 60 });
}

const formatSpeed = (rate) => `${formatBytes(rate)}/s`;

function phaseLabel(item) {
  if (item.phase === 'preparing') return t('uploads.preparing');
  if (item.phase === 'confirming') return t('uploads.confirming');
  return null;
}

// Files already on the host whose @path still has to be typed into the session
// on screen (it wasn't on screen when they finished).
function referencesForOpenSession() {
  if (state.currentView !== 'terminal' || !state.currentSession) return [];
  return uploads.items.filter((item) => item.reference && item.session.id === state.currentSession.id);
}

function paintUploads() {
  const tray = el('upload-tray');
  const empty = !uploads.items.length;
  const appearing = tray.hidden && !empty;
  tray.hidden = empty;
  for (const slot of document.querySelectorAll('.upload-slot')) slot.hidden = empty || slot !== tray.parentElement;
  if (empty) return;
  const now = performance.now();
  const expanded = uploads.expanded || tray.parentElement.id === 'upload-slot-files';
  tray.dataset.expanded = String(expanded);
  el('upload-toggle').setAttribute('aria-expanded', String(expanded));
  const list = el('upload-list');
  list.hidden = !expanded;
  if (expanded) {
    for (const item of uploads.items) {
      if (!item.parts) list.append(createUploadRow(item));
      if (item.dirty) paintUploadRow(item, now);
    }
  }
  paintUploadHead(tray, expanded, now);
  if (appearing) keepTrayOffCursor({ immediately: true });
}

function paintUploadHead(tray, expanded, now) {
  const summary = summarizeUploads(uploads.items.filter((item) => item.run === uploads.run));
  const failed = uploads.items.filter((item) => item.status === 'failed');
  const waiting = uploads.items.filter((item) => item.reference);
  let title;
  let stats = '';
  if (summary.active) {
    const running = uploads.items.filter((item) => item.status === 'running');
    title = summary.count > 1
      ? t('uploads.many', { n: summary.position, total: summary.count })
      : (running[0]?.name ?? t('uploads.queued'));
    const rate = uploads.meter.rate(now);
    const left = secondsLeft(summary.total - summary.loaded, rate);
    // Nothing moving because the only file is being encoded or confirmed: say
    // which, rather than show a speed that drops to zero.
    const phase = summary.active === 1 && running.length === 1 ? phaseLabel(running[0]) : null;
    stats = [
      `${Math.floor(summary.fraction * 100)}%`,
      phase ?? (rate === null ? null : formatSpeed(rate)),
      phase || left === null ? null : formatTimeLeft(left),
    ].filter(Boolean).join(' · ');
  } else if (failed.length) {
    title = t('uploads.failedCount', { n: failed.length });
    stats = `${failed[0].name}: ${failed[0].error}`;
  } else if (waiting.length) {
    title = t('uploads.pendingCount', { n: waiting.length });
    stats = [...new Set(waiting.map((item) => item.session.name))].join(', ');
  } else if (summary.done) {
    title = t('files.uploadedToast', { n: summary.done });
    stats = formatBytes(summary.total);
  } else {
    title = t('files.canceled');
  }
  tray.dataset.state = summary.active ? 'active' : (failed.length ? 'failed' : 'idle');
  el('upload-title').textContent = title;
  el('upload-stats').textContent = stats;
  const bar = el('upload-bar');
  bar.hidden = !summary.active;
  bar.setAttribute('aria-valuenow', String(Math.floor(summary.fraction * 100)));
  bar.firstElementChild.style.transform = `scaleX(${summary.fraction})`;

  const action = el('upload-action');
  const references = summary.active ? [] : referencesForOpenSession();
  action.dataset.action = summary.active ? 'cancel' : (references.length ? 'insert' : 'clear');
  // Collapsed, a stray tap must not be able to cancel a whole run.
  action.hidden = Boolean(summary.active) && !expanded;
  action.disabled = references.length > 0 && !state.wsReady;
  action.classList.toggle('primary', references.length > 0);
  action.classList.toggle('secondary', !references.length);
  action.textContent = summary.active ? t('uploads.cancelAll')
    : references.length ? t('uploads.insert', { n: references.length }) : t('uploads.clear');
}

function createUploadRow(item) {
  const make = (tag, className) => Object.assign(document.createElement(tag), { className });
  const row = make('div', 'file-transfer');
  row.setAttribute('role', 'listitem');
  const body = make('div', 'file-transfer-body');
  const name = make('div', 'file-transfer-name');
  const bar = make('div', 'file-transfer-bar');
  const fill = document.createElement('span');
  bar.append(fill);
  const meta = make('div', 'file-transfer-meta');
  body.append(name, bar, meta);
  const action = make('button', 'file-transfer-action');
  action.type = 'button';
  action.textContent = '✕';
  action.addEventListener('click', () => {
    if (isUploadActive(item)) cancelUpload(item);
    else dropUploads((other) => other === item);
  });
  row.append(body, action);
  item.parts = { row, name, fill, meta, action };
  return row;
}

function uploadMeta(item, now) {
  if (item.status === 'queued') return `${t('uploads.queued')} · ${formatBytes(item.total)}`;
  if (item.status === 'canceled') return t('files.canceled');
  if (item.status === 'failed') return item.error;
  if (item.status === 'done') {
    if (item.reference) return t('uploads.pendingIn', { name: item.session.name });
    return item.dir ? t('files.uploadedTo', { dir: baseName(item.dir) }) : t('uploads.done');
  }
  const phase = phaseLabel(item);
  if (phase) return phase;
  const rate = item.meter.rate(now);
  return [
    `${formatBytes(item.loaded)} / ${formatBytes(item.total)}`,
    `${Math.floor(fractionOf(item.loaded, item.total) * 100)}%`,
    rate === null ? null : formatSpeed(rate),
  ].filter(Boolean).join(' · ');
}

function paintUploadRow(item, now) {
  item.dirty = false;
  const { row, name, fill, meta, action } = item.parts;
  row.dataset.status = item.status;
  name.textContent = item.name;
  fill.style.transform = `scaleX(${fractionOf(item.loaded, item.total)})`;
  meta.textContent = uploadMeta(item, now);
  const label = isUploadActive(item) ? t('files.cancel') : t('common.close');
  action.setAttribute('aria-label', label);
  action.title = label;
}

function setupUploadTray() {
  const tray = el('upload-tray');
  // Pressing anything in here must not pull focus out of the terminal: the user
  // is very likely mid-sentence, and on a phone the keyboard would drop.
  tray.addEventListener('mousedown', (event) => event.preventDefault());
  el('upload-toggle').addEventListener('click', () => {
    uploads.expanded = !uploads.expanded;
    paintUploads();
    keepTrayOffCursor({ immediately: true }); // now, not a second later under the finger
  });
  el('upload-action').addEventListener('click', (event) => {
    const { action } = event.currentTarget.dataset;
    if (action === 'cancel') uploads.items.filter(isUploadActive).forEach(cancelUpload);
    else if (action === 'insert') insertWaitingReferences();
    else dropUploads((item) => !isUploadActive(item));
  });
  // A file dropped where nothing takes it makes the browser navigate to it —
  // and take every running upload down with the page.
  for (const type of ['dragover', 'drop']) {
    window.addEventListener(type, (event) => {
      if (event.defaultPrevented || !Array.from(event.dataTransfer?.types || []).includes('Files')) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'none';
    });
  }
  placeUploadTray();
}

/* ---- Send a photo or a file into the session -----------------------------
   No escape sequence carries file bytes into a pane, so both routes upload to
   the *session host* first and then type something the foreground program can
   act on.

   Images reproduce what a desktop does: the picture goes onto that host's
   system clipboard (POST /api/paste-image) and \x16 goes down the normal input
   path, so Claude Code — or whatever is in the foreground — reads it exactly as
   it would a local ⌃V.

   Everything else is staged as a file (POST /api/upload-file) and its absolute
   path is typed as `@<path>`, the reference form agents expect. Images fall
   back to the same `@<path>` when the clipboard route isn't available. */

// Claude's own long-edge cap; anything larger is bytes on the wire for nothing.
const PASTE_IMAGE_MAX_EDGE = 1568;
const PASTE_IMAGE_QUALITY = 0.82;
// Mirrors MAX_UPLOAD_BYTES on the host; checked here so a 200MB pick fails
// instantly instead of after base64-ing it onto the wire.
const UPLOAD_MAX_BYTES = 32 * 1024 * 1024;

function loadImageElement(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => { URL.revokeObjectURL(url); resolve(image); };
    image.onerror = () => { URL.revokeObjectURL(url); reject(new Error(t('toast.imageDecodeFailed'))); };
    image.src = url;
  });
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    // readAsDataURL, not btoa over the bytes: btoa needs a binary string and
    // building one from a multi-MB buffer blows the argument limit.
    reader.onload = () => resolve(String(reader.result).split(',', 2)[1] || '');
    reader.onerror = () => reject(new Error(t('toast.fileReadFailed')));
    reader.readAsDataURL(blob);
  });
}

// A multiple of 3, so every piece encodes without padding and they concatenate
// into one valid base64 string.
const BASE64_CHUNK = 3 * 1024 * 1024;

/* `{...fields, "data": "<base64>"}` as a Blob, encoded a piece at a time. Doing
   a 32MB file in one go builds 40MB+ strings on the main thread, which is a
   visible hitch in a terminal someone is typing into. */
async function base64JsonBody(fields, blob) {
  const parts = [`${JSON.stringify(fields).slice(0, -1)},"data":"`];
  for (let offset = 0; offset < blob.size; offset += BASE64_CHUNK) {
    parts.push(new Blob([await blobToBase64(blob.slice(offset, offset + BASE64_CHUNK))]));
  }
  parts.push('"}');
  return new Blob(parts);
}

/* Screenshots stay PNG (JPEG artifacts wreck small text, which is most of what
   gets screenshotted); camera photos go out as JPEG. */
async function encodeImageForPaste(file) {
  const image = await loadImageElement(file);
  const longest = Math.max(image.naturalWidth, image.naturalHeight) || 1;
  const scale = Math.min(1, PASTE_IMAGE_MAX_EDGE / longest);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
  const mime = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob(
      (result) => (result ? resolve(result) : reject(new Error(t('toast.imageDecodeFailed')))),
      mime,
      PASTE_IMAGE_QUALITY,
    );
  });
  return { mime, blob };
}

// Type an uploaded file's absolute path as an agent-style reference.
function sendPathReference(filePath) {
  sendWsInput(pathReference(filePath));
}

async function sendImageForPaste(item, file) {
  const { mime, blob } = await encodeImageForPaste(file);
  item.total = blob.size; // the downscaled copy is what actually travels
  const body = await base64JsonBody({ session: item.session.id, mime }, blob);
  const staged = await postUpload(item, apiUrl('/api/paste-image'), body, 'application/json');
  if (!staged.clipboard && !staged.path) throw new Error(t('error.badResponse'));
  // No clipboard on that host: reference the absolute path instead. Agents read
  // an image path just as happily, and the file stays put for a day.
  item.clipboard = staged.clipboard === true;
  item.path = staged.path || null;
}

async function sendFileForReference(item, file) {
  const body = await base64JsonBody({ session: item.session.id, name: file.name }, file);
  const staged = await postUpload(item, apiUrl('/api/upload-file'), body, 'application/json');
  if (!staged.path) throw new Error(t('error.badResponse'));
  item.path = staged.path;
}

function sendPickedFiles(files) {
  const picked = files.filter(Boolean);
  // Pinned now: the user is free to open another session while this runs.
  const session = state.currentSession;
  if (!picked.length || !session) return;
  // Images keep the clipboard route (a pasted picture is what an agent wants to
  // *see*); anything else can only be referenced by path. Several files can't
  // use the clipboard at all — it holds one picture.
  const asImage = picked.length === 1 && picked[0].type.startsWith('image/');
  enqueueUploads('terminal', picked.map((file) => ({
    name: file.name,
    total: file.size,
    session,
    send: (item) => (asImage ? sendImageForPaste(item, file) : sendFileForReference(item, file)),
    ...(!asImage && file.size > UPLOAD_MAX_BYTES ? { status: 'failed', error: t('toast.fileTooLarge') } : {}),
  })), deliverToTerminal);
}

/* Type the references in one go once the batch is through, not one by one as
   files land: the user keeps typing meanwhile, and five insertions would be
   scattered through their sentence.

   If they have moved on to another session (or the connection is down), typing
   would hit the wrong prompt or vanish — so keep the paths and offer them from
   the tray when that session is back on screen. */
function deliverToTerminal(done) {
  const { session } = done[0];
  const onScreen = state.currentView === 'terminal' && state.wsReady && state.currentSession?.id === session.id;
  if (!onScreen) {
    for (const item of done) updateUpload(item, { reference: item.path });
    return;
  }
  if (done[0].clipboard) {
    sendWsInput('\x16');
    showToast(t('toast.imagePasted'));
    return;
  }
  typePathReferences(done.map((item) => item.path));
}

function typePathReferences(paths) {
  paths.forEach(sendPathReference);
  showToast(paths.length > 1 ? t('toast.filesPathsSent', { n: paths.length }) : t('toast.filePathSent'));
}

function insertWaitingReferences() {
  const waiting = referencesForOpenSession();
  if (!waiting.length || !state.wsReady) return;
  // Otherwise the sheet would hide the prompt the paths just went into.
  closeFilesSheet();
  typePathReferences(waiting.map((item) => item.reference));
  for (const item of waiting) updateUpload(item, { reference: null });
  settleUploads();
}

/* Desktop browsers can drop files straight onto the terminal. The drop still
   uploads — the browser never reveals a local path — so it lands in exactly the
   same place the picker does. */
function setupFileDrop() {
  const view = el('view-terminal');
  const overlay = el('drop-overlay');
  if (!view || !overlay) return;
  // dragenter/dragleave fire for every child the pointer crosses, so a counter
  // is what keeps the overlay from flickering mid-drag.
  let depth = 0;
  const hasFiles = (event) => Array.from(event.dataTransfer?.types || []).includes('Files');
  const reset = () => { depth = 0; overlay.hidden = true; };

  view.addEventListener('dragenter', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    depth += 1;
    overlay.hidden = false;
  });
  view.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return;
    // Without preventDefault on dragover the browser refuses the drop and
    // navigates to the file instead.
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  });
  view.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (!depth) overlay.hidden = true;
  });
  view.addEventListener('drop', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    reset();
    sendPickedFiles(Array.from(event.dataTransfer.files || []));
  });
  // A drag that ends outside the window never fires drop, and dragend doesn't
  // reach us at all when the source is another app — so also clear on leaving.
  window.addEventListener('dragend', reset);
  window.addEventListener('blur', reset);
}

function setupFilePicker() {
  const input = el('file-input');
  const button = el('file-btn');
  if (!input || !button) return;
  // A plain click keeps the tap a genuine user gesture, which iOS requires
  // before it will open the picker (same reason keyboard-btn avoids bindTap).
  button.addEventListener('click', () => input.click());
  input.addEventListener('change', () => {
    const files = Array.from(input.files || []);
    // Clear first: picking the same file twice otherwise fires no change event.
    input.value = '';
    sendPickedFiles(files);
  });
}

// ---- Session files: browse / download / upload ----------------------------
/* The files live on the machine that RUNS the session (for a relayed session
   that is the upstream host — this server only passes the bytes through), and
   only under that session's pane directories. A download is a plain link the
   browser's own download manager takes over; an upload streams the raw file
   (XHR, for progress) into the folder being viewed. */

const SHOW_HIDDEN_KEY = 'tmux-desk-web-files-hidden';
const FOLDER_SVG = '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M3 6.5A2.5 2.5 0 0 1 5.5 4H10l2 2h6.5A2.5 2.5 0 0 1 21 8.5v8A2.5 2.5 0 0 1 18.5 19h-13A2.5 2.5 0 0 1 3 16.5v-10Z"/></svg>';
const FILE_SVG = '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M6 2h7l5 5v13a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Z"/><path d="M13 2v5h5"/></svg>';

function showHiddenFiles() {
  try { return localStorage.getItem(SHOW_HIDDEN_KEY) === '1'; } catch { return false; }
}

function setShowHiddenFiles(value) {
  try { localStorage.setItem(SHOW_HIDDEN_KEY, value ? '1' : '0'); } catch { /* private mode */ }
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

function displayPath(value) {
  return String(value || '').replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~');
}

function baseName(value) {
  const trimmed = String(value || '').replace(/\/+$/, '');
  return trimmed.slice(trimmed.lastIndexOf('/') + 1) || '/';
}

function filesErrorMessage(error) {
  const message = error?.message || '';
  // A host that predates the file endpoints answers the generic 404.
  return /未知接口/.test(message) ? t('files.unsupported') : (message || t('error.requestFailed'));
}

function openFilesSheet() {
  if (!state.currentSession) return;
  el('files-modal').hidden = false;
  placeUploadTray();
  const sameSession = state.files.sessionId === state.currentSession.id && state.files.path;
  // Reopening returns to the folder the user was in, if it still exists.
  loadFilesDir(sameSession ? state.files.path : null, { fallbackToRoot: Boolean(sameSession) });
}

function closeFilesSheet() {
  el('files-modal').hidden = true;
  el('files-drop').hidden = true;
  state.files.selected = null;
  placeUploadTray();
}

/* quiet: refresh the folder on screen without disturbing it — same scroll
   position, same selected row, and a failure leaves the old listing up. */
async function loadFilesDir(dir, { fallbackToRoot = false, quiet = false } = {}) {
  const session = state.currentSession;
  if (!session) return;
  const files = state.files;
  files.token += 1;
  const token = files.token;
  if (files.sessionId !== session.id) {
    Object.assign(files, { sessionId: session.id, path: null, parent: null, entries: [] });
  }
  if (!quiet) {
    files.loading = true;
    files.error = null;
    files.selected = null;
    renderFilesList();
  }
  try {
    const params = { session: session.id };
    if (dir) params.path = dir;
    const body = await fetchJson(apiUrl('/api/files/list', params));
    if (token !== files.token) return;
    Object.assign(files, {
      path: body.path,
      parent: body.parent || null,
      entries: Array.isArray(body.entries) ? body.entries : [],
      loading: false,
      error: null,
    });
  } catch (error) {
    if (token !== files.token || quiet) return;
    if (dir && fallbackToRoot) {
      loadFilesDir(null);
      return;
    }
    files.loading = false;
    files.error = filesErrorMessage(error);
  }
  renderFilesList();
  if (!quiet) el('files-list').scrollTop = 0;
}

function fileMeta(entry) {
  const parts = [];
  if (!entry.isDir) parts.push(formatBytes(entry.size));
  if (entry.mtime) {
    const date = new Date(entry.mtime);
    parts.push(date.toLocaleString(getLocale() === 'en' ? 'en-US' : 'zh-CN', {
      month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
    }));
  }
  return parts.join(' · ');
}

function fileActionButton(label, handler, primary = false) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `btn btn-sm ${primary ? 'primary' : 'secondary'}`;
  button.textContent = label;
  button.addEventListener('click', (event) => { event.stopPropagation(); handler(); });
  return button;
}

function createFileRowEl(entry) {
  const row = document.createElement('div');
  row.className = `file-row${entry.isDir ? ' dir' : ''}${entry.hidden ? ' dim' : ''}`;
  row.setAttribute('role', 'listitem');
  if (entry.isDir) row.dataset.dir = entry.path;
  const main = document.createElement('button');
  main.type = 'button';
  main.className = 'file-row-main';
  const iconBox = document.createElement('span');
  iconBox.className = 'file-row-icon';
  iconBox.innerHTML = entry.isDir ? FOLDER_SVG : FILE_SVG;
  const text = document.createElement('span');
  text.className = 'file-row-text';
  const name = document.createElement('span');
  name.className = 'file-row-name';
  name.textContent = entry.name;
  const meta = document.createElement('span');
  meta.className = 'file-row-meta';
  meta.textContent = fileMeta(entry);
  text.append(name, meta);
  main.append(iconBox, text);
  if (entry.isDir) {
    const chevron = document.createElement('span');
    chevron.className = 'file-row-chevron';
    chevron.textContent = '›';
    chevron.setAttribute('aria-hidden', 'true');
    main.append(chevron);
  }
  main.addEventListener('click', () => {
    if (entry.isDir) { loadFilesDir(entry.path); return; }
    state.files.selected = state.files.selected === entry.path ? null : entry.path;
    renderFilesList();
  });
  row.append(main);
  if (!entry.isDir && state.files.selected === entry.path) {
    row.classList.add('selected');
    const actions = document.createElement('div');
    actions.className = 'file-row-actions';
    actions.append(
      fileActionButton(t('files.download'), () => downloadSessionFile(entry), true),
      fileActionButton(t('files.reference'), () => referenceSessionFile(entry)),
      fileActionButton(t('files.copyPath'), () => copySessionPath(entry)),
    );
    row.append(actions);
  }
  return row;
}

function filesMessage(text, { retry = false } = {}) {
  const box = document.createElement('div');
  box.className = 'files-message';
  const line = document.createElement('p');
  line.textContent = text;
  box.append(line);
  if (retry) {
    const button = fileActionButton(t('common.retry'), () => loadFilesDir(state.files.path));
    box.append(button);
  }
  return box;
}

function renderFilesList() {
  const files = state.files;
  const list = el('files-list');
  const pathLabel = el('files-path');
  // RTL so a long path truncates at its start; the LRM keeps "~/" in front.
  pathLabel.textContent = files.path ? `‎${displayPath(files.path)}` : '';
  pathLabel.title = files.path || '';
  const rows = [];
  if (files.parent) {
    const up = document.createElement('div');
    up.className = 'file-row dir up';
    up.dataset.dir = files.parent;
    const main = document.createElement('button');
    main.type = 'button';
    main.className = 'file-row-main';
    main.innerHTML = '<span class="file-row-icon file-row-up" aria-hidden="true">‹</span>';
    const text = document.createElement('span');
    text.className = 'file-row-text';
    const name = document.createElement('span');
    name.className = 'file-row-name';
    name.textContent = t('files.up');
    const meta = document.createElement('span');
    meta.className = 'file-row-meta';
    meta.textContent = baseName(files.parent);
    text.append(name, meta);
    main.append(text);
    main.addEventListener('click', () => loadFilesDir(files.parent));
    up.append(main);
    rows.push(up);
  }
  if (files.loading && !files.entries.length) {
    rows.push(filesMessage(t('common.loading')));
  } else if (files.error) {
    rows.push(filesMessage(files.error, { retry: Boolean(files.path) }));
  } else {
    const showHidden = showHiddenFiles();
    const visible = files.entries.filter((entry) => showHidden || !entry.hidden);
    const hiddenCount = files.entries.length - files.entries.filter((entry) => !entry.hidden).length;
    for (const entry of visible) rows.push(createFileRowEl(entry));
    if (!files.entries.length) rows.push(filesMessage(t('files.empty')));
    else if (!visible.length) rows.push(filesMessage(t('files.onlyHidden')));
    if (hiddenCount) {
      const toggle = fileActionButton(
        showHidden ? t('files.hideHidden') : t('files.showHidden', { n: hiddenCount }),
        () => { setShowHiddenFiles(!showHidden); renderFilesList(); },
      );
      toggle.classList.add('files-hidden-toggle');
      rows.push(toggle);
    }
  }
  list.classList.toggle('loading', files.loading);
  list.replaceChildren(...rows);
}

async function downloadSessionFile(entry) {
  if (!state.currentSession) return;
  const url = apiUrl('/api/files/download', { session: state.currentSession.id, path: entry.path });
  try {
    // Check first: a download link that hits an error would make the browser
    // save the error body under the file's name.
    const head = await fetch(url, { method: 'HEAD' });
    if (!head.ok) {
      const response = await fetch(url);
      const body = await response.json().catch(() => null);
      throw new Error(body?.error || t('error.requestFailed'));
    }
  } catch (error) {
    showToast(t('files.downloadFailed') + filesErrorMessage(error));
    return;
  }
  const link = document.createElement('a');
  link.href = url;
  link.download = entry.name;
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
  showToast(t('files.downloadStarted', { name: entry.name }));
}

function referenceSessionFile(entry) {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
    showToast(t('reconnect.disconnected'));
    return;
  }
  closeFilesSheet();
  sendPathReference(entry.path);
  showToast(t('toast.filePathSent'));
}

async function copySessionPath(entry) {
  try {
    await navigator.clipboard.writeText(entry.path);
    showToast(t('toast.copied'));
  } catch {
    // No clipboard API over plain http (not a secure context): fall back to the
    // legacy copy command on a throwaway textarea.
    const area = document.createElement('textarea');
    area.value = entry.path;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    let copied = false;
    try { copied = document.execCommand('copy'); } catch { /* unsupported */ }
    area.remove();
    showToast(copied ? t('toast.copied') : entry.path);
  }
}

function uploadFilesToDir(files, dir) {
  const picked = files.filter(Boolean);
  const session = state.currentSession;
  if (!picked.length || !session || !dir) return;
  enqueueUploads('files', picked.map((file) => ({
    name: file.name,
    total: file.size,
    session,
    dir,
    send: async (item) => {
      const url = apiUrl('/api/files/upload', { session: session.id, dir, name: file.name });
      const saved = await postUpload(item, url, file, 'application/octet-stream');
      item.name = saved.name || item.name; // renamed if the folder already had one
    },
  })), () => {
    // Not while a folder is loading: the refresh would supersede that request
    // and undo the navigation.
    const { sessionId, path, loading } = state.files;
    if (!el('files-modal').hidden && sessionId === session.id && path === dir && !loading) {
      loadFilesDir(dir, { quiet: true });
    }
  });
}

function setupFilesSheet() {
  const modal = el('files-modal');
  const panel = el('files-panel');
  const input = el('files-input');
  if (!modal || !panel || !input) return;
  bindTap(el('files-btn'), openFilesSheet);
  el('files-close').addEventListener('click', closeFilesSheet);
  modal.addEventListener('click', (event) => { if (event.target === modal) closeFilesSheet(); });
  // A plain click keeps the tap a genuine user gesture, which iOS requires
  // before it opens the picker.
  el('files-upload').addEventListener('click', () => {
    if (!state.files.path) return;
    state.files.uploadDir = state.files.path;
    input.click();
  });
  input.addEventListener('change', () => {
    const picked = Array.from(input.files || []);
    // Clear first: picking the same file twice otherwise fires no change event.
    input.value = '';
    uploadFilesToDir(picked, state.files.uploadDir || state.files.path);
    state.files.uploadDir = null;
  });

  // Desktop browsers: drop onto the sheet uploads into the folder row under the
  // pointer, or the folder being viewed. Handled on the whole backdrop, or a
  // drop beside the panel would make the browser navigate to the file.
  let depth = 0;
  let target = null;
  const drop = el('files-drop');
  const hasFiles = (event) => Array.from(event.dataTransfer?.types || []).includes('Files');
  const rowFor = (node) => {
    const row = node?.closest?.('.file-row[data-dir]');
    return row && panel.contains(row) ? row : null;
  };
  const setTarget = (row) => {
    if (target === row) return;
    target?.classList.remove('drop-target');
    target = row;
    target?.classList.add('drop-target');
  };
  const reset = () => { depth = 0; setTarget(null); drop.hidden = true; };
  modal.addEventListener('dragenter', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    depth += 1;
    if (state.files.path) drop.hidden = false;
  });
  modal.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = state.files.path ? 'copy' : 'none';
    const row = rowFor(event.target);
    setTarget(row);
    el('files-drop-text').textContent = t('files.dropHint', { dir: baseName(row ? row.dataset.dir : state.files.path) });
  });
  modal.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (!depth) reset();
  });
  modal.addEventListener('drop', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    const row = rowFor(event.target);
    const dir = row ? row.dataset.dir : state.files.path;
    reset();
    uploadFilesToDir(Array.from(event.dataTransfer.files || []), dir);
  });
  window.addEventListener('dragend', reset);
  window.addEventListener('blur', reset);
}

function setupToolbar() {
  bindTap(el('copy-btn'), openCopyOverlay);
  setupFilePicker();
  setupFileDrop();
  // A plain click (not bindTap) keeps the tap a genuine user gesture so the
  // focus() inside toggleKeyboard reliably raises the soft keyboard; bindTap's
  // touchstart preventDefault is what made the first tap silently fail.
  el('keyboard-btn').addEventListener('click', toggleKeyboard);
  bindTap(el('quickedit-open'), openQuickEdit);
  renderQuickKeys();
  setupQuickball();
  setupFilesSheet();
  setupUploadTray();
}

function sendScrollLine(up, clientX, clientY, rect) {
  const term = state.term;
  if (term.modes.mouseTrackingMode !== 'none') {
    const col = Math.min(term.cols, Math.max(1, Math.floor(((clientX - rect.left) / rect.width) * term.cols) + 1));
    const row = Math.min(term.rows, Math.max(1, Math.floor(((clientY - rect.top) / rect.height) * term.rows) + 1));
    sendWsInput(`\x1b[<${up ? 64 : 65};${col};${row}M`);
  } else {
    term.scrollLines(up ? -1 : 1);
  }
}

function setupTouchScroll() {
  const container = el('terminal-container');
  let startX = 0;
  let startY = 0;
  let lastY = 0;
  let scrolling = false;
  container.addEventListener('touchstart', (event) => {
    if (event.touches.length !== 1) return;
    startX = event.touches[0].clientX;
    startY = event.touches[0].clientY;
    lastY = startY;
    scrolling = false;
  }, { passive: true });
  container.addEventListener('touchmove', (event) => {
    if (!state.term || event.touches.length !== 1) return;
    const touch = event.touches[0];
    if (!scrolling) {
      if (Math.abs(touch.clientY - startY) < TOUCH_SCROLL_SLOP
        && Math.abs(touch.clientX - startX) < TOUCH_SCROLL_SLOP) return;
      scrolling = true;
      lastY = touch.clientY;
    }
    event.preventDefault();
    const rect = container.getBoundingClientRect();
    const rowHeight = rect.height / Math.max(1, state.term.rows);
    const lines = Math.trunc((touch.clientY - lastY) / rowHeight);
    if (!lines) return;
    lastY += lines * rowHeight;
    // 手指下拉（lines > 0）= 内容向上滚 = wheel up
    for (let i = 0; i < Math.abs(lines); i += 1) {
      sendScrollLine(lines > 0, touch.clientX, touch.clientY, rect);
    }
  }, { passive: false });
}

/* How many CSS px the page currently packs into one screen point. 1 normally;
   2 when the page sits at the ~50% zoom iOS remembers between launches. The top
   chrome multiplies its own sizes by this so it keeps its designed *physical*
   size (see the .topbar zoom rule) while the terminal keeps the user's density. */
function applyChromeScale() {
  // screen.width/height don't swap on rotation in iOS, so compare the long edges.
  const screenMax = Math.max(window.screen?.width || 0, window.screen?.height || 0);
  const viewMax = Math.max(window.innerWidth || 0, window.innerHeight || 0);
  const ratio = screenMax > 0 && viewMax > 0 ? viewMax / screenMax : 1;
  // Only ever compensate a zoomed-OUT page, and cap it so a bogus reading can't
  // grow the bar until it swallows the screen.
  const scale = ratio > 1.05 ? Math.min(ratio, 3) : 1;
  document.documentElement.style.setProperty('--chrome-scale', scale.toFixed(3));
}

/* iOS Home Screen web apps get a system "•••" menu painted over the top-left
   corner, on top of the page and outside our stacking context — it hides the
   back chevron and swallows the tap. navigator.standalone is the iOS-only
   signal for that launch mode; the CSS keeps both top bars clear of the corner
   (--ios-corner-gutter) once it's set. */
function applyWebAppChrome() {
  if (navigator.standalone === true) {
    document.documentElement.setAttribute('data-ios-webapp', '');
  }
}

/* Second way out of the terminal, so a corner that some OS decides to cover can
   never strand the session: swipe in from the left edge, iOS-style. Deliberately
   strict — the finger has to start on the edge and travel mostly sideways — so a
   drag that was meant to scroll the terminal doesn't pop the view. */
function setupEdgeSwipeBack() {
  const EDGE_START = 24;
  const COMMIT_DISTANCE = 70;
  const view = el('view-terminal');
  let startX = 0;
  let startY = 0;
  let tracking = false;
  const stop = () => { tracking = false; };
  view.addEventListener('touchstart', (event) => {
    // Shared-session links have no list to go back to (the button is hidden too).
    tracking = event.touches.length === 1
      && !el('back-btn').hidden
      && event.touches[0].clientX <= EDGE_START;
    if (!tracking) return;
    startX = event.touches[0].clientX;
    startY = event.touches[0].clientY;
  }, { capture: true, passive: true });
  view.addEventListener('touchmove', (event) => {
    if (!tracking || event.touches.length !== 1) return;
    const dx = event.touches[0].clientX - startX;
    const dy = event.touches[0].clientY - startY;
    if (dx < COMMIT_DISTANCE || Math.abs(dy) > Math.abs(dx) / 2) return;
    tracking = false;
    backToList();
  }, { capture: true, passive: true });
  view.addEventListener('touchend', stop, { capture: true, passive: true });
  view.addEventListener('touchcancel', stop, { capture: true, passive: true });
}

function setupViewportHandling() {
  let fitFrame = null;
  const onViewportChange = () => {
    applyChromeScale();
    const viewport = window.visualViewport;
    const height = Math.round(viewport?.height || window.innerHeight);
    const offsetTop = Math.round(viewport?.offsetTop || 0);
    el('app').style.height = `${height}px`;
    el('app').style.top = `${offsetTop}px`;
    if (fitFrame !== null) cancelAnimationFrame(fitFrame);
    fitFrame = requestAnimationFrame(() => {
      fitFrame = null;
      fitAndNotify();
    });
  };
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', onViewportChange);
    window.visualViewport.addEventListener('scroll', onViewportChange);
  }
  window.addEventListener('resize', onViewportChange);
  window.addEventListener('orientationchange', () => setTimeout(onViewportChange, 300));
  onViewportChange();
}

function setupStaticHandlers() {
  el('refresh-btn').addEventListener('click', loadSessions);
  el('lang-btn').addEventListener('click', toggleLanguage);
  document.querySelectorAll('.theme-btn').forEach((button) => button.addEventListener('click', toggleTheme));
  el('list-retry-btn').addEventListener('click', loadSessions);
  el('back-btn').addEventListener('click', backToList);
  el('reconnect-btn').addEventListener('click', () => {
    if (state.currentSession) connectWebSocket(state.currentSession.id);
  });
  // Coming back to the foreground after the OS froze/closed the socket: retry
  // immediately instead of waiting out the backoff.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (state.currentView !== 'terminal' || !state.currentSession) return;
    const socketDown = !state.ws || state.ws.readyState > WebSocket.OPEN;
    if (socketDown) connectWebSocket(state.currentSession.id);
    else notifyClientFocus();
  });
  // Tell tmux this client is the active one whenever the tab regains focus, so
  // the shared window resizes to OUR width (window-size=latest) — otherwise a
  // narrower client that typed last leaves a dead strip on the right here.
  window.addEventListener('focus', notifyClientFocus);
  el('window-picker').addEventListener('change', (event) => {
    const windowIndex = Number(event.target.value);
    if (Number.isInteger(windowIndex)) selectWindow(windowIndex);
  });
  el('session-tags-cancel').addEventListener('click', closeSessionTagsModal);
  el('session-tags-form').addEventListener('submit', saveSessionTags);
  el('session-tags-modal').addEventListener('click', (event) => {
    if (event.target === el('session-tags-modal')) closeSessionTagsModal();
  });
  bindTap(el('copy-modal-close'), closeCopyOverlay);
  bindTap(el('copy-modal-selectall'), copyOverlayText);
  el('copy-modal').addEventListener('click', (event) => {
    if (event.target === el('copy-modal')) closeCopyOverlay();
  });
  el('quickedit-close').addEventListener('click', closeQuickEdit);
  el('qk-reset').addEventListener('click', resetQuickKeys);
  el('qk-add-text').addEventListener('submit', addQuickTextKey);
  el('qk-add-combo').addEventListener('submit', addQuickComboKey);
  el('qk-combo-key').addEventListener('input', (event) => setComboDraftKey(event.target.value.slice(-1)));
  el('qk-combo-key').addEventListener('keydown', recordComboKeydown);
  el('qk-combo-named').addEventListener('change', (event) => setComboDraftKey(event.target.value));
  el('quickedit-modal').addEventListener('click', (event) => {
    if (event.target === el('quickedit-modal')) closeQuickEdit();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (!el('session-tags-modal').hidden) closeSessionTagsModal();
    if (!el('copy-modal').hidden) closeCopyOverlay();
    if (!el('quickedit-modal').hidden) closeQuickEdit();
    if (!el('files-modal').hidden) closeFilesSheet();
  });
}

function bootstrap() {
  applyStoredLanguage();
  applyStaticI18n();
  state.share = getShare();
  state.token = state.share ? '' : getToken();
  applySharedSessionMode();
  applyTheme(storedTheme());
  loadQuickKeys();
  setupStaticHandlers();
  setupSessionSearch();
  setupToolbar();
  setupTouchScroll();
  setupEdgeSwipeBack();
  applyWebAppChrome();
  setupViewportHandling();
  setupFullscreen();
  renderWorkspaceFilters();
  // Warm the composite terminal font ahead of the first term.open() so the
  // very first paint doesn't fall back to the browser default monospace
  // font while "Tmux Desk Mono" is still resolving.
  document.fonts?.load?.('13px "Tmux Desk Mono"', 'Aa中。（）').catch(() => {});
  if (!state.token && !state.share) {
    setListState({ loading: false, error: t('error.missingCredential') });
    return;
  }
  loadSessions();
  startListAutoRefresh();
}

document.addEventListener('DOMContentLoaded', bootstrap);
