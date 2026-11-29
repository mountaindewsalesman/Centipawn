// Evaluation helpers. An eval is { cp } or { mate } from White's point of view.
// mate > 0: White mates in N; mate < 0: Black mates in N; mate === 0 with `winner` = game already over.

export function fromEngine(line, turn) {
  const s = turn === 'w' ? 1 : -1;
  if (line.mate !== undefined) return { mate: line.mate * s };
  return { cp: line.cp * s };
}

/** win probability for White, 0..100 (lichess model) */
export function winW(e) {
  if (!e) return 50;
  if (e.mate !== undefined) {
    if (e.mate === 0) return e.winner === 'w' ? 100 : e.winner === 'b' ? 0 : 50;
    return e.mate > 0 ? 100 : 0;
  }
  const cp = Math.max(-1000, Math.min(1000, e.cp));
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
}

export const winFor = (e, color) => (color === 'w' ? winW(e) : 100 - winW(e));

/** centipawns for White, mates squashed to ±1000 (for ACPL and graphs) */
export function cpW(e) {
  if (!e) return 0;
  if (e.mate !== undefined) {
    if (e.mate === 0) return e.winner === 'w' ? 1000 : e.winner === 'b' ? -1000 : 0;
    return e.mate > 0 ? 1000 : -1000;
  }
  return Math.max(-1000, Math.min(1000, e.cp));
}

export function formatEval(e, { short = false } = {}) {
  if (!e) return '–';
  if (e.draw) return '½-½';
  if (e.label) return e.label;
  if (e.mate !== undefined) {
    if (e.mate === 0) return e.winner ? (e.winner === 'w' ? '1-0' : '0-1') : '½-½';
    return (e.mate > 0 ? '' : '-') + 'M' + Math.abs(e.mate);
  }
  const v = e.cp / 100;
  if (short && Math.abs(v) >= 10) return (v > 0 ? '+' : '') + v.toFixed(0);
  return (v > 0 ? '+' : v < 0 ? '' : '') + v.toFixed(Math.abs(v) >= 10 ? 1 : 2).replace(/^(-?)0\.00$/, '0.00');
}

/** per-move accuracy from the mover's win% before/after (lichess formula, incl. +1 uncertainty bonus) */
export function moveAccuracy(before, after) {
  if (after >= before) return 100;
  const d = before - after;
  const raw = 103.1668100711649 * Math.exp(-0.04354415386753951 * d) - 3.166924740191411 + 1;
  return Math.max(0, Math.min(100, raw));
}

function stdev(xs) {
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length);
}

/**
 * Game accuracy per colour, lichess style: volatility-weighted mean blended with harmonic mean.
 * wins: White win% for each position (length = plies + 1). moveAcc: per-move accuracy. firstColor: who moved first.
 */
export function gameAccuracy(wins, moveAcc, firstColor = 'w') {
  const n = moveAcc.length;
  const res = { w: null, b: null };
  if (!n) return res;
  const ws = Math.max(2, Math.min(8, Math.floor(n / 10)));
  const windows = [];
  for (let i = 0; i < Math.min(ws, wins.length) - 2; i++) windows.push(wins.slice(0, ws));
  for (let i = 0; i + ws <= wins.length; i++) windows.push(wins.slice(i, i + ws));
  const weights = windows.map((w) => Math.max(0.5, Math.min(12, stdev(w))));
  for (const color of ['w', 'b']) {
    let wsum = 0, wtot = 0, hsum = 0, cnt = 0;
    for (let i = 0; i < n; i++) {
      const mover = (i % 2 === 0) === (firstColor === 'w') ? 'w' : 'b';
      if (mover !== color) continue;
      const a = moveAcc[i], w = weights[i] ?? 1;
      wsum += a * w; wtot += w;
      hsum += 1 / Math.max(a, 1); cnt++;
    }
    if (!cnt) continue;
    res[color] = ((wsum / wtot) + (cnt / hsum)) / 2;
  }
  return res;
}

/**
 * Estimated Elo for one game — a port of Chesskit's open-source formula
 * (https://github.com/GuillaumeSD/Chesskit, src/lib/engine/helpers/estimateElo.ts, AGPL-3.0),
 * which is based on https://lichess.org/forum/general-chess-discussion/how-to-estimate-your-elo-for-a-game-using-acpl-and-what-it-realistically-means
 *
 * - ACPL comes from consecutive position evals, clamped to ±1000 cp, per-move loss capped at 1000 (see chesskitAcpl).
 * - Without a rating: 3100 · e^(−0.01 · ACPL).
 * - With the player's rating (or the opponent's if theirs is missing): compare ACPL with the ACPL "expected"
 *   at that rating, −100 · ln(rating / 3100), and scale the rating by e^(−0.005 · difference).
 */
export function estimateElo(acpl, rating) {
  if (acpl == null || Number.isNaN(acpl)) return null;
  const fromCpl = 3100 * Math.exp(-0.01 * acpl);
  if (!rating) return Math.round(fromCpl);
  const expected = -100 * Math.log(Math.min(rating, 3100) / 3100);
  const diff = acpl - expected;
  if (diff === 0) return Math.round(fromCpl);
  return Math.round(rating * Math.exp(-0.005 * diff));
}

/** Chesskit's average centipawn loss per colour, from the eval of every position (index 0 = start). */
export function chesskitAcpl(evals, firstColor = 'w') {
  const loss = { w: 0, b: 0 }, n = { w: 0, b: 0 };
  let prev = cpW(evals[0]);
  for (let i = 1; i < evals.length; i++) {
    const cp = cpW(evals[i]);
    const mover = (i % 2 === 1) === (firstColor === 'w') ? 'w' : 'b';
    if (mover === 'w') loss.w += cp > prev ? 0 : Math.min(prev - cp, 1000);
    else loss.b += cp < prev ? 0 : Math.min(cp - prev, 1000);
    n[mover]++;
    prev = cp;
  }
  return { w: n.w ? loss.w / n.w : null, b: n.b ? loss.b / n.b : null };
}
