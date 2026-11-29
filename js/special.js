// The two "special" labels, chess.com style. Pure functions of the engine data, shared by the review (analyzer.js)
// and the parity test (tests/classify.mjs).
//
// chess.com's published rules (help center, "How are moves classified?"), as we read them:
//  - Brilliant: a good piece sacrifice — the move is the best move or nearly so, you are not in a bad position
//    after it, and you were not completely winning even without it.
//  - Great: a move critical to the outcome — the only good move, or one that changes the result (losing → equal,
//    equal → winning, or the only move that keeps the advantage). Not a plain recapture or a free piece.
// The exact cut-offs below follow community reverse-engineering of Game Review (WintrChess, GPL-3.0; Freechess,
// CC BY-NC-SA — used as references only, nothing copied) and our own parity tests (tests/classify.mjs).
import { Chess } from '../vendor/chess.js';
import { parseFen, applyUci, material, inCheck, hangingPieces, see, sqIdx, VAL } from './tactics.js';
import { winFor } from './evals.js';

/** the next-best move scoring above this (win %, ≈ +6) means the position was completely winning anyway */
export const WINNING_ANYWAY = 90;
/** Brilliant: the mover must not be worse than about −0.5 after the sacrifice */
export const BRILLIANT_MIN_WIN = 45;
/** Great: the mover must not be clearly losing after the move (≈ −1) */
export const GREAT_MIN_WIN = 40;
/** Great: the next-best move must lose at least this much (win %, = 0.10 expected points: mistake territory) */
export const ONLY_MOVE_GAP = 10;

const isMateFor = (e, color) => e && e.mate !== undefined && e.mate !== 0 && (e.mate > 0) === (color === 'w');

/** best win % among the engine lines that don't start with `uci` (what the mover had instead) */
export function alternativeWin(P, uci, color) {
  let w = null;
  for (const l of P.lines || []) if (l.pv && l.pv[0] !== uci) w = Math.max(w ?? -1, winFor(l.eval, color));
  return w;
}

/**
 * Is the material offered by the move really given up? Follows the engine's main line after the move: if the
 * opponent takes the offered piece and the mover wins the material back (to within a pawn) within the next three
 * plies, it's a combination that regains material — a pseudo-sacrifice (the fork trick, Bxf7+ … Nxe4), not a
 * sacrifice. Lines that end in mate always count as a real sacrifice. Returns { real, why }.
 */
export function sacrificeIsReal(fen, uci, pv, color, sacSq, mateLine) {
  if (mateLine) return { real: true, why: 'mating line' };
  if (!pv || !pv.length) return { real: true, why: 'no line' };
  const bal = (b) => { const m = material(b); return color === 'w' ? m.w - m.b : m.b - m.w; };
  let b = parseFen(fen).sq;
  const base = bal(b);
  b = applyUci(b, uci);
  const reply = pv[0];
  const sq = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].indexOf(reply[2]) + (+reply[3] - 1) * 8;
  if (sq !== sacSq) return { real: true, why: 'declined' };
  b = applyUci(b, reply);
  for (let k = 1; k <= 3 && k < pv.length; k++) {
    b = applyUci(b, pv[k]);
    if (bal(b) >= base - 1) return { real: false, why: `material regained ${k} pl${k === 1 ? 'y' : 'ies'} later` };
  }
  return { real: true, why: 'material stays down' };
}

// ---------------------------------------------------------------- won straight back?

const balOf = (c, color) => {
  let v = 0;
  for (const row of c.board()) for (const p of row) if (p && p.type !== 'k') v += (p.color === color ? 1 : -1) * VAL[p.type];
  return v;
};

/** mover's forcing tries: captures, checks, and moves that leave an enemy piece (or two) en prise */
function forcingMoves(c) {
  const out = [];
  const me = c.turn(), them = me === 'w' ? 'b' : 'w';
  for (const m of c.moves({ verbose: true })) {
    if (m.captured || m.san.includes('+') || m.promotion) { out.push(m); continue; }
    c.move(m);
    const h = hangingPieces(parseFen(c.fen()).sq, them);
    c.undo();
    if (h.length >= 2 || (h[0] && h[0].loss >= 3)) out.push(m);
  }
  return out;
}

/** mover to move, last ply of the search: the best single capture, counting the exchange on that square */
function leafValue(c, color) {
  const stand = balOf(c, color);
  let best = stand;
  for (const m of c.moves({ verbose: true })) {
    if (!m.captured) continue;
    c.move(m);
    if (c.isCheckmate()) { c.undo(); return 1000; }
    const back = Math.max(0, see(parseFen(c.fen()).sq, sqIdx(m.to), color === 'w' ? 'b' : 'w'));
    c.undo();
    best = Math.max(best, stand + VAL[m.captured] - back);
  }
  return best;
}

/** tiny material-only search from the mover's side: forcing move, any reply, best capture */
function forcingValue(c, color) {
  let best = balOf(c, color);
  for (const m of forcingMoves(c)) {
    c.move(m);
    let worst = Infinity;
    if (c.isCheckmate()) worst = 1000;
    else {
      for (const r of c.moves({ verbose: true })) {
        c.move(r);
        worst = Math.min(worst, c.isCheckmate() ? -1000 : leafValue(c, color));
        c.undo();
        if (worst <= best) break;
      }
      if (worst === Infinity) worst = 0; // stalemate
    }
    c.undo();
    best = Math.max(best, worst);
  }
  return best;
}

/**
 * A capture that leaves the capturing piece (or another) en prise, where taking it simply loses the material back
 * to a short forcing sequence (the fork trick …Nxe4 Nxe4 d5; Bxf7+ Kxf7 Nxe5+), is a pseudo-sacrifice: true if
 * every way of taking the offered piece lets the mover regain the material (to within a pawn) within three plies.
 */
export function wonStraightBack(fen, uci, color, sacSq) {
  const c = new Chess(fen);
  const before = balOf(c, color);
  try { c.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] }); } catch { return false; }
  const takes = c.moves({ verbose: true }).filter((m) => m.captured && sqIdx(m.to) === sacSq);
  if (!takes.length) return false;
  for (const t of takes) {
    c.move(t);
    const v = forcingValue(c, color);
    c.undo();
    if (v < before - 1) return false;
  }
  return true;
}

/**
 * Brilliant? ctx: { fen, uci, color, P, Q, cls, loss, playedWin, winBefore, motifs, pOwn }
 * (P / Q = engine data before / after the move). Returns { ok, why }.
 */
export function brilliantCheck(ctx) {
  const { fen, uci, color, P, Q, cls, loss, playedWin, winBefore, motifs, pOwn } = ctx;
  const no = (why) => ({ ok: false, why });
  if (!motifs || !motifs.sacrifice) return no('no sacrifice');
  if (!(cls === 'best' || (cls === 'excellent' && loss < 1))) return no('not best');
  if (Q && Q.eval && Q.eval.mate === 0) return no('checkmate itself');
  if (inCheck(parseFen(fen).sq, color)) return no('escaping check');
  if (playedWin < BRILLIANT_MIN_WIN) return no('worse after it');
  const alt = alternativeWin(P, uci, color);
  if ((alt ?? winBefore) >= WINNING_ANYWAY) return no('completely winning anyway');
  if (pOwn != null && pOwn >= 0.5) return no('most players at this level play it');
  // A capture that leaves a piece en prise is usually a trade offer or a combination that wins the material
  // straight back (the fork trick …Nxe4 Nxe4 d5, Bxf7+ Kxf7 Nxe4) — only a real sacrifice if the material stays
  // given up. (A quiet move that offers a piece — a deflection, Greek gift, interference — is a sacrifice even
  // when the tactic that follows regains material: that is the point of it.)
  let s = { real: true, why: 'quiet offer' };
  if (motifs.captured) {
    // the line after the move: the engine's own main line when it chose this move, else the search after it
    const top = P.lines && P.lines[0];
    const pv = top && top.pv[0] === uci ? top.pv.slice(1) : Q && Q.lines && Q.lines[0] ? Q.lines[0].pv : null;
    const mateLine = isMateFor(Q && Q.eval, color) || (top && top.pv[0] === uci && isMateFor(top.eval, color));
    s = sacrificeIsReal(fen, uci, pv, color, motifs.sacrifice.sq, mateLine);
    if (!s.real) return no('pseudo-sacrifice: ' + s.why);
    if (!mateLine && wonStraightBack(fen, uci, color, motifs.sacrifice.sq)) return no('pseudo-sacrifice: won straight back if taken');
  }
  return { ok: true, why: 'sacrifice (' + s.why + ')' };
}

/**
 * Great? ctx: { color, P, Q, cls, bestWin, playedWin, legalCount, recapture, freeMaterial, queenPromo, pRef, pOwn }
 * Returns { ok, why }.
 */
export function greatCheck(ctx) {
  const { color, P, Q, cls, bestWin, playedWin, legalCount, recapture, freeMaterial, queenPromo, pRef, pOwn } = ctx;
  const no = (why) => ({ ok: false, why });
  if (cls !== 'best') return no('not best');
  if (!P.lines || P.lines.length < 2) return no('no second line');
  if (legalCount <= 2) return no('hardly a choice');
  if (Q && Q.eval && Q.eval.mate === 0) return no('checkmate itself');
  if (recapture) return no('recapture');
  if (freeMaterial) return no('takes a free piece');
  if (queenPromo) return no('queen promotion');
  if (pRef != null && pRef >= 0.8) return no('strong players play it automatically');
  if (pOwn != null && pOwn >= 0.4) return no('most players at this level play it');
  const secondWin = winFor(P.lines[1].eval, color);
  const gap = bestWin - secondWin;
  if (secondWin >= WINNING_ANYWAY) return no('next best still completely winning');
  if (playedWin < GREAT_MIN_WIN) return no('still losing');
  if (gap >= ONLY_MOVE_GAP) return { ok: true, why: `only move (next best −${gap.toFixed(1)}%)` };
  // relative style: a clearly best move few players at this rating find counts too
  if (pOwn != null && pOwn < 0.05 && gap >= 7) return { ok: true, why: 'hard to find at this level' };
  return no(`next best only −${gap.toFixed(1)}%`);
}
