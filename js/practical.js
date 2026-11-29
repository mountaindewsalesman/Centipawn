// Human-aware move judgement, in two styles (the third, engine-strict, simply doesn't use this):
//
// OBJECTIVE (default). Stockfish decides how good every move is. The one thing Maia (a network trained on human
// games) decides is whether a line is something a *strong* human could find at all: it is asked at REF_ELO, the top
// of its reliable range (above ~3000 its predictions fall apart). A better move — or an engine refutation — that
// needs a move even such players play less than 1 time in 100 is "engine-only" and isn't held against anyone;
// everything else is judged exactly like the engine does. The bar is the same for every game, so the same move gets
// the same verdict whoever played it, and lines short enough for anyone to calculate always count.
//
// RELATIVE (relative to the players' ratings). Every candidate move is weighted by how findable it is *at the
// rating of the player who'd have to find it* (Maia at that rating): the loss of a move is the expected gain of the
// better moves that player would find, strongest first, and its value is what it's worth if the opponent finds their
// best replies the same way. Hidden resources count little; obvious ones count fully; it is never harsher than the
// engine. Gentler, but the same move can get a different verdict at a different rating.
//
// Either way, how hard a move was for the players in *this* game is reported alongside as information.
//
// Data (added by human.js, stored with the engine positions):
//   positions[i].h.p  Maia's policy at the mover's own rating, { uci: p }
//   positions[i].h.r  the same at REF_ELO, for a clearly best move that was played (is it a find, or automatic?)
//   positions[i].h.x  for moves the engine dislikes:
//     ref: { p, q }          policies at REF_ELO before the move and after it
//     rep: [[uci, pYou, pRef, eval, pv]]   replies to the move played (pYou = at the opponent's own rating)
//     rl, bl: { ps, py, n }  the engine's refutation / best line: probabilities of the critical moves of the side
//                            playing it (its first move, then its later moves until it cashes in) at REF_ELO (ps) and
//                            at that side's own rating (py); n = plies until it has won its material or mated
//     alt: [[uci, eval, pv]] the mover's other natural moves, with engine evals
//     thr: { pv, eval }      what the opponent was threatening (their best move if the mover could pass)
//   positions[0].hm   { v, elo: { w, b }, ref }
import { winFor } from './evals.js';

export const REF_ELO = 2700;
const ENGINE_ONLY = 0.01; // objective: even strong players play it less than 1 time in 100
const UNLISTED = 0.002; // moves trimmed from a stored policy were below 0.5–1%

// ---------------------------------------------------------------- objective

/**
 * Is a line engine-only? Yes if one of its critical moves is something strong players play less than 1 time in 100 —
 * unless it's short enough for anyone to calculate: it wins material within 3 plies, or mates in 1–2.
 */
export function engineOnlyLine(line, mateIn = 0) {
  if (!line || !line.ps || !line.ps.length) return false;
  if (mateIn && mateIn <= 2) return false;
  if (!mateIn && line.n >= 1 && line.n <= 3) return false;
  return line.ps.some((p) => p < ENGINE_ONLY);
}

// ---------------------------------------------------------------- relative

// how often players have to play a move before it counts as "findable" at their level
const P_HIDDEN = 0.003, P_FINDABLE = 0.08, FLOOR = 0.05;

/** chance-like weight (0.05…1) that a player who could use a move actually sees it, from Maia's probability */
export function findability(p) {
  if (p == null) return 1;
  if (p >= P_FINDABLE) return 1;
  if (p <= P_HIDDEN) return FLOOR;
  return Math.max(FLOOR, Math.log(p / P_HIDDEN) / Math.log(P_FINDABLE / P_HIDDEN));
}

/** findability of a whole line: every move the side has to find along it */
const lineFindability = (ps) => ps.reduce((f, p) => f * findability(p), 1);

/** mover's expected win% after a move, if the opponent finds each reply with its findability, strongest first */
function replyValue(replies) {
  const xs = replies.slice().sort((a, b) => a.w - b.w);
  let v = 0, rem = 1;
  for (const r of xs) {
    const f = r.f ?? findability(r.p);
    v += rem * f * r.w;
    rem *= 1 - f;
    if (rem < 1e-4) break;
  }
  // none of them seen: whatever else they play, weighted by how popular it is
  const tot = xs.reduce((s, r) => s + r.p, 0) || 1;
  return v + rem * xs.reduce((s, r) => s + r.w * r.p, 0) / tot;
}

/** expected win% the mover gives up by not finding better moves (strongest first, each found with its findability) */
function missedGain(cands, vPlayed) {
  const xs = cands.filter((c) => c.w > vPlayed).sort((a, b) => b.w - a.w);
  let gain = 0, rem = 1;
  for (const c of xs) {
    const f = c.f ?? findability(c.p);
    gain += rem * f * (c.w - vPlayed);
    rem *= 1 - f;
  }
  return gain;
}

// ---------------------------------------------------------------- both

/** the hardest later move of a line, if that's what makes it hard: { k (index into ps), p } */
function bottleneck(ps, isHard) {
  if (!ps || ps.length < 2) return null;
  let k = 1;
  for (let j = 2; j < ps.length; j++) if (ps[j] < ps[k]) k = j;
  return isHard(ps[k], ps[0]) && ps[k] < ps[0] ? { k, p: ps[k] } : null;
}

const mateFor = (e, side) => (e && e.mate !== undefined && e.mate !== 0 && (e.mate > 0) === (side === 'w') ? Math.abs(e.mate) : 0);

/**
 * Judgement of move i in `mode` ('objective' | 'relative').
 * ctx: { game, positions, i, isBest, bestUci, bestWin, playedWin, loss (engine, win%) }.
 * Returns null without human data. Otherwise { mode, judged, loss, why, pPlayed, pBest, pRefPlayed, best, refute,
 * alt, humanReply, likely, mateObvious, thr, elo } — `judged` is false (and loss the engine's) when the move didn't
 * need a judgement. best / refute: { uci, pYou, pRef, p0, n, eo (too hard for the mode's standard), follow }.
 */
export function practical({ game, positions, i, isBest, bestUci, bestWin, playedWin, loss }, mode = 'objective') {
  const P = positions[i], Q = positions[i + 1];
  const h = P && P.h;
  if (!h) return null;
  const relative = mode === 'relative';
  const m = game.moves[i], color = m.color, them = color === 'w' ? 'b' : 'w';
  const pYou = (u) => (h.p && u ? h.p[u] ?? UNLISTED : null);
  const x = h.x;
  const hm = positions[0].hm || {};
  const info = {
    mode, pPlayed: pYou(m.uci), pBest: pYou(bestUci), elo: hm.elo ? hm.elo[color] : null,
    pRefPlayed: h.r ? h.r[m.uci] ?? UNLISTED : x && x.ref ? x.ref.p[m.uci] ?? UNLISTED : null,
    thr: (x && x.thr) || null,
  };
  if (isBest || !x || !x.ref) return { ...info, judged: false, loss };

  const refP = (u) => x.ref.p[u] ?? UNLISTED;
  const refQ = (u) => (x.ref.q ? x.ref.q[u] ?? UNLISTED : null);
  const qpol = Q && Q.h && Q.h.p;
  const qYou = (u) => (qpol ? qpol[u] ?? UNLISTED : null);
  const isHard = relative ? (p, p0) => findability(p) < Math.min(0.8, findability(p0)) : (p) => p < ENGINE_ONLY;

  // the engine's best move, and its critical moves
  const bl = x.bl || { ps: [refP(bestUci)], py: [pYou(bestUci)], n: 0 };
  const blY = bl.py && bl.py.length ? bl.py : [pYou(bestUci)];
  const fBest = lineFindability(blY);
  const best = {
    uci: bestUci, pYou: pYou(bestUci), pRef: bl.ps[0] ?? refP(bestUci), n: bl.n,
    p0: relative ? blY[0] : bl.ps[0] ?? refP(bestUci),
    eo: relative ? fBest < 0.5 : engineOnlyLine(bl, mateFor(P.lines[0].eval, color)),
    follow: bottleneck(relative ? blY : bl.ps, isHard),
  };

  // the mover's other candidates: the engine's other lines and the natural moves
  const seen = new Set([m.uci, bestUci]);
  const cands = [];
  const add = (u, e, pv) => { if (u && !seen.has(u)) { seen.add(u); cands.push({ u, e, w: winFor(e, color), pv: pv || [u], pRef: refP(u), pYou: pYou(u) }); } };
  for (const l of P.lines.slice(1)) add(l.pv[0], l.eval, l.pv);
  for (const [u, ev, pv] of x.alt || []) add(u, ev, pv);

  // the replies to the move played, and the engine's punishment
  const refUci = Q && Q.lines && Q.lines[0] ? Q.lines[0].pv[0] : null;
  const reps = (x.rep || []).map(([u, py, pr, ev, pv]) => ({ u, pYou: py, pRef: pr, e: ev, w: u === refUci ? playedWin : winFor(ev, color), pv: pv || [u] }));
  let refute = null;
  const refMate = mateFor(Q && Q.eval, them);
  let fRef = 1;
  if (refUci) {
    const rl = x.rl || { ps: [refQ(refUci) ?? 1], py: [qYou(refUci) ?? 1], n: 0 };
    const rlY = rl.py && rl.py.length ? rl.py : [qYou(refUci) ?? 1];
    fRef = lineFindability(rlY);
    const follow = bottleneck(relative ? rlY : rl.ps, isHard);
    // did the opponent actually play it (up to its hard part)?
    const pv = Q.lines[0].pv, upTo = follow ? 2 * follow.k : 0;
    const found = pv.slice(0, upTo + 1).every((u, j) => game.moves[i + 1 + j] && game.moves[i + 1 + j].uci === u);
    refute = {
      uci: refUci, pYou: qYou(refUci), pRef: rl.ps[0], p0: relative ? rlY[0] : rl.ps[0], n: rl.n, mate: refMate,
      eo: relative ? fRef < 0.5 : engineOnlyLine(rl, refMate), follow, found,
    };
  }

  let ploss, why = null, alt = null, humanReply = null;
  if (!relative) {
    // judged against the best move a strong player would find, and the strongest reply a strong player would find
    alt = cands.filter((c) => c.pRef >= ENGINE_ONLY).sort((a, b) => b.w - a.w)[0] || null;
    const wRef = best.eo ? (alt ? alt.w : playedWin) : bestWin;
    let wPlayed = playedWin;
    if (refute && refute.eo) {
      humanReply = reps.filter((r) => r.u !== refUci && r.pRef >= ENGINE_ONLY && r.e).sort((a, b) => a.w - b.w)[0] || null;
      if (humanReply) wPlayed = Math.max(playedWin, humanReply.w);
    }
    ploss = Math.max(0, Math.min(loss, wRef - wPlayed));
    if (loss - ploss < 2) ploss = loss; // small differences are noise around the class thresholds
    if (ploss < loss) why = refute && refute.eo && wPlayed - playedWin >= bestWin - wRef ? 'refutation' : 'hidden';
  } else {
    // every candidate weighted by how findable it is at the rating of the player who'd have to find it
    const rr = reps.map((r) => ({ w: r.w, p: r.pYou, f: r.u === refUci ? fRef : undefined }));
    const vPlayed = rr.length ? Math.max(playedWin, replyValue(rr)) : playedWin;
    const cc = [{ u: bestUci, w: bestWin, f: fBest }, ...cands.map((c) => ({ u: c.u, w: c.w, p: c.pYou }))];
    ploss = Math.min(loss, missedGain(cc, vPlayed));
    if (loss - ploss < 2) ploss = loss;
    if (ploss < loss) {
      const hiddenPart = loss - Math.min(loss, missedGain(cc, playedWin));
      const refutePart = loss - Math.min(loss, Math.max(0, bestWin - vPlayed));
      why = refutePart >= hiddenPart ? 'refutation' : 'hidden';
    }
    if (best.eo) alt = cands.filter((c) => findability(c.pYou) >= 0.8).sort((a, b) => b.w - a.w)[0] || null;
    if (refute && refute.eo) humanReply = reps.filter((r) => r.u !== refUci && findability(r.pYou) >= 0.8 && r.e).sort((a, b) => a.w - b.w)[0] || null;
  }

  // the most likely reply at the opponent's own level (information for the explanation)
  let likely = null;
  if (qpol) {
    const top = Object.entries(qpol).sort((a, b) => b[1] - a[1])[0];
    if (top) { const r = reps.find((z) => z.u === top[0]); likely = { uci: top[0], p: top[1], w: r ? r.w : null }; }
  }
  const mateObvious = relative ? !refMate || refMate <= 2 || fRef >= 0.6 : !(refute && refute.eo);

  return { ...info, judged: true, loss: ploss, why, best, refute, alt: best.eo ? alt : null, humanReply, likely, mateObvious };
}
