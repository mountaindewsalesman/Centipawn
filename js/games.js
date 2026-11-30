// Game model + importers: PGN (single or multi-game), FEN, chess.com and lichess public APIs.
import { Chess, DEFAULT_POSITION } from '../vendor/chess.js';

/** stable short hash for ids */
function hash(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(36);
}

export function timeClassOf(tc) {
  if (!tc || tc === '-' || tc === '?') return 'unknown';
  if (tc.includes('/')) return 'daily';
  const [base, inc] = tc.split('+').map(Number);
  const est = (base || 0) + 40 * (inc || 0);
  if (est < 180) return 'bullet';
  if (est < 480) return 'blitz';
  if (est < 1500) return 'rapid';
  return 'classical';
}

function parseClock(comment) {
  const m = /\[%clk\s+(\d+):(\d+):(\d+(?:\.\d+)?)\]/.exec(comment || '');
  return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : null;
}

function parseDate(h) {
  const d = (h.UTCDate || h.Date || '').replace(/\?/g, '');
  const t = (h.UTCTime || h.EndTime || h.StartTime || '00:00:00').replace(/[^\d:]/g, '');
  const m = /^(\d{4})\.(\d{2})\.(\d{2})$/.exec(d);
  if (!m) return null;
  const ms = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${t.length >= 5 ? t.padEnd(8, ':00').slice(0, 8) : '00:00:00'}Z`);
  return Number.isNaN(ms) ? null : ms;
}

const clean = (v) => (v && v !== '?' && v !== '????.??.??' ? v : '');

/** split a PGN file containing many games */
export function splitPgn(text) {
  const t = text.replace(/\r\n?/g, '\n').replace(/^﻿/, '').trim();
  if (!t) return [];
  const parts = t.split(/\n\s*\n(?=\s*\[Event\s)/);
  if (parts.length > 1) return parts.map((p) => p.trim()).filter(Boolean);
  // fall back: games separated by a result token followed by a header block
  return t.split(/(?<=(?:1-0|0-1|1\/2-1\/2|\*)\s*)\n\s*\n(?=\s*\[)/).map((p) => p.trim()).filter(Boolean);
}

/** build a game record from PGN text */
export function gameFromPgn(pgn, extra = {}) {
  const c = new Chess();
  c.loadPgn(pgn);
  const h = c.getHeaders();
  const hist = c.history({ verbose: true });
  const startFen = hist.length ? hist[0].before : (h.FEN || DEFAULT_POSITION);
  const comments = new Map(c.getComments().map((x) => [x.fen, x.comment]));
  const moves = hist.map((m) => ({
    san: m.san, uci: m.lan, from: m.from, to: m.to, color: m.color, piece: m.piece,
    captured: m.captured || null, before: m.before, after: m.after,
    clock: parseClock(comments.get(m.after)),
  }));
  const white = clean(h.White) || 'White', black = clean(h.Black) || 'Black';
  const date = extra.date || parseDate(h) || Date.now();
  const tc = clean(h.TimeControl);
  // keep only headers + main line (strip engine annotations from foreign sources)
  const game = {
    id: extra.id || hash(white + black + date + moves.map((m) => m.uci).join('')),
    source: extra.source || 'pgn',
    pgn: c.pgn(),
    headers: h,
    white, black,
    whiteElo: +h.WhiteElo || null,
    blackElo: +h.BlackElo || null,
    result: clean(h.Result) || '*',
    termination: clean(h.Termination),
    date,
    timeControl: tc,
    timeClass: extra.timeClass || timeClassOf(tc),
    url: extra.url || (/^https?:/.test(h.Link || h.Site || '') ? (h.Link || h.Site) : ''),
    event: clean(h.Event),
    startFen,
    moves,
    analysis: null,
    importedAt: Date.now(),
    ...extra,
  };
  return game;
}

export function gameFromFen(fen) {
  const c = new Chess();
  c.load(fen.trim()); // throws on invalid FEN
  return {
    id: 'fen-' + hash(fen + Date.now()),
    source: 'fen', pgn: '', headers: { FEN: c.fen(), SetUp: '1' },
    white: 'White', black: 'Black', whiteElo: null, blackElo: null, result: '*',
    date: Date.now(), timeControl: '', timeClass: 'unknown', url: '', event: 'Position',
    startFen: c.fen(), moves: [], analysis: null, importedAt: Date.now(),
  };
}

/** parse arbitrary pasted text: one/many PGNs, a FEN, or a bare move list */
export function parseAnyText(text) {
  const t = text.trim();
  if (!t) return [];
  const fenLike = /^([rnbqkpRNBQKP1-8]+\/){7}[rnbqkpRNBQKP1-8]+(\s+[wb](\s+[-KQkq]+(\s+[-a-h1-8]+(\s+\d+\s+\d+)?)?)?)?$/;
  if (fenLike.test(t)) {
    const parts = t.split(/\s+/);
    const fen = [parts[0], parts[1] || 'w', parts[2] || '-', parts[3] || '-', parts[4] || '0', parts[5] || '1'].join(' ');
    return [gameFromFen(fen)];
  }
  const out = [], errors = [];
  for (const p of splitPgn(t)) {
    try { out.push(gameFromPgn(p)); } catch (e) { errors.push(e.message); }
  }
  if (!out.length) throw new Error(errors[0] || 'Could not read that as PGN or FEN.');
  return out;
}

/** user's colour in a game, given a set of known usernames (lowercase) */
export function userColorIn(game, names) {
  const w = game.white.toLowerCase(), b = game.black.toLowerCase();
  if (names.has(w)) return 'w';
  if (names.has(b)) return 'b';
  return null;
}

export function resultFor(game, color) {
  if (!color) return null;
  if (game.result === '1/2-1/2') return 'draw';
  if (game.result === '1-0') return color === 'w' ? 'win' : 'loss';
  if (game.result === '0-1') return color === 'b' ? 'win' : 'loss';
  return null;
}

// ---------------------------------------------------------------- network

/**
 * fetch a public API straight from the browser (api.chess.com and lichess.org both allow cross-origin requests).
 * Retries a couple of times on rate limits / hiccups; throws errors that say what actually went wrong.
 */
/**
 * Optional relay (Settings → "chess.com relay"): the user's own Google Apps Script web app (tools/chess-relay.gs).
 * Used only when the browser can't reach the API directly, e.g. a school/work web filter breaks the request.
 */
let relayUrl = '';
let directBroken = false; // once a direct request fails this session, go straight to the relay
export function setRelay(url) { relayUrl = (url || '').trim(); }

async function viaRelay(url, opts) {
  const accept = opts.headers && (opts.headers.Accept || opts.headers.accept);
  const q = `${relayUrl}${relayUrl.includes('?') ? '&' : '?'}url=${encodeURIComponent(url)}${accept ? '&accept=' + encodeURIComponent(accept) : ''}`;
  let r;
  try { r = await fetch(q, { redirect: 'follow' }); } catch {
    throw Object.assign(new Error('The chess.com relay could not be reached either. Check the relay URL in Settings, or that the filter allows script.google.com.'), { network: true });
  }
  let j;
  try { j = await r.json(); } catch {
    throw new Error('The relay sent back something unexpected. Re-check its deployment: "Execute as: Me", "Who has access: Anyone", and copy the /exec URL.');
  }
  return new Response(j.body, { status: j.status >= 200 && j.status <= 599 ? j.status : 502, headers: { 'Content-Type': j.contentType || 'text/plain' } });
}

export async function apiFetch(url, opts = {}) {
  const host = new URL(url).hostname;
  if (relayUrl && directBroken) return viaRelay(url, opts);
  if (location.protocol === 'file:') {
    throw new Error('This page was opened from a file, which browsers block from reaching ' + host + '. Open the hosted site (https://mountaindewsalesman.github.io/centipawn/) or run `python3 -m http.server` in this folder instead.');
  }
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 30000);
    try {
      const r = await fetch(url, { ...opts, signal: ctl.signal });
      clearTimeout(timer);
      if (r.status === 429 && attempt < 2) { await new Promise((res) => setTimeout(res, 1500 * (attempt + 1))); continue; }
      return r;
    } catch (e) {
      clearTimeout(timer);
      lastErr = e;
      if (attempt < 2) await new Promise((res) => setTimeout(res, 600));
    }
  }
  const timedOut = lastErr && lastErr.name === 'AbortError';
  if (relayUrl && !timedOut) { directBroken = true; return viaRelay(url, opts); }
  throw Object.assign(new Error(timedOut
    ? `${host} took too long to answer. Try again in a moment.`
    : `Could not reach ${host}. Check your internet connection; a VPN, firewall, school/work web filter, or ad/privacy blocker extension may be blocking the request.`), { network: true, host });
}

// ---------------------------------------------------------------- chess.com

/** fetch games from the chess.com public API that ended in the last `days` days */
/**
 * opts.limit: stop once this many games are found, reading the newest months first (Scout: "last N games", however
 * long ago they were played). opts.timeClass: only games of this time class count.
 */
export async function fetchChessCom(username, days, onProgress = () => {}, opts = {}) {
  // accept a pasted profile link or "@name", ignore stray spaces/case
  const u = username.trim().replace(/^.*chess\.com\/(?:member|players?)\//i, '').replace(/^@/, '').replace(/[/?#].*$/, '').trim().toLowerCase();
  if (!u) throw new Error('Enter a chess.com username.');
  days = Math.max(1, Math.floor(+days) || 30);
  const r = await apiFetch(`https://api.chess.com/pub/player/${encodeURIComponent(u)}/games/archives`);
  if (r.status === 404) throw new Error(`chess.com user "${username}" not found.`);
  if (!r.ok) throw new Error(r.status === 429 ? 'chess.com is rate-limiting requests; wait a minute and retry.' : `chess.com returned ${r.status}. Try again in a minute.`);
  let archives = [];
  try { archives = (await r.json()).archives || []; } catch { throw new Error('chess.com sent a reply the app could not read. Try again in a minute.'); }
  const since = opts.since || Date.now() - days * 86400000; // opts.since (ms): only games after it (Fetch recent)
  const sinceMonth = new Date(since);
  const wanted = archives.filter((url) => {
    const m = /(\d{4})\/(\d{2})$/.exec(url);
    if (!m) return false;
    return +m[1] > sinceMonth.getUTCFullYear() || (+m[1] === sinceMonth.getUTCFullYear() && +m[2] >= sinceMonth.getUTCMonth() + 1);
  });
  const games = [];
  let failed = 0;
  const limit = opts.limit || Infinity;
  if (opts.limit) wanted.reverse();
  for (let i = 0; i < wanted.length && games.length < limit; i++) {
    onProgress(opts.limit ? `Fetching ${wanted[i].slice(-7)} · ${games.length} of ${limit} games so far…` : `Fetching ${wanted[i].slice(-7)} (${i + 1}/${wanted.length})…`);
    const res = await apiFetch(wanted[i]);
    if (!res.ok) { failed++; continue; }
    let j;
    try { j = await res.json(); } catch { failed++; continue; }
    for (const g of j.games || []) {
      if (g.rules !== 'chess' || !g.pgn || g.end_time * 1000 < since || (opts.since && g.end_time * 1000 <= opts.since)) continue;
      if (opts.timeClass && opts.timeClass !== 'all' && (g.time_class === 'daily' ? 'daily' : g.time_class) !== opts.timeClass) continue;
      try {
        const game = gameFromPgn(g.pgn, {
          id: 'cc-' + (g.uuid || hash(g.url)),
          source: 'chess.com',
          url: g.url,
          date: g.end_time * 1000,
          timeClass: g.time_class === 'daily' ? 'daily' : g.time_class,
          chesscomAccuracy: g.accuracies ? { w: g.accuracies.white, b: g.accuracies.black } : null,
          rated: g.rated,
        });
        game.userColor = g.white.username.toLowerCase() === u ? 'w' : g.black.username.toLowerCase() === u ? 'b' : null;
        games.push(game);
      } catch { /* skip unreadable games */ }
    }
  }
  if (failed && !games.length) throw new Error(`chess.com did not return ${failed === 1 ? 'the month' : 'any of the months'} of games (HTTP errors). Try again in a minute.`);
  return games.sort((a, b) => b.date - a.date);
}

// ---------------------------------------------------------------- lichess

export async function fetchLichess(username, days, onProgress = () => {}, opts = {}) {
  const u = username.trim();
  if (!u) throw new Error('Enter a lichess username.');
  const since = opts.since ? opts.since + 1 : Date.now() - days * 86400000;
  onProgress('Fetching lichess games…');
  const r = await apiFetch(`https://lichess.org/api/games/user/${encodeURIComponent(u)}?since=${since}&max=300&clocks=true&opening=false&evals=false`, {
    headers: { Accept: 'application/x-chess-pgn' },
  });
  if (r.status === 404) throw new Error(`lichess user "${username}" not found.`);
  if (r.status === 429) throw new Error('lichess is rate-limiting requests; wait a minute and retry.');
  if (!r.ok) throw new Error(`lichess returned ${r.status}.`);
  const text = await r.text();
  const games = [];
  for (const p of splitPgn(text)) {
    try {
      const g = gameFromPgn(p, { source: 'lichess' });
      const site = g.headers.Site || '';
      if (/lichess\.org\/(\w{8})/.test(site)) { g.id = 'li-' + RegExp.$1; g.url = site; }
      const variant = g.headers.Variant;
      if (variant && variant !== 'Standard') continue;
      g.userColor = g.white.toLowerCase() === u.toLowerCase() ? 'w' : g.black.toLowerCase() === u.toLowerCase() ? 'b' : null;
      games.push(g);
    } catch { /* skip */ }
  }
  return games;
}

/** import a single lichess game from its URL */
export async function fetchLichessGame(url) {
  const m = /lichess\.org\/(\w{8})/.exec(url);
  if (!m) throw new Error('Not a lichess game link.');
  const r = await apiFetch(`https://lichess.org/game/export/${m[1]}?clocks=true&evals=false`, { headers: { Accept: 'application/x-chess-pgn' } });
  if (!r.ok) throw new Error(`lichess returned ${r.status}.`);
  const g = gameFromPgn(await r.text(), { source: 'lichess', id: 'li-' + m[1], url: `https://lichess.org/${m[1]}` });
  return g;
}
