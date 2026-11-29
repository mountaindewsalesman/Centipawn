// Shared app state, settings and small UI helpers.
import { Store } from './storage.js';
import { userColorIn } from './games.js';

export const DEFAULTS = {
  names: '',
  account: null, // the account being looked at: a name, '*' for all accounts, null = automatic (yours, else the biggest)
  ccUser: '',
  liUser: '',
  depth: 14,
  batchDepth: 14,
  workers: 0, // 0 = auto
  theme: 'slate',
  autoAnalyze: true,
  sound: true,
  coords: true,
  model: '',
  reviewStyle: 'human', // 'human': errors only count if a player at that level could see them; 'engine': chess.com style
  toggles: { best: false, threat: false, hanging: false, pins: false, loose: false, attacked: false, engine: false, explorer: true },
  lib: { tc: 'all', period: '0', result: 'all', color: 'all', has: 'any', sort: 'date', q: '' },
  ins: { tc: 'all', period: '90' },
  scout: { site: 'chess.com', user: '', n: '30', tc: 'all' },
  explorerBand: 'all',
};

export const S = {
  games: new Map(),
  settings: structuredClone(DEFAULTS),
  pool: null,
  live: null,
  ollamaModels: null,
};

export async function loadSettings() {
  const s = (await Store.get('settings')) || {};
  S.settings = { ...structuredClone(DEFAULTS), ...s, toggles: { ...DEFAULTS.toggles, ...(s.toggles || {}) }, lib: { ...DEFAULTS.lib, ...(s.lib || {}) } };
  // the board overlays (best-move / threat arrows, hanging rings, pin lines, dots) were removed from the UI
  Object.assign(S.settings.toggles, { best: false, threat: false, hanging: false, pins: false, loose: false, attacked: false });
  // one-time move to the new default board for people who never picked one
  if (!s.themeV2) { S.settings.theme = 'slate'; S.settings.themeV2 = true; }
  // one-time move to depth 14 (Chesskit's default) so estimated Elo matches theirs
  if (!s.depthV2) { S.settings.depth = 14; S.settings.batchDepth = 14; S.settings.depthV2 = true; }
  // older versions added every fetched username to "your usernames" automatically; start that list fresh
  if (!s.namesV2) { S.settings.names = ''; S.settings.namesV2 = true; }
  invalidateAccount();
}

export function saveSettings() { return Store.set('settings', S.settings); }

/**
 * Usernames that are *you* — only the ones typed into Settings. (Fetching someone's games no longer
 * makes that account "you".) Used for "you"-wording in reviews.
 */
export function myNames() {
  return new Set((S.settings.names || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean));
}

export function rememberName(n) {
  const names = myNames();
  if (!n || names.has(n.toLowerCase())) return;
  S.settings.names = [...(S.settings.names || '').split(',').map((x) => x.trim()).filter(Boolean), n].join(', ');
}

/** the side of the player whose games these are: the account they were fetched for, else a name from Settings */
function baseColor(game) {
  return game.userColor || userColorIn(game, myNames());
}

/**
 * The side of the game's main player: the account being looked at (top bar) when it played in this game — so a game
 * between two of your accounts is seen from the one you picked — else the account it was fetched for.
 */
export function colorOf(game) {
  const a = currentAccount();
  if (a) {
    const l = a.toLowerCase();
    if ((game.white || '').toLowerCase() === l) return 'w';
    if ((game.black || '').toLowerCase() === l) return 'b';
  }
  return baseColor(game);
}

// ---------------------------------------------------------------- the account being looked at

let acctCache = null;
/** forget the resolved account (games or settings changed) */
export function invalidateAccount() { acctCache = null; }

/**
 * every account in the library — the players whose games were fetched (or a name from Settings) — with how many games
 * they played here (their own, plus games against another account), most first: [{ name, n }]
 */
export function accounts(games = [...S.games.values()]) {
  const m = new Map();
  for (const g of games) {
    const c = baseColor(g);
    if (!c) continue;
    const n = c === 'w' ? g.white : g.black;
    if (!m.has(n.toLowerCase())) m.set(n.toLowerCase(), { name: n, n: 0 });
  }
  for (const g of games) {
    for (const n of [g.white, g.black]) { const a = n && m.get(n.toLowerCase()); if (a) a.n++; }
  }
  return [...m.values()].sort((a, b) => b.n - a.n);
}

/** the account the Games, Insights and Practice tabs show: a name, or '' for all accounts */
export function currentAccount() {
  if (acctCache !== null) return acctCache;
  const a = S.settings.account;
  let r = '';
  if (a !== '*') {
    const list = accounts();
    const find = (n) => n && list.find((p) => p.name.toLowerCase() === String(n).toLowerCase());
    // the one picked; else your own (Settings names), else the one with the most games
    const hit = find(a) || list.find((p) => myNames().has(p.name.toLowerCase())) || list[0];
    r = hit ? hit.name : '';
  }
  return (acctCache = r);
}

/** look at another account ('' = all accounts); the other tabs follow */
export function setAccount(name) {
  S.settings.account = name || '*';
  invalidateAccount();
  if (S.settings.ins) S.settings.ins.player = name || '';
  if (S.settings.practice) S.settings.practice.players = name ? [name] : accounts().map((p) => p.name);
  saveSettings();
  emit('account-changed', currentAccount());
}

/** does a game involve this account (either colour)? */
export const playedBy = (g, name) => {
  const l = String(name || '').toLowerCase();
  return !!l && ((g.white || '').toLowerCase() === l || (g.black || '').toLowerCase() === l);
};

/** the side that is *you* (a Settings name), or null */
export function youColorOf(game) {
  return userColorIn(game, myNames());
}

/** display name of the main player (or null) */
export function playerOf(game) {
  const c = colorOf(game);
  return c ? (c === 'w' ? game.white : game.black) : null;
}

/** all main players in the library (the accounts), most games first: [{ name, n }] */
export function mainPlayers(games) {
  return accounts(games);
}

/** is this name one of yours (from Settings)? */
export const isMe = (name) => !!name && myNames().has(String(name).toLowerCase());

/** Practice: is the game one of the selected accounts' games? */
export function practiceGame(g, f) {
  const p = playerOf(g);
  return !!p && (f.players || []).some((n) => n.toLowerCase() === p.toLowerCase());
}

/** Practice: which sides of a game to make puzzles for — the selected player, plus the opponent if asked */
export function practiceSides(g, f) {
  const c = colorOf(g);
  if (!c) return [];
  return f.includeOpp ? [c, c === 'w' ? 'b' : 'w'] : [c];
}

/** does a game belong to the chosen player ('' = everyone)? — their own games, or any game they played in */
export function isPlayer(game, name) {
  if (!name) return true;
  const p = playerOf(game);
  return (!!p && p.toLowerCase() === name.toLowerCase()) || playedBy(game, name);
}

// ---------------------------------------------------------------- practice results
// One shared store for every practice mode: key → { status: 'solved' | 'failed', at, … }

export const practice = { results: {} };
export async function loadPracticeResults() {
  practice.results = (await Store.get('practiceResults')) || {};
  // drop the review-schedule fields an earlier version stored (nothing here is time-based)
  for (const r of Object.values(practice.results)) { delete r.box; delete r.due; delete r.seen; }
  return practice.results;
}
export async function savePracticeResult(key, r) { practice.results[key] = r; await Store.set('practiceResults', practice.results); }
/** the Practice "skip" filter: 'all' | 'solved' (skip solved ones) | 'done' (new only) */
export function skipDone(key, skip) {
  const r = practice.results[key];
  return skip === 'solved' ? !!r && r.status === 'solved' : skip === 'done' ? !!r : false;
}

// ---------------------------------------------------------------- events

export const bus = new EventTarget();
export const emit = (type, detail) => bus.dispatchEvent(new CustomEvent(type, { detail }));
// which account is shown depends on the games in the library
bus.addEventListener('games-changed', () => invalidateAccount());
export const on = (type, fn) => bus.addEventListener(type, (e) => fn(e.detail));

// ---------------------------------------------------------------- dom helpers

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

export function toast(msg, kind = '') {
  const t = document.createElement('div');
  t.className = 'toast ' + kind;
  t.textContent = msg;
  $('#toasts').appendChild(t);
  setTimeout(() => t.remove(), kind === 'err' ? 6000 : 3200);
}

export function fmtDate(ms, withTime = false) {
  const d = new Date(ms);
  const now = new Date();
  const opts = { month: 'short', day: 'numeric' };
  if (d.getFullYear() !== now.getFullYear()) opts.year = 'numeric';
  let s = d.toLocaleDateString(undefined, opts);
  if (withTime) s += ' ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  return s;
}

export function fmtClock(sec) {
  if (sec == null) return '';
  if (sec >= 3600) {
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
    return `${h}:${String(m).padStart(2, '0')}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
  }
  const m = Math.floor(sec / 60), s = sec % 60;
  return sec < 20 ? `${m}:${s.toFixed(1).padStart(4, '0')}` : `${m}:${String(Math.floor(s)).padStart(2, '0')}`;
}

export function fmtTc(tc) {
  if (tc.includes('/')) return `${Math.round(+tc.split('/')[1] / 86400)} day`;
  const [b, i] = tc.split('+').map(Number);
  const base = b >= 60 ? `${b / 60}` : `${b}s`;
  return i ? `${base} | ${i}` : `${base} min`;
}

export function fmtSpent(sec) {
  if (sec == null) return '';
  if (sec < 60) return sec.toFixed(sec < 10 ? 1 : 0) + 's';
  return Math.floor(sec / 60) + 'm' + String(Math.round(sec % 60)).padStart(2, '0');
}

export function accColor(a) {
  if (a == null) return '#555';
  if (a >= 90) return '#81b64c';
  if (a >= 80) return '#a3c14a';
  if (a >= 70) return '#d6b83b';
  if (a >= 60) return '#ee9b3a';
  return '#e2493b';
}

export const TC_ICON = {
  bullet: '<svg viewBox="0 0 24 24" width="15" height="15"><path fill="#e3aa24" d="M14 3l7 7-9 9-4 1 1-4z"/></svg>',
  blitz: '<svg viewBox="0 0 24 24" width="15" height="15"><path fill="#f7c045" d="M13 2L4 14h7l-1 8 9-12h-7z"/></svg>',
  rapid: '<svg viewBox="0 0 24 24" width="15" height="15"><circle cx="12" cy="13" r="8" fill="none" stroke="#81b64c" stroke-width="2.4"/><path d="M12 9v4l3 2" stroke="#81b64c" stroke-width="2.2" fill="none" stroke-linecap="round"/></svg>',
  classical: '<svg viewBox="0 0 24 24" width="15" height="15"><path fill="#c79a5a" d="M7 3h10v3l-4 6 4 6v3H7v-3l4-6-4-6z"/></svg>',
  daily: '<svg viewBox="0 0 24 24" width="15" height="15"><path fill="#f5b041" d="M12 3a9 9 0 1 0 9 9 7 7 0 0 1-9-9z"/></svg>',
  unknown: '<svg viewBox="0 0 24 24" width="15" height="15"><circle cx="12" cy="12" r="7" fill="#777"/></svg>',
};

// ---------------------------------------------------------------- sound
// Plays your own files from assets/sounds/ (move.mp3|wav|ogg, capture.* optional). No files → silent.

let actx = null;
let bank = null; // { move: AudioBuffer|null, capture: AudioBuffer|null, ready: Promise }

async function loadFirst(name) {
  for (const ext of ['wav', 'mp3', 'ogg']) {
    try {
      const r = await fetch(`assets/sounds/${name}.${ext}`, { cache: 'no-cache' });
      if (!r.ok) continue;
      return await actx.decodeAudioData(await r.arrayBuffer());
    } catch { /* try the next format */ }
  }
  return null;
}

function loadBank() {
  if (bank) return bank;
  actx = actx || new AudioContext();
  bank = { move: null, capture: null };
  bank.ready = Promise.all([
    loadFirst('move').then((b) => { bank.move = b; }),
    loadFirst('capture').then((b) => { bank.capture = b; }),
  ]);
  return bank;
}

/** load the sounds up front (called at startup), so the first move isn't silent */
export function preloadSounds() {
  try { loadBank(); } catch { /* audio unavailable */ }
  // browsers start audio suspended until the first click or key press
  const wake = () => { try { if (actx && actx.state === 'suspended') actx.resume(); } catch { /* ignore */ } };
  for (const ev of ['pointerdown', 'keydown']) window.addEventListener(ev, wake, { capture: true });
}

/** the right sound for a move: capture sound for captures, checks and mates; move sound otherwise */
export function playMoveSound(m) {
  if (!m) return;
  const san = m.san || '';
  playSound(m.captured || san.includes('+') || san.includes('#') ? 'capture' : 'move');
}

/** kind: 'move' | 'capture' | 'check' */
export function playSound(kind = 'move') {
  if (!S.settings.sound) return;
  try {
    const b = loadBank();
    if (actx.state === 'suspended') actx.resume();
    const pick = () => ((kind === 'capture' || kind === 'check') && b.capture) || b.move;
    const play = (buf) => {
      const src = actx.createBufferSource();
      src.buffer = buf;
      src.connect(actx.destination);
      src.start();
    };
    if (pick()) return play(pick());
    // still loading: play it as soon as it's ready (unless that takes long enough to sound out of sync)
    const asked = performance.now();
    b.ready.then(() => { if (pick() && performance.now() - asked < 400) play(pick()); });
  } catch { /* audio unavailable */ }
}
