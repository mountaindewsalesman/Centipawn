// Maia-3 (human-like play at any rating), run locally in a worker. See vendor/maia3/.
import { DEFAULT_POSITION } from '../vendor/chess.js';

export const MAIA_STYLES = {
  natural: { label: 'Natural', desc: 'Plays like a typical human at this rating — varied, with the usual mistakes.' },
  steady: { label: 'Steady', desc: 'Sticks to the most typical moves. A bit more consistent (and a bit stronger) than its rating.' },
  wild: { label: 'Wild', desc: 'More erratic: surprising moves, more blunders, more chances for both sides.' },
  aggressive: { label: 'Aggressive', desc: 'Loves checks, captures, pawn storms and going after your king.' },
  solid: { label: 'Solid', desc: 'Castles early, trades pieces and keeps things simple.' },
};
// ---------------------------------------------------------------- ratings
// Maia is trained on Lichess games, so it takes Lichess ratings. Bots in this app are described by a chess.com
// RAPID rating (one "person"), converted with the ChessGoals survey (chessgoals.com/rating-comparison, July 2026),
// which lists the same players' ratings across sites and time controls. Columns:
// chess.com blitz, lichess blitz, lichess bullet, lichess rapid, chess.com rapid.
const CG = [
  [500, 1090, 1060, 1290, 815], [600, 1160, 1120, 1360, 905], [700, 1225, 1180, 1425, 995], [800, 1290, 1240, 1490, 1085],
  [900, 1360, 1305, 1555, 1170], [1000, 1425, 1375, 1615, 1255], [1100, 1490, 1445, 1680, 1340], [1200, 1555, 1515, 1740, 1420],
  [1300, 1620, 1585, 1795, 1500], [1400, 1685, 1660, 1850, 1580], [1500, 1755, 1735, 1905, 1655], [1600, 1820, 1815, 1960, 1730],
  [1700, 1885, 1890, 2015, 1800], [1800, 1950, 1970, 2065, 1870], [1900, 2015, 2050, 2115, 1935], [2000, 2080, 2135, 2165, 1995],
  [2200, 2210, 2300, 2260, 2110], [2400, 2340, 2465, 2355, 2215], [2600, 2475, 2635, 2445, 2300], [2800, 2610, 2800, 2530, 2375],
  [3000, 2745, 2970, 2615, 2430],
];
const COL = { ccBlitz: 0, blitz: 1, bullet: 2, rapid: 3, ccRapid: 4 };

/** piecewise-linear lookup from one column to another, extending the end segments */
function convert(x, from, to) {
  const a = COL[from], b = COL[to];
  let i = 0;
  while (i < CG.length - 2 && x > CG[i + 1][a]) i++;
  const [p, q] = [CG[i], CG[i + 1]];
  return Math.round(p[b] + ((x - p[a]) * (q[b] - p[b])) / (q[a] - p[a]));
}

export const CC_MIN = 400, CC_MAX = 2500; // chess.com rapid range offered for bots

/** chess.com time-control class from base seconds + increment (no clock counts as rapid) */
export function poolOf(tc) {
  if (!tc) return 'rapid';
  const est = tc.base / 1000 + 40 * tc.inc / 1000;
  return est < 180 ? 'bullet' : est < 600 ? 'blitz' : 'rapid';
}

// The same person plays worse with less time. In the survey's reliable middle (chess.com rapid 800–1600) a player's
// Lichess blitz rating is 160–200 below their Lichess rapid one; at the top the pools distort (rapid is deflated),
// so a single offset is used rather than the per-row gap. Bullet gets the same offset: on top of it, the clock
// penalty below applies from the first move, since a 1-minute game is spent under 60 seconds.
const FASTER = 180;

/** the Lichess rating Maia should play at for a chess.com-rapid-rated bot playing in `pool` */
export function maiaElo(ccRapid, pool = 'rapid') {
  return convert(ccRapid, 'ccRapid', 'rapid') - (pool === 'rapid' ? 0 : FASTER);
}

/** a Maia (Lichess-rapid-scale) rating back on the chess.com rapid scale */
export const ccFromMaia = (elo) => Math.max(100, convert(elo, 'rapid', 'ccRapid'));

/** what that bot's chess.com blitz rating would typically be (the same person) */
export const ccBlitzOf = (ccRapid) => Math.max(100, convert(ccRapid, 'ccRapid', 'ccBlitz'));

/**
 * How many rating points a player effectively loses with `sec` seconds left. From the 336-million-move study of
 * chess.com 3+0 games (chess.com/blog/Jordi641/hunting-for-context-in-336-million-blitz-moves): the blunder rate
 * falls about 0.87 percentage points per 100 rating points (24.6% at 800–899 → 7.3% at 2800–2899), and at 2000 it
 * rises from 12.0% (more than a minute left) to 22.7% (last 10 s) — about 1200 points' worth — with every band
 * getting worse below 30 s and again below 10 s. Piecewise: nothing above 60 s, then up to ~150 by 30 s, ~700 by
 * 10 s and ~1700 at 0 (so the last-10-s average is about 1200).
 */
export function clockPenalty(sec) {
  if (sec == null || sec >= 60) return 0;
  if (sec >= 30) return 150 * (60 - sec) / 30;
  if (sec >= 10) return 150 + 550 * (30 - sec) / 20;
  return 700 + 1000 * (10 - Math.max(0, sec)) / 10;
}

// A few workers, so game reviews (one policy per position) don't take long; Play only ever needs one at a time.
const POOL = Math.max(1, Math.min(3, Math.floor((navigator.hardwareConcurrency || 4) / 3)));
const workers = [];
let seq = 0;
const pending = new Map();

function spawn() {
  const w = new Worker(new URL('./maia-worker.js', import.meta.url), { type: 'module' });
  w.busy = 0;
  w.onmessage = (e) => {
    const p = pending.get(e.data.id);
    if (!p) return;
    pending.delete(e.data.id);
    w.busy--;
    if (e.data.error) p.reject(new Error(e.data.error)); else p.resolve(e.data);
  };
  w.onerror = (e) => {
    for (const [id, p] of pending) if (p.w === w) { pending.delete(id); p.reject(new Error(e.message || 'Maia failed to load')); }
    workers.splice(workers.indexOf(w), 1);
  };
  workers.push(w);
  return w;
}

/** the least busy worker (spawning up to POOL of them) */
function ensure() {
  const idle = workers.find((w) => !w.busy);
  if (idle) return idle;
  if (workers.length < POOL) return spawn();
  return workers.reduce((a, b) => (b.busy < a.busy ? b : a));
}

function ask(msg) {
  const w = ensure();
  const id = ++seq;
  w.busy++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, w });
    w.postMessage({ id, ...msg });
  });
}

/** start loading the model early (e.g. when the Play tab opens) */
export function warmMaia() { try { if (!workers.length) spawn(); } catch { /* ignore */ } }

/** UCI history for Maia: only meaningful from the standard start position */
export function maiaHistory(startFen, ucis) {
  const std = (f) => f.split(' ').slice(0, 4).join(' ');
  return startFen && std(startFen) === std(DEFAULT_POSITION) ? ucis.slice() : undefined;
}

/**
 * Maia's move for the side to move. elo: its rating; oppElo: its opponent's (defaults to the same).
 * Resolves to { move (uci), policy: [[uci, prob]…], value: { win, draw, loss } }.
 */
export function maiaMove({ fen, history, elo, oppElo = elo, style = 'natural' }) {
  return ask({ fen, history, eloSelf: elo, eloOppo: oppElo, style });
}

/**
 * How likely a human at `elo` (playing someone rated `oppElo`) is to play each legal move.
 * Resolves to { policy: [[uci, prob]…] best first, value: { win, draw, loss } }.
 */
export function maiaPolicy({ fen, history, elo, oppElo = elo }) {
  return ask({ kind: 'policy', fen, history, eloSelf: elo, eloOppo: oppElo });
}

/**
 * The (Lichess-scale) rating Maia should model one side of a reviewed game at, from the ratings in the game.
 * chess.com ratings are converted with the same survey table as the bots; a missing rating borrows the opponent's.
 */
export function reviewElo(game, color) {
  const own = +(color === 'w' ? game.whiteElo : game.blackElo) || 0;
  const r = own || +(color === 'w' ? game.blackElo : game.whiteElo) || 0;
  if (!r) return 1500;
  const cc = /chess\.com/i.test(`${game.source || ''} ${(game.headers && game.headers.Site) || ''}`);
  let elo = r;
  if (cc) elo = game.timeClass === 'bullet' ? convert(r, 'ccBlitz', 'bullet') : game.timeClass === 'blitz' ? convert(r, 'ccBlitz', 'blitz') : convert(r, 'ccRapid', 'rapid');
  return Math.max(500, Math.min(2700, Math.round(elo)));
}
