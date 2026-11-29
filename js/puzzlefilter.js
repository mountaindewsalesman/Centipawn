// Puzzle quality filter for the Practice tab. A puzzle survives only if a human can solve it:
//  1. Short: ≤ MAX_USER_MOVES of your moves (≈5 plies) and it ends in mate, a clear stable material win
//     (≥ MIN_GAIN pawns net, still held a move later), or — for "only move" puzzles — a clear save.
//  2. Unique: the best move beats the second-best by ≥ MIN_GAP win-% (so a human can't "also" find it by
//     accident). Equally winning alternatives (within ALT_TOL %) are accepted as correct, not marked wrong.
//  3. Forced replies: where the line goes on past your first move, the opponent's best defence must stand
//     clearly apart from their second-best (≥ REPLY_GAP win-%); otherwise the puzzle is cut after the move
//     that already cashes in, or dropped.
//  4. Not trivial/hopeless: positions already completely won or lost before the move (win% outside
//     [MIN_WIN, MAX_WIN]) are skipped, as are quiet moves with tiny gaps and lines whose point only appears deep.
// Candidates are pre-filtered cheaply from the stored 2-line analysis (staticOk) and re-validated with a deeper
// search when first shown (judgePuzzle); verdicts are cached in the 'puzzleVerdicts' kv entry, which is versioned
// so changing these rules re-validates everything. Puzzles themselves are derived from games, never stored, so
// "old" puzzles are filtered simply by being regenerated through these rules.
import { winFor } from './evals.js';
import { lineMaterial } from './coach.js';
import { Store } from './storage.js';

export const MAX_USER_MOVES = 3;
export const MIN_GAIN = 2;      // net pawns won along the line
export const MIN_GAP = 15;      // best vs second-best, win-%
export const ALT_TOL = 5;       // moves this close to the best also count as solutions
export const REPLY_GAP = 10;    // opponent's best vs second reply, win-%
export const MIN_WIN = 8;       // before the move: not already lost...
export const MAX_WIN = 93;      // ...or already completely won
export const VERSION = 2;

/** already so won that nothing is left to find (a short forced mate is the exception: that's the puzzle) */
export const tooWon = (ev, w, me) => w > MAX_WIN && !(hasMate(ev, me) && Math.abs(ev.mate) <= MAX_USER_MOVES);
const hasMate = (ev, me) => ev && ev.mate !== undefined && ev.mate !== 0 && (ev.mate > 0) === (me === 'w');

/** cheap check on the stored analysis (2 lines): `me` to move at position `pos` */
export function staticOk(pos, me) {
  const l = pos && pos.lines;
  if (!l || !l[0]) return false;
  const w0 = winFor(l[0].eval, me);
  if (w0 < MIN_WIN || tooWon(l[0].eval, w0, me)) return false;
  if (l[1] && w0 - winFor(l[1].eval, me) < MIN_GAP) return false;
  return true;
}

/**
 * How many of your moves (1..MAX_USER_MOVES) the principal variation needs to reach a mate or a stable material win,
 * or 0 if it only pays off deeper. `pv` is the best line from `fen` (you to move).
 */
export function solutionLength(fen, pv, me, ev) {
  if (!pv || !pv.length) return 0;
  for (let n = 1; n <= MAX_USER_MOVES; n++) {
    const plies = 2 * n - 1; // ends on your move
    if (pv.length < plies) break;
    if (hasMate(ev, me) && Math.abs(ev.mate) <= n) return n;
    const upTo = Math.min(pv.length, plies + 1); // include the opponent's reply
    if (lineMaterial(fen, pv.slice(0, upTo), me, upTo).delta < MIN_GAIN) continue;
    // stable: still ahead after one more exchange of moves
    const more = Math.min(pv.length, plies + 3);
    if (lineMaterial(fen, pv.slice(0, more), me, more).delta >= MIN_GAIN) return n;
  }
  return 0;
}

/**
 * Judge a puzzle from a deeper multipv (≥2) search of its start position.
 * kind: 'fix' | 'punish' | 'attack' | 'defend'. replyLines: optional 2-line search after the first best move
 * (opponent to move), used to check the defence is forced. Returns { ok, n, why }.
 */
export function judgePuzzle(kind, fen, lines, me, replyLines) {
  if (!lines || !lines.length) return { ok: false, why: 'no engine lines' };
  const w0 = winFor(lines[0].eval, me);
  if (w0 < MIN_WIN || tooWon(lines[0].eval, w0, me)) return { ok: false, why: 'already decided' };
  const gap = lines[1] ? w0 - winFor(lines[1].eval, me) : 100;
  if (gap < MIN_GAP) return { ok: false, why: 'best move not clearly best' };
  if (kind === 'defend') return { ok: w0 >= 25, n: 1, why: 'defend' }; // a save: one move that holds
  const n = solutionLength(fen, lines[0].pv, me, lines[0].eval);
  if (!n) {
    // a single clearly-best move that decides the game is still instructive for 'fix'
    if (kind === 'fix' && w0 >= 60 && gap >= 25) return { ok: true, n: 1 };
    return { ok: false, why: 'point only shows deep' };
  }
  if (n === 1) return { ok: true, n };
  if (replyLines && replyLines.length >= 2) {
    const opp = me === 'w' ? 'b' : 'w';
    const r = winFor(replyLines[0].eval, opp) - winFor(replyLines[1].eval, opp);
    // the defender has several about-equal tries: cut the puzzle at your first move if that already cashes in
    if (Math.abs(r) < REPLY_GAP) {
      const one = lineMaterial(fen, lines[0].pv.slice(0, 2), me, 2).delta >= MIN_GAIN;
      return one ? { ok: true, n: 1 } : { ok: false, why: 'opponent replies not forced' };
    }
  }
  return { ok: true, n };
}

// ---- cached verdicts (persisted so a puzzle is only re-searched when the rules change)
let verdicts = null;
export async function loadVerdicts() {
  if (verdicts) return verdicts;
  let v = null;
  try { v = await Store.get('puzzleVerdicts'); } catch { /* storage unavailable */ }
  verdicts = v && v.v === VERSION && v.m ? v : { v: VERSION, m: {} };
  return verdicts;
}
export const verdictFor = (k) => (verdicts ? verdicts.m[k] : undefined);
export async function saveVerdict(k, r) {
  const v = await loadVerdicts();
  v.m[k] = { ok: !!r.ok, n: r.n || 0 };
  try { await Store.set('puzzleVerdicts', v); } catch { /* ignore */ }
}
