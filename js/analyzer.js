// Game review: run the engine over every position, then classify moves and score both players.
import { Chess } from '../vendor/chess.js';
import { fromEngine, winFor, winW, cpW, moveAccuracy, gameAccuracy, estimateElo, chesskitAcpl } from './evals.js';
import { isBook, identifyOpening, loadOpenings, openingAt } from './openings.js';
import { moveMotifs, parseFen, pieceMaterial } from './tactics.js';
import { explainMove } from './coach.js';
import { practical } from './practical.js';

export const REVIEW_VERSION = 20;
const BAD_OR_OK = new Set(['excellent', 'good', 'inaccuracy', 'mistake']);
const SEVERITY = { excellent: 0, good: 1, inaccuracy: 2, mistake: 3, miss: 3, blunder: 4 };

export function terminalEval(fen) {
  const c = new Chess(fen);
  if (c.isCheckmate()) return { mate: 0, winner: c.turn() === 'w' ? 'b' : 'w' };
  if (c.isStalemate() || c.isInsufficientMaterial()) return { cp: 0 };
  return null;
}

/** evaluate every position of the game; returns raw engine data */
export async function evaluatePositions(game, pool, opts = {}) {
  const { depth = 16, onProgress } = opts;
  const fens = [game.startFen, ...game.moves.map((m) => m.after)];
  const ucis = game.moves.map((m) => m.uci);
  const positions = new Array(fens.length);
  let done = 0;
  await Promise.all(fens.map(async (fen, i) => {
    const term = terminalEval(fen);
    if (term) positions[i] = { eval: term, lines: [], depth: 0 };
    else {
      const res = await pool.analyse({ fen: game.startFen, moves: ucis.slice(0, i), depth, multipv: 2 }, { priority: !!opts.priority });
      const turn = fen.split(' ')[1];
      const lines = res.lines.map((l) => ({ eval: fromEngine(l, turn), pv: l.pv, depth: l.depth }));
      if (!lines.length && res.bestmove && res.bestmove !== '(none)') lines.push({ eval: { cp: 0 }, pv: [res.bestmove], depth: 0 });
      positions[i] = { eval: lines[0] ? lines[0].eval : { cp: 0 }, lines, depth: lines[0] ? lines[0].depth : 0 };
    }
    done++;
    if (onProgress) onProgress(done / fens.length);
  }));
  return positions;
}

/** opts: { depth, priority, onProgress, human } — human: also gather Maia data for the human-aware review */
export async function analyzeGame(game, pool, opts = {}) {
  await loadOpenings();
  const { onProgress, human } = opts;
  let H = null, policies = null, elo = null;
  if (human) {
    // Maia reads every position while Stockfish works
    H = await import('./human.js');
    elo = H.gameElos(game);
    policies = H.policyPass(game, elo);
  }
  const split = human ? 0.8 : 1;
  const positions = await evaluatePositions(game, pool, { ...opts, onProgress: onProgress && ((p) => onProgress(p * split)) });
  // keep stored lines compact
  for (const p of positions) for (const l of p.lines) l.pv = l.pv.slice(0, 12);
  if (H) {
    await H.humanPass(game, positions, pool, {
      depth: opts.depth || 16, priority: opts.priority, policies, elo,
      onProgress: onProgress && ((p) => onProgress(split + (1 - split) * p)),
    });
  }
  // the classification/explanation step runs in a background thread when possible
  const { buildReviewAsync } = await import('./rescore.js');
  return buildReviewAsync(game, positions, opts.depth || 16);
}

/** add the human-aware data to a review made without it (no new engine pass for the game's positions) */
export async function addHumanData(game, pool, opts = {}) {
  const a = game.analysis;
  const H = await import('./human.js');
  const positions = a.positions.map((p) => ({ ...p }));
  await H.humanPass(game, positions, pool, { depth: a.depth || 14, priority: opts.priority, onProgress: opts.onProgress });
  const { buildReviewAsync } = await import('./rescore.js');
  return buildReviewAsync(game, positions, a.depth, a.analyzedAt);
}

/** classification + scoring from raw engine data (cheap; can be re-run without the engine) */
export function buildReview(game, positions, depth, { offset = 0, noSpoiler = false } = {}) {
  const fens = [game.startFen, ...game.moves.map((m) => m.after)];
  // 'human' (objective, the default), 'relative' (to the players' ratings) or 'engine' (strict) — see practical.js
  const style = game.reviewStyle === 'engine' || game.reviewStyle === 'relative' ? game.reviewStyle : 'human';
  const humanAware = style !== 'engine';
  const opening = identifyOpening(fens);
  const inc = +((game.timeControl || '').split('+')[1] || 0);
  const lastClock = { w: null, b: null };
  let inBook = true;
  let openingSoFar = null;
  const moves = [];

  game.moves.forEach((m, i) => {
    const color = m.color;
    const P = positions[i], Q = positions[i + 1];
    const best = P.lines[0];
    const bestUci = best ? best.pv[0] : null;
    const isBest = bestUci === m.uci;
    // the played move is judged by the search of the position it produced (one ply deeper and
    // consistent with the eval bar/graph); a secondary MultiPV line is only used as a fallback
    const idx = P.lines.findIndex((l) => l.pv[0] === m.uci);
    const playedEval = Q && Q.eval ? Q.eval : idx >= 0 ? P.lines[idx].eval : P.eval;
    const bestEval = best ? best.eval : P.eval;
    const bestWin = winFor(bestEval, color);
    const playedWin = winFor(playedEval, color);
    const loss = isBest ? 0 : Math.max(0, bestWin - playedWin);
    const acc = isBest ? 100 : moveAccuracy(bestWin, bestWin - loss);

    const chess = new Chess(m.before);
    const legalCount = chess.moves().length;
    const book = inBook && i + offset < 36 && isBook(m.after) && !(Q.eval.mate === 0);
    const named = openingAt(m.after);
    if (named) openingSoFar = { eco: named[0], name: named[1] };
    if (!book) inBook = false;

    const board = parseFen(m.before).sq;
    const pm = pieceMaterial(board);
    const phase = book || (i + offset < 24 && pm > 46) ? 'opening' : pm <= 26 ? 'endgame' : 'middlegame';

    // human-aware judgement (see practical.js). Engine-strict still gets it — only for the explanation's wording.
    const pctx = { game, positions, i, isBest, bestUci, bestWin, playedWin, loss };
    const Hobj = practical(pctx, 'objective'), Hrel = practical(pctx, 'relative');
    const H = style === 'relative' ? Hrel : Hobj;
    const useH = humanAware && H && H.judged;
    const ploss = useH ? H.loss : loss;
    const motifs = moveMotifs(m.before, m.uci);
    const prevCls = i > 0 ? moves[i - 1].cls : null;
    const winBefore = winFor(P.eval, color);
    const baseCls = (L) => (legalCount === 1 ? 'forced' : book ? 'book' : isBest ? 'best'
      : L < 2 ? 'excellent' : L < 5 ? 'good' : L < 10 ? 'inaccuracy' : L < 20 ? 'mistake' : 'blunder');
    // walking into a forced mate the best move avoided is always serious, even in a bad position — unless (human-aware)
    // the mate isn't something a human would find (by the style's standard)
    const mateVs = (e) => e && e.mate !== undefined && e.mate !== 0 && (e.mate > 0) !== (color === 'w');
    const grade = (L, strict, Hx = H) => {
      let c = baseCls(L);
      if (!isBest && mateVs(playedEval) && !mateVs(bestEval) && BAD_OR_OK.has(c) && (strict || Hx.mateObvious)) c = bestWin > 5 ? 'blunder' : 'mistake';
      if ((c === 'mistake' || c === 'blunder') && bestWin >= 65 && playedWin >= 30) {
        const bm = bestUci ? moveMotifs(m.before, bestUci) : null;
        const mateAvail = bestEval.mate !== undefined && (bestEval.mate > 0) === (color === 'w');
        const opportunity = prevCls === 'mistake' || prevCls === 'blunder' || prevCls === 'miss' || mateAvail || (bm && (bm.captureNet >= 2 || bm.fork));
        if (opportunity) c = 'miss';
      }
      return c;
    };
    let cls = grade(ploss, !useH);
    const ecls = useH ? grade(loss, true) : cls; // what a pure engine review would say

    // brilliant / great. Objective: not for a move strong players play automatically. Relative: not for a move most
    // players at this rating would play anyway — and a clearly best move few of them find is "great" too.
    const pRef = style === 'human' && H ? H.pRefPlayed : null;
    const pOwn = style === 'relative' && H ? H.pPlayed : null;
    if ((cls === 'best' || (cls === 'excellent' && loss < 1)) && motifs && motifs.sacrifice && playedWin >= 50 && winBefore < 90 && !(pOwn != null && pOwn >= 0.5)) {
      cls = 'brilliant';
    } else if (cls === 'best' && P.lines.length > 1) {
      const secondWin = winFor(P.lines[1].eval, color);
      const prev = game.moves[i - 1];
      const recapture = prev && prev.captured && prev.to === m.to;
      const freeMaterial = motifs && motifs.captureNet >= 2;
      const onlyMove = bestWin - secondWin >= 15 && secondWin < 80;
      const hardFind = pOwn != null && pOwn < 0.05 && bestWin - secondWin >= 10 && bestWin > 20 && secondWin < 90;
      if ((onlyMove || hardFind) && !recapture && !freeMaterial && legalCount > 2 && !(pRef != null && pRef >= 0.8) && !(pOwn != null && pOwn >= 0.4)) cls = 'great';
    }

    // clock / time spent
    let timeSpent = null;
    if (m.clock != null) {
      if (lastClock[color] != null) timeSpent = Math.max(0, lastClock[color] - m.clock + inc);
      lastClock[color] = m.clock;
    }

    const cpLoss = isBest ? 0 : Math.max(0, Math.min(1000, (color === 'w' ? 1 : -1) * (cpW(bestEval) - cpW(playedEval))));
    const rec = {
      cls, opening: named ? named[1] : null, loss: +loss.toFixed(2), acc: +acc.toFixed(1), cpLoss: Math.round(cpLoss), bestUci, phase, timeSpent,
      bestWin, playedWin, playedEval, legalCount,
    };
    // the engine alone would call this an error, but what punishes it (or what was better) is hard for a human to see
    const hard = useH && SEVERITY[ecls] >= 2 && (SEVERITY[cls] ?? 0) < SEVERITY[ecls] ? { ecls, why: H.why || (H.refute && H.refute.eo ? 'refutation' : 'hidden'), mode: H.mode } : null;
    if (useH) rec.ploss = +ploss.toFixed(2);
    // what each judgement style says about the move (for the "In depth" breakdown), when they don't all agree
    const eV = useH ? ecls : grade(loss, true);
    const oV = Hobj && Hobj.judged ? grade(Hobj.loss, false, Hobj) : eV, rV = Hrel && Hrel.judged ? grade(Hrel.loss, false, Hrel) : eV;
    if (oV !== eV || rV !== eV) rec.v = { e: eV, o: oV, r: rV, ol: +(Hobj ? Hobj.loss : loss).toFixed(1), rl: +(Hrel ? Hrel.loss : loss).toFixed(1) };
    if (hard) rec.hard = hard;
    if (H) {
      rec.pPlayed = H.pPlayed;
      if (H.pBest != null) rec.pBest = H.pBest;
    }
    const ex = explainMove({
      game, i, move: m, P, Q, cls, loss, bestUci, playedEval, bestWin, playedWin, winBefore, prevCls, legalCount, phase, opening: openingSoFar, noSpoiler,
      H, hard,
    });
    rec.comment = ex.text;
    rec.bestSan = ex.bestSan;
    rec.bestLine = ex.bestLine;
    rec.replyLine = ex.replyLine;
    rec.threat = ex.threat;
    rec.tags = ex.tags;
    if (ex.difficulty) rec.difficulty = ex.difficulty;
    if (ex.lines && ex.lines.length) rec.lines = ex.lines;
    // moves made with under 10% of the starting clock
    const base = +((game.timeControl || '').split('+')[0]) || 0;
    if (rec.tags.length && m.clock != null && base && !game.timeControl.includes('/') && m.clock + (timeSpent || 0) < base * 0.1) rec.tags.push('time-trouble');
    moves.push(rec);
  });

  // scoring
  const wins = positions.map((p) => winW(p.eval));
  const firstColor = game.startFen.split(' ')[1];
  const acc = gameAccuracy(wins, moves.map((r) => r.acc), firstColor);
  const summary = { opening };
  const ckAcpl = chesskitAcpl(positions.map((p) => p.eval), firstColor);
  for (const c of ['w', 'b']) {
    const mine = moves.filter((_, i) => game.moves[i].color === c);
    const counts = {};
    for (const r of mine) counts[r.cls] = (counts[r.cls] || 0) + 1;
    const acpl = mine.length ? mine.reduce((s, r) => s + r.cpLoss, 0) / mine.length : 0;
    const phases = {};
    for (const ph of ['opening', 'middlegame', 'endgame']) {
      const xs = mine.filter((r) => r.phase === ph);
      if (xs.length) phases[ph] = xs.reduce((s, r) => s + r.acc, 0) / xs.length;
    }
    const accuracy = acc[c] == null ? null : +acc[c].toFixed(1);
    summary[c] = { accuracy, acpl: ckAcpl[c] == null ? Math.round(acpl) : Math.round(ckAcpl[c]), counts, phases, moves: mine.length, estElo: null };
  }
  // estimated Elo: Chesskit's formula, anchored on the player's own rating (opponent's if missing)
  for (const c of ['w', 'b']) {
    if (!summary[c].moves) continue;
    const own = c === 'w' ? game.whiteElo : game.blackElo, opp = c === 'w' ? game.blackElo : game.whiteElo;
    summary[c].estElo = estimateElo(ckAcpl[c], own || opp || null);
    summary[c].estBasis = own ? 'own' : opp ? 'opponent' : 'acpl';
  }
  return { version: REVIEW_VERSION, depth, engine: 'Stockfish 19 (lite)', analyzedAt: Date.now(), positions, moves, summary };
}

/**
 * Judge a single move played in some position (used by practice modes, the opening trainer, endgames and
 * think-first review): returns { cls, comment, tags, loss }. P = engine eval of the position before
 * (with lines), Q = engine eval after the move. noSpoiler hides the better move from the explanation.
 */
export function judgeMove(fen, uci, P, Q, { userColor = null, noSpoiler = false, offset = 99 } = {}) {
  const c = new Chess(fen);
  const m = c.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
  const move = { san: m.san, uci: m.lan, from: m.from, to: m.to, color: m.color, piece: m.piece, captured: m.captured || null, before: fen, after: m.after, clock: null };
  const rev = buildReview({ startFen: fen, moves: [move], timeControl: '', userColor, youColor: userColor }, [P, Q], 0, { offset, noSpoiler });
  return rev.moves[0];
}
