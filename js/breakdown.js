// "In depth": an exhaustive, plain-language breakdown of one move — and a full report on the whole game — built only
// from data the review already has: the engine's lines, Maia's human data, board geometry, the opening explorer and
// the clocks. Nothing here changes a verdict; it explains it from every angle.
//
// Output: [{ title, items: [string] }]. Items use the coach's comment format (lineRef markers become clickable lines).
import { Chess } from '../vendor/chess.js';
import { CLASSES } from './classes.js';
import { winFor, formatEval } from './evals.js';
import { NAME, VAL, parseFen, sqName, moveMotifs, opp, attackers, kingSq, positionOverlays, pieceMaterial } from './tactics.js';
import {
  sanLine, numberedLine, lineRef, lineMaterial, materialWords, motifPhrases, cashIn, mateThreat, plainComment,
  person, list, evalWords, cap, levelOf, pct,
} from './coach.js';
import { explorerMoves, scoreFor } from './explorer.js';
import { REF_ELO } from './practical.js';

const FILES = 'abcdefgh';
const A = {
  brilliant: 'brilliant', great: 'a great move', best: 'the best move', excellent: 'excellent', good: 'good', book: 'a book move',
  forced: 'forced', inaccuracy: 'an inaccuracy', mistake: 'a mistake', miss: 'a miss', blunder: 'a blunder',
};
const ERR = new Set(['inaccuracy', 'mistake', 'miss', 'blunder']);
const W = (e, c) => Math.round(winFor(e, c));
const be = (p) => (p.subj === 'you' ? 'are' : 'is');
const have = (p) => (p.subj === 'you' ? 'have' : 'has');
const s_ = (n) => (n === 1 ? '' : 's');
const num = (n, word) => `${n === 1 ? (/^[aeiou]/.test(word) ? 'an' : 'a') : n} ${word}${n === 1 ? '' : 's'}`;
const nth = (n) => `${n}${n % 10 === 1 && n % 100 !== 11 ? 'st' : n % 10 === 2 && n % 100 !== 12 ? 'nd' : n % 10 === 3 && n % 100 !== 13 ? 'rd' : 'th'}`;
const secs = (t) => (t == null ? '' : t >= 60 ? `${Math.floor(t / 60)}m ${Math.round(t % 60)}s` : `${t < 10 ? t.toFixed(1) : Math.round(t)}s`);
const sqIdx = (n) => FILES.indexOf(n[0]) + (+n[1] - 1) * 8;
/** a clickable line: its first n plies */
const L = (fen, pv, n, text) => lineRef(fen, pv.slice(0, n), text || numberedLine(fen, sanLine(fen, pv, n)));
const moveLabel = (fen, san) => numberedLine(fen, [san]);
const PLURAL = { inaccuracy: 'inaccuracies', miss: 'misses', blunder: 'blunders', mistake: 'mistakes', great: 'great moves', brilliant: 'brilliant moves' };
const countOf = (n, cls) => `${n} ${n === 1 ? (cls === 'great' || cls === 'brilliant' ? `${cls} move` : cls) : PLURAL[cls] || cls + 's'}`;
/** "600" → "10 min", "180+2" → "3 min + 2 s" */
function tcText(tc) {
  if (!tc || tc.includes('/')) return tc ? 'daily' : '';
  const [b, i] = tc.split('+').map(Number);
  const base = b >= 60 ? `${+(b / 60).toFixed(1)} min` : `${b} s`;
  return i ? `${base} + ${i} s` : base;
}

// ---------------------------------------------------------------- board facts

function inventory(fen) {
  const { sq } = parseFen(fen);
  const cnt = { w: { q: 0, r: 0, b: 0, n: 0, p: 0 }, b: { q: 0, r: 0, b: 0, n: 0, p: 0 } };
  const mat = { w: 0, b: 0 };
  const bishops = { w: [], b: [] };
  sq.forEach((p, i) => {
    if (!p || p.t === 'k') return;
    cnt[p.c][p.t]++;
    mat[p.c] += VAL[p.t];
    if (p.t === 'b') bishops[p.c].push(((i & 7) + (i >> 3)) % 2); // square colour
  });
  return { cnt, mat, bishops };
}

function materialText(fen, game, color) {
  const { cnt, mat } = inventory(fen);
  const o = opp(color), me = person(game, color), op = person(game, o);
  const d = mat[color] - mat[o];
  const plus = [], minus = [];
  for (const t of ['q', 'r', 'b', 'n', 'p']) {
    const x = cnt[color][t] - cnt[o][t];
    if (x > 0) plus.push(num(x, NAME[t])); else if (x < 0) minus.push(num(-x, NAME[t]));
  }
  const head = d > 0 ? `${me.Subj} ${be(me)} up ${d} point${s_(d)} of material` : d < 0 ? `${me.Subj} ${be(me)} down ${-d} point${s_(-d)} of material` : 'Material is level';
  const extra = [plus.length ? `${me.subj} ${have(me)} ${list(plus)} more` : '', minus.length ? `${op.subj} ${have(op)} ${list(minus)} more` : ''].filter(Boolean);
  return `${head} (${mat[color]} vs ${mat[o]})${extra.length ? ` — ${extra.join('; ')}` : ''}.`;
}

/** "rook, bishop and 4 pawns" */
function pieceList(c) {
  const parts = [];
  for (const t of ['q', 'r', 'b', 'n']) if (c[t]) parts.push(c[t] === 1 ? NAME[t] : `${c[t]} ${NAME[t]}s`);
  if (c.p) parts.push(c.p === 1 ? 'a pawn' : `${c.p} pawns`);
  return parts.length ? list(parts) : 'a bare king';
}

function kingText(fen, game, color) {
  const { sq: b, castling } = parseFen(fen);
  const k = kingSq(b, color);
  if (k < 0) return '';
  const who = person(game, color), o = opp(color);
  const f = k & 7, r = k >> 3, home = color === 'w' ? 0 : 7, dir = color === 'w' ? 1 : -1;
  const castled = r === home && (f >= 6 || f <= 2) && !(f === 4);
  const rights = color === 'w' ? [castling.includes('K') && 'kingside', castling.includes('Q') && 'queenside'] : [castling.includes('k') && 'kingside', castling.includes('q') && 'queenside'];
  const can = rights.filter(Boolean);
  let shield = 0, openNear = 0;
  for (let df = -1; df <= 1; df++) {
    const ff = f + df;
    if (ff < 0 || ff > 7) continue;
    let own = false;
    for (let rr = 0; rr < 8; rr++) { const p = b[rr * 8 + ff]; if (p && p.t === 'p' && p.c === color) own = true; }
    if (!own) openNear++;
    for (let dr = 1; dr <= 2; dr++) { const r2 = r + dr * dir; if (r2 < 0 || r2 > 7) continue; const p = b[r2 * 8 + ff]; if (p && p.t === 'p' && p.c === color) shield++; }
  }
  const aim = new Set();
  for (let df = -1; df <= 1; df++) for (let dr = -1; dr <= 1; dr++) {
    const ff = f + df, r2 = r + dr;
    if (ff < 0 || ff > 7 || r2 < 0 || r2 > 7) continue;
    for (const a of attackers(b, r2 * 8 + ff, o)) if (b[a].t !== 'k') aim.add(a);
  }
  const check = attackers(b, k, o).length > 0;
  const where = castled ? `castled ${f >= 6 ? 'kingside' : 'queenside'}` : r === home && f === 4 ? 'still on its starting square' : `on ${sqName(k)}`;
  const rightsText = castled ? '' : can.length ? `, and can still castle ${list(can)}` : r === home && f === 4 ? ', but can no longer castle' : '';
  const queens = inventory(fen).cnt[o].q > 0;
  const danger = check ? ' — and in check' : aim.size >= 3 && queens ? ' — under real pressure' : '';
  return `${cap(who.poss)} king is ${where}${rightsText}: ${shield} pawn${s_(shield)} in front of it${openNear ? `, ${openNear} file${s_(openNear)} next to it without ${who.subj === 'you' ? 'your' : 'its own'} pawns` : ''}${aim.size ? `, ${aim.size} enemy piece${s_(aim.size)} aiming at the squares around it` : ''}${danger}.`;
}

function pawnFacts(fen, color) {
  const { sq: b } = parseFen(fen);
  const files = Array(8).fill(0), mine = [], theirs = [];
  b.forEach((p, i) => { if (p && p.t === 'p') (p.c === color ? mine : theirs).push(i); });
  for (const s of mine) files[s & 7]++;
  const doubled = files.map((n, f) => (n >= 2 ? FILES[f] : null)).filter(Boolean);
  const isolated = [...new Set(mine.map((s) => s & 7))].filter((f) => !files[f - 1] && !files[f + 1]).map((f) => FILES[f]);
  const passed = mine.filter((s) => {
    const f = s & 7, r = s >> 3;
    return !theirs.some((t) => Math.abs((t & 7) - f) <= 1 && (color === 'w' ? (t >> 3) > r : (t >> 3) < r));
  }).map(sqName);
  let islands = 0;
  for (let f = 0; f < 8; f++) if (files[f] && !files[f - 1]) islands++;
  return { count: mine.length, doubled, isolated, passed, islands };
}

function pawnText(fen, game, color) {
  const p = pawnFacts(fen, color), who = person(game, color);
  if (!p.count) return `${cap(who.subj)} ${have(who)} no pawns left.`;
  const bits = [`${p.count} pawn${s_(p.count)} in ${p.islands} group${s_(p.islands)}`];
  if (p.passed.length) bits.push(`passed pawn${s_(p.passed.length)} on ${list(p.passed)}`);
  if (p.doubled.length) bits.push(`doubled pawns on the ${list(p.doubled)}-file${s_(p.doubled.length)}`);
  if (p.isolated.length) bits.push(`isolated pawn${s_(p.isolated.length)} on the ${list(p.isolated)}-file${s_(p.isolated.length)}`);
  return `${cap(who.poss)} pawns: ${list(bits)}.`.replace(/ and isolated pawn on/, ' and an isolated pawn on').replace(/, isolated pawn on/, ', an isolated pawn on');
}

function developmentText(fen, game) {
  const { sq: b } = parseFen(fen);
  const out = [];
  for (const c of ['w', 'b']) {
    const home = (c === 'w' ? [1, 2, 5, 6] : [57, 58, 61, 62]).filter((s) => b[s] && b[s].c === c && 'nb'.includes(b[s].t)).length;
    const who = person(game, c);
    out.push(`${who.Subj}: ${4 - home} of 4 minor pieces developed`);
  }
  return `Development — ${out.join('; ')}.`;
}

/** hanging, attacked, undefended and pinned pieces on the board */
function tensionItems(fen, game) {
  const { sq: b } = parseFen(fen);
  const ov = positionOverlays(fen);
  const items = [];
  const P = (s) => `${NAME[b[s].t]} on ${sqName(s)}`;
  for (const h of ov.hanging) {
    const who = person(game, h.color);
    items.push(`${cap(who.poss)} ${P(h.sq)} is hanging — it can be won${h.by != null ? ` (the ${P(h.by)} attacks it)` : ''}.`);
  }
  for (const h of ov.harassed) {
    if (ov.hanging.some((x) => x.sq === h.sq)) continue;
    const who = person(game, h.piece.c);
    items.push(`${cap(who.poss)} ${P(h.sq)} is attacked by a cheaper piece (the ${P(h.by[0])}) and will have to move or be traded down.`);
  }
  // undefended pieces (rooks still on their corner squares don't count — they always are before castling)
  const loose = ov.loose.filter((l) => !ov.hanging.some((x) => x.sq === l.sq) && !(l.piece.t === 'r' && [0, 7, 56, 63].includes(l.sq)));
  for (const c of ['w', 'b']) {
    const ls = loose.filter((l) => l.piece.c === c).map((l) => `${P(l.sq)}${l.attacked ? ' (attacked!)' : ''}`);
    if (ls.length) items.push(`${cap(person(game, c).poss)} undefended piece${s_(ls.length)}: ${list(ls)} — loose pieces are the usual targets of forks and double attacks.`);
  }
  for (const p of ov.pins) {
    const who = person(game, p.color);
    items.push(`${cap(who.poss)} ${P(p.pinned)} is pinned ${p.absolute ? 'to the king (it cannot legally move off the line)' : `to the ${P(p.target)}`} by the ${P(p.pinner)}.`);
  }
  return items;
}

// ---------------------------------------------------------------- what a move does

function moveWords(fen, uci, opts = {}) {
  const mo = moveMotifs(fen, uci);
  if (!mo) return { mo, words: [] };
  const words = motifPhrases(mo, { opening: opts.opening, recapture: opts.recapture });
  const c = mo.mover.c, t = mo.mover.t;
  const fwd = c === 'w' ? (mo.to >> 3) - (mo.from >> 3) : (mo.from >> 3) - (mo.to >> 3);
  const center = ['d4', 'e4', 'd5', 'e5'].includes(sqName(mo.to));
  const backRank = c === 'w' ? mo.from < 8 : mo.from >= 56;
  if (!words.length && 'nb'.includes(t) && backRank) words.push(`develops the ${NAME[t]} to ${sqName(mo.to)}`);
  if (!words.length && !mo.captured && !mo.castle) {
    if (t === 'p') {
      const before = pawnFacts(fen, c), after = pawnFacts(new Chess(fen).move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] }).after, c);
      const newPassed = after.passed.filter((s) => !before.passed.includes(s) && s === sqName(mo.to));
      words.push(newPassed.length ? `creates a passed pawn on ${sqName(mo.to)}` : before.passed.includes(sqName(mo.from)) ? `pushes the passed pawn to ${sqName(mo.to)}` : `pushes the ${FILES[mo.to & 7]}-pawn to ${sqName(mo.to)}`);
    } else if (t === 'k') words.push(`moves the king to ${sqName(mo.to)}`);
    else if (center) words.push(`centralizes the ${NAME[t]} on ${sqName(mo.to)}`);
    else if (t === 'n' && ((mo.to & 7) === 0 || (mo.to & 7) === 7)) words.push(`puts the knight on the edge (${sqName(mo.to)})`);
    else if (fwd < 0) words.push(`pulls the ${NAME[t]} back to ${sqName(mo.to)}`);
    else words.push(`brings the ${NAME[t]} to ${sqName(mo.to)}`);
  }
  if (mo.captured && !words.some((w) => /wins|captures|recaptures|trades/.test(w))) words.unshift(`takes the ${NAME[mo.captured.t]} on ${sqName(mo.to)}`);
  return { mo, words };
}

/** a line, one move per item: what each move does, then where it ends up */
function stepByStep(fen, pv, n, game, finalEval) {
  const c = new Chess(fen);
  const side = fen.split(' ')[1];
  const out = [];
  let prevTo = null, prevCapture = false;
  for (let k = 0; k < Math.min(n, pv.length); k++) {
    const before = c.fen();
    let mv;
    try { mv = c.move({ from: pv[k].slice(0, 2), to: pv[k].slice(2, 4), promotion: pv[k][4] }); } catch { break; }
    const { words } = moveWords(before, pv[k], { recapture: prevCapture && prevTo === mv.to });
    const label = L(fen, pv, k + 1, moveLabel(before, mv.san));
    out.push(`${label} — ${c.isCheckmate() ? 'checkmate' : list(words.slice(0, 3)) || 'a quiet move'}.`);
    prevTo = mv.to; prevCapture = !!mv.captured;
    if (c.isCheckmate()) break;
  }
  const mat = lineMaterial(fen, pv.slice(0, n), side, n);
  const who = person(game, side), them = person(game, opp(side));
  const end = c.isCheckmate() ? 'it ends in checkmate'
    : mat.delta >= 1 ? `${who.subj} ${who.subj === 'you' ? 'come' : 'comes'} out ${materialWords(mat.gained, mat.lost, mat.delta)} ahead`
      : mat.delta <= -1 ? `${them.subj} ${them.subj === 'you' ? 'come' : 'comes'} out ${materialWords(mat.lost, mat.gained, -mat.delta)} ahead`
        : 'material stays level';
  out.push(`Where it leads: ${end}${finalEval ? `; the engine's evaluation at the end of the line is ${formatEval(finalEval)}` : ''}.`);
  return out;
}

// ---------------------------------------------------------------- tips

const TIPS = {
  'hung-piece': 'Blunder check before every move: for each of your pieces, ask "after this move, can it be taken for free?" — including the piece you just moved.',
  'ignored-threat': 'Start every move by asking what your opponent\'s last move threatens. Most lost games at club level come from a threat nobody looked at.',
  'allowed-mate': 'Before you commit, list your opponent\'s checks after your move. Checks are the most forcing moves, and mates hide behind them.',
  'allowed-fork': 'Forks hit two things at once. Watch the squares an enemy knight (or queen) could jump to next, especially with your king, queen or rooks on the same colour.',
  'allowed-pin': 'Pieces lined up with your king or queen can be pinned. Break the line before an enemy bishop or rook can use it.',
  'allowed-skewer': 'Valuable pieces on the same line (king, queen, rook) invite a skewer — keep them off shared files and diagonals.',
  'allowed-discovered': 'When an enemy piece can move out of the way of a rook, bishop or queen behind it, expect a discovered attack.',
  'missed-mate': 'Look at every check first — for both sides. Forced mates are found by checking checks, captures and threats, in that order.',
  'missed-fork': 'Scan for squares where one of your pieces would attack two targets at once — loose pieces and the king are the usual victims.',
  'missed-pin': 'Look for enemy pieces lined up with their king or queen; a bishop or rook on that line pins or skewers them.',
  'missed-discovered': 'If moving one of your pieces would uncover an attack by another, that is often the strongest move on the board.',
  'missed-material': 'Before making a plan move, check whether anything can simply be taken — captures and threats first.',
  positional: 'When nothing tactical is going on: improve your worst piece, keep your king safe and avoid creating pawn weaknesses you can\'t fix.',
  'time-trouble': 'This came with very little time left. Saving time early — playing the obvious moves quickly — pays off in exactly these moments.',
};

// ---------------------------------------------------------------- pieces shared by the breakdown and the summary

/** what every piece below needs to know about move k */
function moveCtx(game, a, k) {
  const m = game.moves[k], r = a.moves[k], P = a.positions[k], Q = a.positions[k + 1];
  if (!m || !r || !P || !Q) return null;
  const color = m.color, o = opp(color);
  const best = P.lines[0], second = P.lines[1];
  return {
    game, a, k, m, r, P, Q, color, o, best, second,
    me: person(game, color), op: person(game, o), lvl: levelOf(game, color),
    bestEval: best ? best.eval : P.eval, isBest: r.bestUci === m.uci, x: (P.h && P.h.x) || {},
    graded: !['book', 'forced'].includes(r.cls),
  };
}

/** the numbers behind the label, in one sentence */
function verdictLine(c) {
  const { m, r, me, color, bestEval, Q } = c;
  const bw = W(bestEval, color), pw = W(Q.eval, color);
  if (r.cls === 'book') return `${m.san} is a known opening move (it's in the opening book), so it isn't graded.`;
  if (r.cls === 'forced') return `${m.san} was the only legal move, so it isn't graded.`;
  if (c.isBest) return `${m.san} is the engine's first choice: ${me.poss} winning chances stay at ${bw}% (evaluation ${formatEval(Q.eval)}).`;
  return `${cap(me.poss)} winning chances: ${bw}% with the best move (${r.bestSan || '—'}), ${pw}% after ${m.san} — ${(+r.loss).toFixed(1)} percentage points lost.`;
}

/** what the opponent threatened before the move (an engine search with the move "passed"), or a mate-in-one threat */
function threatLine(c) {
  const { m, x, o, me, op } = c;
  if (x.thr && x.thr.pv && x.thr.pv.length) {
    const parts = m.before.split(' '); parts[1] = o; parts[3] = '-';
    const nf = parts.join(' ');
    const tsan = sanLine(nf, x.thr.pv, 1)[0];
    const mat = lineMaterial(nf, x.thr.pv, o);
    const mate = x.thr.eval.mate !== undefined && x.thr.eval.mate !== 0 && (x.thr.eval.mate > 0) === (o === 'w');
    const n2 = Math.max(1, Math.min(7, cashIn(nf, x.thr.pv, mate ? Math.abs(x.thr.eval.mate) : 0) || 3));
    const what = mate ? `mate in ${Math.abs(x.thr.eval.mate)}` : mat.delta >= 1 ? `winning ${materialWords(mat.gained, mat.lost, mat.delta)}` : `the evaluation would go to ${formatEval(x.thr.eval)}`;
    return { serious: mate || mat.delta >= 1, text: `If ${me.subj} could pass, ${op.subj} would play ${L(nf, x.thr.pv, n2, (o === 'b' ? '...' : '') + tsan)} — ${what} (${L(nf, x.thr.pv, n2)}). That's the threat ${me.subj} had to keep in mind.` };
  }
  const mt = mateThreat(m.before);
  return mt ? { serious: true, text: `${op.Subj} threatens mate in one: ${mt}.` } : null;
}

/** was it a position with only one good move? */
function criticalLine(c) {
  const { m, best, second, color, graded } = c;
  if (!best || !second || !graded) return null;
  const b1 = W(best.eval, color), b2 = W(second.eval, color), s1 = sanLine(m.before, [best.pv[0]], 1)[0], s2 = sanLine(m.before, [second.pv[0]], 1)[0];
  if (b1 - b2 >= 15) return { critical: true, text: `A critical moment: only ${s1} keeps ${b1}% — the next best move, ${s2}, gives ${b2}%. Positions like this deserve extra time.` };
  if (b1 - b2 < 3) return { critical: false, text: `Several moves were fine here (${s1} ${formatEval(best.eval)}, ${s2} ${formatEval(second.eval)}) — it wasn't a position with only one good move.` };
  return { critical: false, text: `${s1} is clearly the best move (${formatEval(best.eval)}); the next best, ${s2}, gives ${formatEval(second.eval)}.` };
}

/** how often players at this level (and strong players) choose the move — and the engine's */
function popularityLines(c) {
  const { m, r, P, x, lvl } = c;
  if (!P.h || !P.h.p) return [];
  const out = [];
  const ranked = Object.entries(P.h.p).sort((x1, y1) => y1[1] - x1[1]);
  const rank = ranked.findIndex(([u]) => u === m.uci) + 1;
  const pp = P.h.p[m.uci];
  const topSan = sanLine(m.before, [ranked[0][0]], 1)[0];
  out.push(pp != null ? `Popularity: ${pct(pp)} of ${lvl} play ${m.san} here${rank === 1 ? ' — their most popular choice' : rank ? ` — their ${nth(rank)} most popular choice; the most popular is ${topSan} (${pct(ranked[0][1])})` : `; the most popular is ${topSan} (${pct(ranked[0][1])})`}.` : `Popularity: fewer than 1 in 100 ${lvl} would play ${m.san} here — an unusual choice.`);
  const ref = (x.ref && x.ref.p) || P.h.r;
  if (ref) out.push(`${REF_ELO}-rated players: ${m.san} ${pct(ref[m.uci] ?? 0.002)}${r.bestUci && r.bestUci !== m.uci && ref[r.bestUci] != null ? `, the engine's ${r.bestSan} ${pct(ref[r.bestUci])}` : ''}.`);
  return out;
}

/** the clock: time on the move against the average; notable = a long think, or a quick move where only one move worked */
function clockLines(c) {
  const { game, a, m, r, me, color, best, second } = c;
  if (r.timeSpent == null) return { lines: [], notable: null };
  const mine = a.moves.map((z, i) => (game.moves[i].color === color ? z.timeSpent : null)).filter((t) => t != null);
  const avg = mine.reduce((s, t) => s + t, 0) / (mine.length || 1);
  const base = +((game.timeControl || '').split('+')[0]) || 0;
  const long = r.timeSpent > avg * 2.5 && r.timeSpent > 10;
  const rel = long ? ' — one of the longer thinks of the game' : r.timeSpent < avg / 3 ? ' — played quickly' : '';
  const low = m.clock != null && base && m.clock < base * 0.1;
  const lines = [`Time: ${secs(r.timeSpent)} on this move (${me.poss} average this game: ${secs(avg)})${rel}${m.clock != null ? `; ${secs(m.clock)} left on the clock${low ? ', under 10% of the starting time' : ''}` : ''}.`];
  let notable = long || low ? lines[0] : null;
  const crit = best && second && W(best.eval, color) - W(second.eval, color) >= 15;
  if (crit && r.timeSpent < Math.max(3, avg / 2) && r.cls !== 'best' && r.cls !== 'great') {
    lines.push(`Only one move worked here, and ${m.san} came after ${secs(r.timeSpent)} — this is the kind of moment to slow down for.`);
    notable = lines[1];
  }
  return { lines, notable };
}

/** was the opponent's previous error punished, and was this move punished? */
function nextLines(c) {
  const { game, a, k, m, r, Q, me, op, color, isBest } = c;
  const out = [];
  const pm = k > 0 ? game.moves[k - 1] : null, pr = k > 0 ? a.moves[k - 1] : null;
  if (pm && pr && ERR.has(pr.cls)) {
    out.push(`${op.Subj} had just played ${moveLabel(pm.before, pm.san)}, ${A[pr.cls]}. ${isBest || ['great', 'brilliant', 'excellent'].includes(r.cls) ? `${m.san} was the right answer.` : r.bestSan ? `The best answer to it was ${r.bestSan}${r.cls === 'miss' ? ', and that chance was missed' : ''}.` : ''}`);
  }
  const nm = game.moves[k + 1], nr = a.moves[k + 1];
  if (nm && nr) {
    const refUci = Q.lines[0] ? Q.lines[0].pv[0] : null;
    let t = `${op.Subj} replied ${moveLabel(m.after, nm.san)} (${CLASSES[nr.cls] ? CLASSES[nr.cls].label.toLowerCase() : nr.cls}).`;
    if (ERR.has(r.cls)) t += nm.uci === refUci ? ' That is exactly the engine\'s punishment.' : ` That isn't the engine's punishment (${sanLine(m.after, [refUci], 1)[0]}) — ${ERR.has(nr.cls) ? `${me.subj} got away with it` : `but it still kept ${op.poss} advantage`}.`;
    out.push(t);
    const e = a.positions[k + 2] ? a.positions[k + 2].eval : Q.eval;
    out.push(`After it the evaluation is ${formatEval(e)} — ${evalWords(W(e, color))} for ${me.obj}.`);
  } else out.push(`That was the last move of the game (${game.result || '*'}${game.termination ? `, ${game.termination}` : ''}).`);
  return out;
}

/** the lesson, if there is one */
function tipLines(c) {
  const { r } = c;
  const items = [];
  for (const t of r.tags || []) if (TIPS[t]) items.push(TIPS[t]);
  if (!items.length && ['great', 'brilliant'].includes(r.cls)) items.push('A move worth remembering: when only one move works, look for the forcing ones — checks, captures and threats — and calculate them to the end.');
  if (!items.length && r.hard) items.push('The engine sees something here that even strong players practically never would. Worth a look for curiosity, not something to drill.');
  return [...new Set(items)];
}

/**
 * The few facts about move k that matter most: the numbers behind the label, the threat, a critical moment, what
 * happened next, the clock if notable, how popular the move is, and the lesson. opts.besideCoach: leave out what the
 * coach's explanation already shows (the popularity box, a threat it already names).
 */
export function keyFacts(game, a, k, opts = {}) {
  const c = moveCtx(game, a, k);
  if (!c) return [];
  const out = [verdictLine(c)];
  const t = threatLine(c);
  const named = opts.besideCoach && /threatening/.test(plainComment(c.r.comment));
  if (t && (t.serious || ERR.has(c.r.cls)) && !named) out.push(t.text);
  const cr = criticalLine(c);
  if (cr && cr.critical) out.push(cr.text);
  const next = nextLines(c);
  // the reply is the interesting part after an error, the previous move after the opponent's error
  if (ERR.has(c.r.cls)) out.push(next.find((x1) => /replied/.test(x1)));
  else if (k > 0 && ERR.has(a.moves[k - 1].cls)) out.push(next[0]);
  const cl = clockLines(c);
  if (cl.notable) out.push(cl.notable);
  if (c.graded && !opts.besideCoach) out.push(popularityLines(c)[0]);
  out.push(tipLines(c)[0]);
  return out.filter(Boolean);
}

// ---------------------------------------------------------------- one move

/**
 * The full breakdown of game move k. opts: { style ('human'|'relative'|'engine') }.
 */
export function moveBreakdown(game, a, k, opts = {}) {
  const m = game.moves[k], r = a.moves[k], P = a.positions[k], Q = a.positions[k + 1];
  if (!m || !r || !P || !Q) return [];
  const color = m.color, o = opp(color);
  const me = person(game, color), op = person(game, o);
  const lvl = levelOf(game, color), olvl = levelOf(game, o);
  const best = P.lines[0], second = P.lines[1];
  const bestEval = best ? best.eval : P.eval;
  const isBest = r.bestUci === m.uci;
  const x = (P.h && P.h.x) || {};
  const sections = [];
  const sec = (title, items) => { const it = items.filter(Boolean); if (it.length) sections.push({ title, items: it }); };
  const phaseName = { opening: 'the opening', middlegame: 'the middlegame', endgame: 'the endgame' }[r.phase] || r.phase;
  const c = moveCtx(game, a, k);

  // ---- 1. the verdict, and exactly why
  {
    const items = [];
    const bw = W(bestEval, color), pw = W(Q.eval, color);
    items.push(verdictLine(c));
    if (c.graded && !isBest) {
      items.push(`In expected points (1 for a win, ½ for a draw): ${(bw / 100).toFixed(2)} → ${(pw / 100).toFixed(2)}.`);
      items.push(`Evaluation: ${formatEval(bestEval)} after the best move, ${formatEval(Q.eval)} after ${m.san} — ${r.cpLoss} centipawn${s_(r.cpLoss)} (hundredths of a pawn) lost. Move accuracy: ${r.acc}%.`);
    }
    if (!['book', 'forced'].includes(r.cls)) {
      items.push('How labels are given, by winning chances lost: Excellent under 2 · Good 2–5 · Inaccuracy 5–10 · Mistake 10–20 · Blunder 20 or more.');
      const rule = {
        miss: `It counts as a Miss rather than a mistake or blunder: there was a real chance to win (${bw}% with ${r.bestSan}) — after an opponent's error, a forced mate or a clean material win — and ${m.san} let it go while ${me.subj} still ${have(me)} a playable position.`,
        great: `It counts as Great: it is the only move that keeps the position${second ? ` — the next best, ${sanLine(m.before, [second.pv[0]], 1)[0]}, scores ${W(second.eval, color)}% instead of ${bw}%` : ''} — and it isn't a simple recapture or a free piece${opts.style === 'human' ? ', nor a move strong players play automatically' : opts.style === 'relative' ? ', nor a move most players at this rating play anyway' : ''}.`,
        brilliant: `It counts as Brilliant: it really sacrifices material (it isn't simply won back if taken) and is still the best (or practically equal to the best) move, and the next best move wasn't already completely winning.`,
      }[r.cls];
      if (rule) items.push(rule);
      const mateVs = (e) => e && e.mate !== undefined && e.mate !== 0 && (e.mate > 0) !== (color === 'w');
      if (mateVs(Q.eval) && ERR.has(r.cls) && r.loss < 10) items.push(`It walks into a forced mate (in ${Math.abs(Q.eval.mate)}) that the best move avoided, which always counts as at least a mistake — even if the position was already lost on the evaluation.`);
      if (r.v) {
        const lab = (c) => CLASSES[c] ? CLASSES[c].label : c;
        items.push(`What each way of judging says: engine-strict — ${lab(r.v.e)}; objective — ${lab(r.v.o)}${r.v.o !== r.v.e ? ` (counts ${r.v.ol} of the ${(+r.loss).toFixed(1)} points)` : ''}; relative to the players' ratings — ${lab(r.v.r)}${r.v.r !== r.v.e ? ` (counts ${r.v.rl})` : ''}. You're using ${opts.style === 'engine' ? 'engine-strict' : opts.style === 'relative' ? 'relative' : 'objective'} (Settings → Move judgement).`);
      } else if (P.h && P.h.x && ERR.has(r.cls)) items.push('All three ways of judging (engine-strict, objective, relative) agree on this one.');
    }
    sec(`Why it's ${A[r.cls] || r.cls}`, items);
  }

  // ---- 2. the position before the move
  {
    const items = [];
    const n = Math.floor(k / 2) + 1;
    items.push(`Move ${n} of ${Math.ceil(game.moves.length / 2)}, ${phaseName}; ${me.subj === 'you' ? 'your' : `${me.Subj}'s`} turn.`);
    items.push(`The engine rates the position ${formatEval(P.eval)}: ${evalWords(W(P.eval, color))} for ${me.obj} (${W(P.eval, color)}% winning chances, ${W(P.eval, o)}% for ${op.obj}).`);
    items.push(materialText(m.before, game, color));
    items.push(kingText(m.before, game, color));
    items.push(kingText(m.before, game, o));
    if (r.phase === 'opening' || k < 30) items.push(developmentText(m.before, game));
    items.push(pawnText(m.before, game, color));
    items.push(pawnText(m.before, game, o));
    items.push(...tensionItems(m.before, game));
    const t = threatLine(c);
    if (t) items.push(t.text);
    const cr = criticalLine(c);
    if (cr) items.push(cr.text);
    sec('The position before the move', items);
  }

  // ---- 3. what the move does
  {
    const items = [];
    const prev = k > 0 ? game.moves[k - 1] : null;
    const { mo, words } = moveWords(m.before, m.uci, { opening: r.phase === 'opening', recapture: !!(prev && prev.captured && prev.to === m.to) });
    items.push(`${m.san} ${list(words) || 'is a quiet move'}.`);
    if (mo) {
      for (const h of mo.hangs) items.push(`Afterwards ${me.poss} ${NAME[h.piece.t]} on ${sqName(h.sq)} can be won (worth ${h.loss} point${s_(h.loss)}).`);
      for (const h of mo.ignored) items.push(`It leaves ${me.poss} ${NAME[h.piece.t]} on ${sqName(h.sq)} en prise — it was attacked before and still is.`);
      for (const h of mo.newThreats) items.push(`It creates a threat against the ${NAME[h.piece.t]} on ${sqName(h.sq)}.`);
      for (const d of mo.defended) items.push(`It takes care of ${me.poss} ${NAME[d.piece.t]}${d.sq === mo.from ? ', which was in danger' : ` on ${sqName(d.sq)}`}.`);
      if (mo.sacrifice) items.push(`It offers material: the ${NAME[mo.sacrifice.piece.t]} on ${sqName(mo.sacrifice.sq)} can be taken.`);
      // castling rights given up by this move (other than by castling)
      const rights = (fen) => { const c = fen.split(' ')[2]; return color === 'w' ? { k: c.includes('K'), q: c.includes('Q') } : { k: c.includes('k'), q: c.includes('q') }; };
      const rb = rights(m.before), ra = rights(m.after);
      const lost = [rb.k && !ra.k && 'kingside', rb.q && !ra.q && 'queenside'].filter(Boolean);
      if (lost.length && !mo.castle) items.push(`It gives up ${me.poss} right to castle ${list(lost)}.`);
    }
    items.push(...popularityLines(c));
    items.push(...clockLines(c).lines);
    sec(`What ${m.san} does`, items);
  }

  // ---- 4. every candidate the review looked at
  if (!['book', 'forced'].includes(r.cls)) {
    const rows = new Map();
    const add = (u, e, pv, tag) => {
      if (!u) return;
      const row = rows.get(u) || { u, e: null, pv: [u], tags: new Set() };
      if (e && row.e == null) { row.e = e; row.pv = pv || [u]; }
      if (tag) row.tags.add(tag);
      rows.set(u, row);
    };
    P.lines.forEach((l, i) => add(l.pv[0], l.eval, l.pv, i === 0 ? 'engine\'s choice' : 'engine\'s 2nd'));
    for (const [u, ev, pv] of x.alt || []) add(u, ev, pv);
    add(m.uci, Q.eval, [m.uci, ...(Q.lines[0] ? Q.lines[0].pv : [])], 'played');
    if (P.h && P.h.p) Object.entries(P.h.p).sort((x1, y1) => y1[1] - x1[1]).slice(0, 3).forEach(([u]) => add(u, null, null));
    const refP = (x.ref && x.ref.p) || P.h && P.h.r;
    const items = [...rows.values()].sort((r1, r2) => (r2.e ? W(r2.e, color) : -1) - (r1.e ? W(r1.e, color) : -1)).map((row) => {
      const san = sanLine(m.before, [row.u], 1)[0] || row.u;
      const ref = L(m.before, row.pv, Math.min(row.pv.length, 6), san);
      const ev = row.e ? `${formatEval(row.e)} (${W(row.e, color)}%)` : 'not evaluated';
      const py = P.h && P.h.p ? P.h.p[row.u] : null;
      const pr = refP ? refP[row.u] : null;
      const tags = [...row.tags];
      return `${ref} — ${ev}${py != null ? ` · ${pct(py)} of ${lvl}` : ''}${pr != null ? ` · ${pct(pr)} of ${REF_ELO}-rated players` : ''}${tags.length ? ` · ${tags.join(', ')}` : ''}`;
    });
    if (items.length > 1) sec('The candidate moves', [...items, 'Percentages after the evaluation are winning chances for the side to move; the others are how often players pick the move (Maia).']);
  }

  // ---- 5. the lines, move by move
  for (const l of r.lines || []) {
    const n = Math.min(8, Math.max((l.show || 3) + 1, 2), l.ucis.length);
    sec(`${l.label}: move by move`, [`${l.note ? cap(l.note) + '.' : ''}`, ...stepByStep(l.fen, l.ucis, n, game)]);
  }

  // ---- 6. what happened next (and what came before)
  sec('What happened next', nextLines(c));

  // ---- 7. the game around it
  {
    const items = [];
    const hist = [];
    for (let j = Math.max(0, k - 6); j <= k + 1 && j < a.positions.length; j++) if ((j - k) % 2 === 0 || j === k + 1) hist.push(W(a.positions[j].eval, color));
    if (hist.length > 2) items.push(`${cap(me.poss)} winning chances over the last few moves: ${hist.join('% → ')}%.`);
    const mine = a.moves.map((z, i) => ({ z, i })).filter(({ i }) => game.moves[i].color === color);
    if (ERR.has(r.cls)) {
      const same = mine.filter(({ z, i }) => i <= k && z.cls === r.cls).length;
      const any = mine.filter(({ z, i }) => i <= k && ERR.has(z.cls)).length;
      items.push(`This is ${me.poss} ${nth(same)} ${CLASSES[r.cls].label.toLowerCase()} of the game${any > same ? `, and ${nth(any)} error overall` : ''}.`);
      const biggest = mine.reduce((b1, cur) => (cur.z.loss > b1.z.loss ? cur : b1), mine[0]);
      if (biggest && biggest.i === k) items.push(`It is the biggest drop of the game for ${me.obj}.`);
    }
    const before = W(P.eval, color), after = W(Q.eval, color);
    if (before >= 60 && after <= 40) {
      const back = a.positions.slice(k + 2).some((p) => W(p.eval, color) >= 60);
      items.push(`This is a turning point: ${me.subj} ${be(me)} better before it and worse after it${back ? ', though the advantage came back later' : ' — and the advantage never came back'}.`);
    } else if (before <= 40 && after >= 60) items.push('This turned the game around: from worse to better.');
    const ph = a.moves[k + 1] && a.moves[k + 1].phase !== r.phase ? `The game moves into ${{ middlegame: 'the middlegame', endgame: 'the endgame' }[a.moves[k + 1].phase] || a.moves[k + 1].phase} after this move.` : '';
    items.push(ph);
    sec('In the context of the game', items);
  }

  // ---- 8. opening explorer
  const ex = explorerMoves(m.before);
  if (ex && ex.length) {
    const row = ex.find((z) => z.uci === m.uci), top = ex.slice(0, 3);
    const items = [`This position appears in ${ex.total.toLocaleString()} rated Lichess games in the built-in explorer.`];
    items.push(`Most played: ${top.map((z) => `${z.san} ${z.pct.toFixed(0)}% (scores ${scoreFor(z, ex.turn).toFixed(0)}%)`).join(', ')}.`);
    items.push(row ? `${m.san} was played in ${row.pct.toFixed(1)}% of them and scored ${scoreFor(row, ex.turn).toFixed(0)}% for the side that played it.` : `${m.san} isn't in the explorer for this position — ${me.subj} left the well-trodden paths here.`);
    if (r.opening) items.push(`Opening: ${r.opening}.`);
    if (r.cls !== 'book' && k > 0 && a.moves[k - 1] && a.moves[k - 1].cls === 'book') items.push('This is the first move out of the opening book.');
    sec('Opening explorer', items);
  } else if (r.opening) sec('Opening', [`Opening: ${r.opening}.`]);

  // ---- 9. endgame
  if (r.phase === 'endgame') {
    const { cnt, bishops } = inventory(m.before);
    const { sq: b } = parseFen(m.before);
    const items = [`Material: ${person(game, 'w').Subj} — ${pieceList(cnt.w)}; ${person(game, 'b').Subj} — ${pieceList(cnt.b)}.`];
    if (bishops.w.length === 1 && bishops.b.length === 1 && bishops.w[0] !== bishops.b[0]) items.push('Opposite-coloured bishops: these endgames are often drawn even a pawn or two down.');
    const centre = (c) => { const s = kingSq(b, c); return Math.max(Math.abs((s & 7) - 3.5), Math.abs((s >> 3) - 3.5)); };
    const cw = centre(color), co = centre(o);
    if (Math.abs(cw - co) >= 1) items.push(`${cw < co ? `${cap(me.poss)} king is more active (closer to the centre)` : `${cap(op.poss)} king is more active (closer to the centre)`} — in the endgame the king is a fighting piece.`);
    const pmine = pawnFacts(m.before, color), pthem = pawnFacts(m.before, o);
    if (pmine.passed.length || pthem.passed.length) items.push(`Passed pawns: ${me.subj} — ${pmine.passed.length ? list(pmine.passed) : 'none'}; ${op.subj} — ${pthem.passed.length ? list(pthem.passed) : 'none'}.`);
    if (pieceMaterial(b) === 0) items.push('A pure pawn endgame: every tempo counts, and king position decides.');
    sec('Endgame', items);
  }

  // ---- 10. takeaway
  sec('Takeaway', tipLines(c));

  return sections;
}

// ---------------------------------------------------------------- the whole game

export function gameReport(game, a) {
  const sections = [];
  const sec = (title, items) => { const it = items.filter(Boolean); if (it.length) sections.push({ title, items: it }); };
  const s = a.summary;
  const name = (c) => (c === 'w' ? game.white : game.black);
  const who = (c) => person(game, c);
  const mv = (i) => moveLabel(game.moves[i].before, game.moves[i].san);
  const N = game.moves.length;

  // overview
  sec('Overview', [
    `${game.white}${game.whiteElo ? ` (${game.whiteElo})` : ''} vs ${game.black}${game.blackElo ? ` (${game.blackElo})` : ''} — ${game.result || '*'}${game.termination ? `, ${game.termination}` : ''}, ${Math.ceil(N / 2)} moves${game.timeControl ? `, ${tcText(game.timeControl)}` : ''}.`,
    ...['w', 'b'].map((c) => s[c] && s[c].moves ? `${name(c)}: accuracy ${s[c].accuracy != null ? s[c].accuracy.toFixed(1) : '–'}%, ACPL ${s[c].acpl}, estimated Elo for this game ${s[c].estElo || '–'} — ${['brilliant', 'great', 'inaccuracy', 'mistake', 'miss', 'blunder'].map((k) => (s[c].counts[k] ? countOf(s[c].counts[k], k) : '')).filter(Boolean).join(', ') || 'no errors'}.` : ''),
  ]);

  // opening
  {
    const items = [];
    if (s.opening) items.push(`Opening: ${s.opening.name}${s.opening.eco ? ` (${s.opening.eco})` : ''}.`);
    const out = a.moves.findIndex((r) => r.cls !== 'book');
    if (out > 0) items.push(`Both sides followed opening theory for ${Math.ceil(out / 2)} move${s_(Math.ceil(out / 2))}; ${who(game.moves[out].color).subj} left it first with ${mv(out)}.`);
    else if (out === 0) items.push('The game left the opening book right away.');
    const endOpen = a.moves.findIndex((r) => r.phase !== 'opening');
    if (endOpen > 0) items.push(`At the end of the opening (move ${Math.floor(endOpen / 2) + 1}) the evaluation was ${formatEval(a.positions[endOpen].eval)}: ${evalWords(W(a.positions[endOpen].eval, 'w'))} for White.`);
    sec('Opening', items);
  }

  // the flow: who was better when
  {
    const zone = (e) => { const w = winFor(e, 'w'); return w >= 65 ? 'w' : w <= 35 ? 'b' : '='; };
    const segs = [];
    a.positions.slice(1).forEach((p, i) => {
      const z = zone(p.eval);
      const last = segs[segs.length - 1];
      if (last && last.z === z) { last.to = i; if (Math.abs(winFor(p.eval, 'w') - 50) > Math.abs(winFor(last.peak, 'w') - 50)) last.peak = p.eval; } else segs.push({ z, from: i, to: i, peak: p.eval });
    });
    // merge very short blips into their neighbours
    const merged = [];
    for (const g of segs) {
      const last = merged[merged.length - 1];
      if (last && (last.z === g.z || (g.to - g.from < 2 && segs.length > 3))) {
        last.to = g.to;
        if (last.z === g.z && Math.abs(winFor(g.peak, 'w') - 50) > Math.abs(winFor(last.peak, 'w') - 50)) last.peak = g.peak;
      } else merged.push({ ...g });
    }
    const items = merged.map((g) => {
      const a1 = Math.floor(g.from / 2) + 1, a2 = Math.floor(g.to / 2) + 1;
      const range = a1 === a2 ? `Move ${a1}` : `Moves ${a1}–${a2}`;
      return `${range}: ${g.z === '=' ? 'roughly balanced' : `${who(g.z).subj === 'you' ? 'you were' : `${who(g.z).Subj} was`} better (at best ${formatEval(g.peak)})`}.`;
    });
    sec('How the game went', items);
  }

  // turning points
  sec('Turning points', turningPoints(game, a).map(({ r, i, d, why }) => `${mv(i)} by ${who(game.moves[i].color).subj} (${CLASSES[r.cls] ? CLASSES[r.cls].label.toLowerCase() : r.cls}) swung the game by ${Math.round(d)} points of winning chances${why ? `: ${why}` : '.'}`));

  // errors by phase, per player
  {
    const items = [];
    for (const c of ['w', 'b']) {
      const rows = ['opening', 'middlegame', 'endgame'].map((ph) => {
        const errs = a.moves.filter((r, i) => game.moves[i].color === c && r.phase === ph && ERR.has(r.cls));
        const moves = a.moves.filter((r, i) => game.moves[i].color === c && r.phase === ph).length;
        return moves ? `${ph} ${errs.length} error${s_(errs.length)} in ${moves} move${s_(moves)}${s[c].phases[ph] != null ? ` (accuracy ${s[c].phases[ph].toFixed(0)}%)` : ''}` : '';
      }).filter(Boolean);
      if (rows.length) items.push(`${name(c)}: ${rows.join('; ')}.`);
    }
    sec('Errors by phase', items);
  }

  // missed chances
  {
    const items = [];
    a.moves.forEach((r, i) => {
      if (i === 0) return;
      const pr = a.moves[i - 1];
      if (ERR.has(pr.cls) && !['best', 'great', 'brilliant', 'excellent'].includes(r.cls) && r.loss >= 5) {
        items.push(`${mv(i - 1)} (${pr.cls}): the best answer was ${r.bestSan || 'the engine move'}, but ${who(game.moves[i].color).subj} played ${mv(i)} (${r.cls}).`);
      }
    });
    sec('Errors that went unpunished', items.slice(0, 8));
  }

  // themes
  {
    const items = [];
    for (const c of ['w', 'b']) {
      const tags = {};
      a.moves.forEach((r, i) => { if (game.moves[i].color === c && ERR.has(r.cls)) for (const t of r.tags || []) tags[t] = (tags[t] || 0) + 1; });
      const top = Object.entries(tags).sort((x1, y1) => y1[1] - x1[1]);
      if (top.length) items.push(`${name(c)}: ${top.map(([t, n]) => `${t.replace(/-/g, ' ')} ×${n}`).join(', ')}.`);
    }
    const mine = game.youColor || game.userColor;
    if (mine) {
      const tags = {};
      a.moves.forEach((r, i) => { if (game.moves[i].color === mine && ERR.has(r.cls)) for (const t of r.tags || []) tags[t] = (tags[t] || 0) + 1; });
      // the most frequent specific themes first; the generic "positional" tip only if there's nothing else
      Object.entries(tags).sort((x1, y1) => (x1[0] === 'positional') - (y1[0] === 'positional') || y1[1] - x1[1]).slice(0, 3)
        .forEach(([t]) => { if (TIPS[t]) items.push(`Tip (${t.replace(/-/g, ' ')}): ${TIPS[t]}`); });
    }
    sec('What the errors had in common', items);
  }

  // time
  {
    const items = [];
    for (const c of ['w', 'b']) {
      const ts = a.moves.map((r, i) => ({ r, i })).filter(({ r, i }) => game.moves[i].color === c && r.timeSpent != null);
      if (!ts.length) continue;
      const avg = ts.reduce((x1, { r }) => x1 + r.timeSpent, 0) / ts.length;
      const longest = ts.slice().sort((x1, y1) => y1.r.timeSpent - x1.r.timeSpent).slice(0, 3);
      const fastErr = ts.filter(({ r }) => ERR.has(r.cls) && r.timeSpent < avg / 2).length;
      const last = [...game.moves].reverse().find((m2) => m2.color === c && m2.clock != null);
      items.push(`${name(c)}: ${secs(avg)} per move on average; longest thinks ${longest.map(({ r, i }) => `${mv(i)} ${secs(r.timeSpent)} (${r.cls})`).join(', ')}${fastErr ? `; ${fastErr} error${s_(fastErr)} played in under half the usual time` : ''}${last ? `; ${secs(last.clock)} left at the end` : ''}.`);
      const trouble = ts.filter(({ r }) => (r.tags || []).includes('time-trouble')).length;
      if (trouble) items.push(`${name(c)} made ${trouble} error${s_(trouble)} with under 10% of the starting time left.`);
    }
    sec('The clock', items);
  }

  // the end
  {
    const last = a.positions[a.positions.length - 1];
    const w = winFor(last.eval, 'w');
    const res = game.result;
    const items = [`Final evaluation: ${formatEval(last.eval)} — ${w >= 65 ? 'White was winning' : w <= 35 ? 'Black was winning' : 'roughly balanced'} when the game ended.`];
    if ((res === '1-0' && w < 35) || (res === '0-1' && w > 65)) items.push('The result went against the board: the side that won was objectively worse at the end (time, resignation or a last blunder).');
    if (res === '1/2-1/2' && (w >= 75 || w <= 25)) items.push(`The game was drawn although ${w >= 75 ? 'White' : 'Black'} was winning on the board.`);
    sec('How it ended', items);
  }

  return sections;
}

/** the biggest swings of the game (at most five, in game order): { i, r, d (points of winning chances), why } */
export function turningPoints(game, a) {
  return a.moves.map((r, i) => ({ r, i, d: Math.abs(winFor(a.positions[i + 1].eval, 'w') - winFor(a.positions[i].eval, 'w')) }))
    .filter((z) => z.d >= 15).sort((x1, y1) => y1.d - x1.d).slice(0, 5).sort((x1, y1) => x1.i - y1.i)
    .map((z) => ({ ...z, why: `${plainComment(z.r.comment).replace(/^.*?\.\s/, '').split('. ')[0].replace(/\.$/, '')}.`.replace(/^\.$/, '') }));
}

/** the parts of the game report that matter most, for the Summary tab */
export function gameHighlights(game, a) {
  const rep = Object.fromEntries(gameReport(game, a).map((x) => [x.title, x.items]));
  return {
    flow: rep['How the game went'] || [],
    turning: turningPoints(game, a),
    work: rep['What the errors had in common'] || [],
    clock: rep['The clock'] || [],
    end: rep['How it ended'] || [],
  };
}

/**
 * The lessons of a game for one side: its errors grouped by what went wrong (the theme tags), the costliest groups
 * first — at most three, the generic "positional" group only if there's little else. Engine-only moments don't count.
 * [{ tag, plies: [move indices], cost (points of winning chances), tip }]
 */
export function gameLessons(game, a, color) {
  const groups = new Map();
  a.moves.forEach((r, i) => {
    if (game.moves[i].color !== color || !ERR.has(r.cls) || r.hard) return;
    const tag = (r.tags || []).find((t) => t !== 'time-trouble') || 'positional';
    const g0 = groups.get(tag) || { tag, plies: [], cost: 0 };
    g0.plies.push(i);
    g0.cost += r.ploss ?? r.loss;
    groups.set(tag, g0);
  });
  const all = [...groups.values()].sort((x, y) => y.cost - x.cost);
  const specific = all.filter((l) => l.tag !== 'positional');
  return (specific.length >= 2 ? specific : all).slice(0, 3).map((l) => ({ ...l, cost: Math.round(l.cost), tip: TIPS[l.tag] || '' }));
}
