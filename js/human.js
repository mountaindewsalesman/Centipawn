// Gathers the human data the review needs (see practical.js for how it's used), after or alongside the engine pass:
//  1. Maia's move probabilities for every position, at the rating of the side to move — the "what players at your
//     level play" box and how hard a move is *for you* (information only; it never changes a verdict).
//  2. For each move the engine dislikes: the same at a fixed strong level (REF_ELO) for the positions that matter,
//     the follow-up moves the engine's lines need (at both levels), a few extra engine searches (the replies strong
//     players and players at the opponent's level would make, the mover's natural alternatives), and what the
//     opponent was threatening.
// It covers every judgement style (objective, relative to the players' ratings, engine-strict), so switching styles
// is only a re-score. Everything is stored on the engine positions, so reviews can be re-scored later without Maia
// or the engine.
import { Chess } from '../vendor/chess.js';
import { maiaPolicy, maiaHistory, reviewElo } from './maia.js';
import { fromEngine, winFor } from './evals.js';
import { cashIn } from './coach.js';
import { REF_ELO } from './practical.js';

export const HUMAN_VERSION = 3;

/** does a saved analysis carry human data from this version? */
export const hasHuman = (a) => !!(a && a.positions && a.positions[0] && a.positions[0].hm && a.positions[0].hm.v === HUMAN_VERSION);

const KEEP = 0.01; // policy entries stored per position (plus the moves the review refers to)
const FLAG = 4; // engine win% loss from which a move gets the extra data

const opp = (c) => (c === 'w' ? 'b' : 'w');

export function gameElos(game) {
  return { w: reviewElo(game, 'w'), b: reviewElo(game, 'b') };
}

/** Maia's policy for every position of the game (index i = position before move i; the last one is the final position) */
export function policyPass(game, elo, onProgress) {
  const fens = [game.startFen, ...game.moves.map((m) => m.after)];
  const ucis = game.moves.map((m) => m.uci);
  let done = 0;
  return Promise.all(fens.map(async (fen, i) => {
    let pol = null;
    try {
      if (new Chess(fen).moves().length) {
        const turn = fen.split(' ')[1];
        pol = (await maiaPolicy({ fen, history: maiaHistory(game.startFen, ucis.slice(0, i)), elo: elo[turn], oppElo: elo[opp(turn)] })).policy;
      }
    } catch (e) { console.warn('maia', e); }
    done++;
    if (onProgress) onProgress(done / fens.length);
    return pol;
  }));
}

/** the position with the other side to move (what would they do if it were their turn?) — null if in check */
export function nullMoveFen(fen) {
  try {
    if (new Chess(fen).inCheck()) return null;
    const parts = fen.split(' ');
    parts[1] = opp(parts[1]);
    parts[3] = '-';
    const c = new Chess(parts.join(' '));
    return c.moves().length ? c.fen() : null;
  } catch { return null; }
}

/** a policy as a small { uci: p } map: the likely moves plus the ones the review refers to */
function trim(policy, keep = [], min = KEEP) {
  const out = {};
  (policy || []).forEach(([u, p], k) => { if (p >= min || k < 3 || keep.includes(u)) out[u] = +p.toFixed(4); });
  return out;
}

const pOf = (policy, u) => { const hit = policy && policy.find((x) => x[0] === u); return hit ? +hit[1].toFixed(4) : 0; };

/** the popular moves of a policy: up to ~90% of the probability, at most `max` */
function popular(policy, max = 5) {
  const out = [];
  let cum = 0;
  for (const [u, p] of policy || []) {
    if (out.length >= max || (cum >= 0.9 && p < 0.08)) break;
    out.push(u);
    cum += p;
  }
  return out;
}

/** the replies worth evaluating: what strong players would play, what players at this level would, the engine's */
function pickReplies(strong, own, must) {
  const out = popular(strong, 5);
  for (const u of [...popular(own, 4), ...must]) if (u && !out.includes(u)) out.push(u);
  return out.slice(0, 10);
}

/**
 * The critical moves of a line for the side that starts it: its first move and that side's later moves up to where
 * the line cashes in (at most three). Returns Maia's probability of each at the strong reference level (ps) and at
 * the playing side's own rating (py), and the cash-in length n.
 */
async function lineAt(game, prefix, fen, pv, mateIn, elo, firstRef, firstOwn) {
  const n = cashIn(fen, pv, mateIn);
  const side = fen.split(' ')[1];
  const plies = [0];
  for (let k = 2; k < n && plies.length < 3; k += 2) plies.push(k);
  const c = new Chess(fen);
  const ps = [], py = [];
  let k = 0;
  for (const target of plies) {
    while (k < target) {
      try { c.move({ from: pv[k].slice(0, 2), to: pv[k].slice(2, 4), promotion: pv[k][4] }); } catch { return { ps, py, n }; }
      k++;
    }
    const hist = maiaHistory(game.startFen, prefix.concat(pv.slice(0, target)));
    const [ref, own] = target === 0 && firstRef && firstOwn ? [firstRef, firstOwn] : await Promise.all([
      maiaPolicy({ fen: c.fen(), history: hist, elo: REF_ELO, oppElo: REF_ELO }).then((r) => r.policy),
      maiaPolicy({ fen: c.fen(), history: hist, elo: elo[side], oppElo: elo[opp(side)] }).then((r) => r.policy),
    ]);
    ps.push(pOf(ref, pv[target]));
    py.push(pOf(own, pv[target]));
  }
  return { ps, py, n };
}

/**
 * Adds human data to `positions` in place (see practical.js for the layout). `policies` may be a promise from
 * policyPass started earlier (so Maia runs while Stockfish works). Resolves when done.
 */
export async function humanPass(game, positions, pool, { depth = 14, priority = false, policies, elo = gameElos(game), onProgress } = {}) {
  const pols = await (policies || policyPass(game, elo, (p) => onProgress && onProgress(p * 0.5)));
  const ucis = game.moves.map((m) => m.uci);
  const startTurn = game.startFen.split(' ')[1];
  const dd = Math.max(10, Math.min(16, depth - 2));
  const refPolicy = async (fen, hist) => (await maiaPolicy({ fen, history: maiaHistory(game.startFen, hist), elo: REF_ELO, oppElo: REF_ELO })).policy;
  const mateIn = (e, side) => (e && e.mate !== undefined && e.mate !== 0 && (e.mate > 0) === (side === 'w') ? Math.abs(e.mate) : 0);

  /** engine evals (White's view) and lines of the given root moves after `moves`, one search with MultiPV */
  const evalMoves = async (moves, list) => {
    if (!list.length) return {};
    const res = await pool.analyse({ fen: game.startFen, moves, depth: dd, multipv: list.length, searchmoves: list }, { priority });
    const turn = moves.length % 2 === 0 ? startTurn : opp(startTurn);
    const out = {};
    for (const l of res.lines) if (l.pv[0] && !out[l.pv[0]]) out[l.pv[0]] = { eval: fromEngine(l, turn), pv: l.pv.slice(0, 8) };
    return out;
  };

  const flagged = [], onlyMoves = [];
  game.moves.forEach((m, i) => {
    const P = positions[i], Q = positions[i + 1];
    if (!P || !Q || !P.lines[0]) return;
    if (P.lines[0].pv[0] === m.uci) {
      // a clearly best move that was played: a real find, or automatic even for strong players? (for "great")
      if (P.lines[1] && winFor(P.lines[0].eval, m.color) - winFor(P.lines[1].eval, m.color) >= 15) onlyMoves.push(i);
      return;
    }
    if (winFor(P.lines[0].eval, m.color) - winFor(Q.eval, m.color) >= FLAG) flagged.push(i);
  });

  const extras = new Map(), refAt = new Map();
  let done = 0;
  const total = flagged.length + onlyMoves.length || 1;
  const tick = () => { done++; if (onProgress) onProgress((policies ? 0 : 0.5) + (policies ? 1 : 0.5) * done / total); };

  const onlyJobs = onlyMoves.map(async (i) => {
    try { refAt.set(i, trim(await refPolicy(game.moves[i].before, ucis.slice(0, i)), [game.moves[i].uci], 0.02)); } catch (e) { console.warn('maia', e); }
    tick();
  });

  const flagJobs = flagged.map(async (i) => {
    const m = game.moves[i], c = m.color, o = opp(c);
    const P = positions[i], Q = positions[i + 1];
    const prefix = ucis.slice(0, i);
    const best = P.lines[0].pv[0];
    const x = {};
    try {
      // what strong players do: before the move, and in reply to it
      const qLive = !!(Q.lines && Q.lines.length);
      const [rp, rq] = await Promise.all([refPolicy(m.before, prefix), qLive ? refPolicy(m.after, prefix.concat(m.uci)) : null]);
      x.ref = { p: trim(rp, [best, m.uci, ...P.lines.map((l) => l.pv[0])], 0.005) };
      if (rq) x.ref.q = trim(rq, Q.lines.map((l) => l.pv[0]), 0.005);
      const jobs = [];
      if (rq) {
        // 1. replies to the move played — what strong players and players at the opponent's level would play, and
        //    the engine's lines — with engine evals and lines
        const set = pickReplies(rq, pols[i + 1], Q.lines.map((l) => l.pv[0]));
        jobs.push(evalMoves(prefix.concat(m.uci), set).then((ev) => {
          x.rep = set.filter((u) => ev[u]).map((u) => [u, pOf(pols[i + 1], u), pOf(rq, u), ev[u].eval, ev[u].pv]);
        }));
        // 2. the engine's punishment, move by move: how often its critical moves are found
        if (pols[i + 1]) jobs.push(lineAt(game, prefix.concat(m.uci), m.after, Q.lines[0].pv, mateIn(Q.eval, o), elo, rq, pols[i + 1]).then((r) => { x.rl = r; }));
      }
      // 3. the same for the engine's best move
      if (pols[i]) jobs.push(lineAt(game, prefix, m.before, P.lines[0].pv, mateIn(P.lines[0].eval, c), elo, rp, pols[i]).then((r) => { x.bl = r; }));
      // 4. the mover's other natural moves — what strong players consider, and what players at this level consider
      const mine = [];
      for (const [u, p] of rp || []) if (p >= 0.03 && mine.length < 4) mine.push(u);
      for (const [u, p] of pols[i] || []) if (p >= 0.05 && mine.length < 6 && !mine.includes(u)) mine.push(u);
      const alts = mine.filter((u) => u !== m.uci && !P.lines.some((l) => l.pv[0] === u));
      if (alts.length) jobs.push(evalMoves(prefix, alts).then((ev) => { x.alt = alts.filter((u) => ev[u]).map((u) => [u, ev[u].eval, ev[u].pv]); }));
      // 5. what the opponent was threatening before this move
      const nf = nullMoveFen(m.before);
      if (nf) {
        jobs.push(pool.analyse({ fen: nf, depth: dd, multipv: 1 }, { priority }).then((res) => {
          const l = res.lines[0];
          if (l && l.pv.length) x.thr = { pv: l.pv.slice(0, 8), eval: fromEngine(l, o) };
        }));
      }
      await Promise.all(jobs);
    } catch (e) { if (e.message === 'cancelled') throw e; console.warn('human pass', e); }
    extras.set(i, x);
    tick();
  });
  await Promise.all([...onlyJobs, ...flagJobs]);

  // store: trimmed policies everywhere, extras on the flagged moves, the strong-player policy at only-moves
  positions.forEach((pos, i) => {
    if (!pos) return;
    const h = {};
    if (pols[i]) h.p = trim(pols[i], [game.moves[i] && game.moves[i].uci, ...(pos.lines || []).slice(0, 2).map((l) => l.pv[0])]);
    if (extras.has(i)) h.x = extras.get(i);
    if (refAt.has(i)) h.r = refAt.get(i);
    if (h.p || h.x || h.r) pos.h = h; else delete pos.h;
  });
  if (positions[0]) positions[0].hm = { v: HUMAN_VERSION, elo, ref: REF_ELO, ok: pols.some(Boolean) };
  return positions;
}
