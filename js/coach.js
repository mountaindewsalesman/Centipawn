// "Coach": turns engine output + detected tactics into plain-language explanations.
// Everything here is grounded in the engine's lines and concrete board geometry, so it never invents ideas.
import { Chess } from '../vendor/chess.js';
import { NAME, VAL, parseFen, applyUci, material, sqName, moveMotifs, opp, attacksFrom, attackers, kingSq, see } from './tactics.js';
import { winFor, formatEval } from './evals.js';
import { REF_ELO } from './practical.js';

// ------------------------------------------------------------------ helpers

export function sanLine(fen, ucis, max = 8) {
  const c = new Chess(fen);
  const out = [];
  for (const u of ucis.slice(0, max)) {
    try { out.push(c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] }).san); } catch { break; }
  }
  return out;
}

/** "12...Nxe5 13.Qxe5 d6" */
export function numberedLine(fen, sans) {
  const [, turn, , , , full] = fen.split(' ');
  let n = +full || 1, white = turn === 'w';
  const parts = [];
  sans.forEach((s, i) => {
    if (white) parts.push(`${n}.${s}`);
    else parts.push(i === 0 ? `${n}...${s}` : s);
    if (!white) n++;
    white = !white;
  });
  return parts.join(' ');
}

export const uciToSan = (fen, uci) => sanLine(fen, [uci], 1)[0] || uci;

/** material change for `color` along a line, settled at a quiet point */
export function lineMaterial(fen, ucis, color, maxPlies = 8) {
  let b = parseFen(fen).sq;
  const start = material(b);
  const gained = [], lost = [];
  let n = Math.min(ucis.length, maxPlies);
  // don't stop in the middle of an exchange
  while (n > 0 && n < ucis.length && n < maxPlies + 3) {
    const to = ucis[n - 1].slice(2, 4), nextTo = ucis[n].slice(2, 4);
    if (to !== nextTo) break;
    n++;
  }
  for (let i = 0; i < n; i++) {
    const u = ucis[i];
    const fromSq = u.slice(0, 2), toSq = u.slice(2, 4);
    const fi = 'abcdefgh'.indexOf(fromSq[0]) + (+fromSq[1] - 1) * 8;
    const ti = 'abcdefgh'.indexOf(toSq[0]) + (+toSq[1] - 1) * 8;
    const mover = b[fi];
    if (!mover) break;
    let cap = b[ti];
    if (!cap && mover.t === 'p' && (fi & 7) !== (ti & 7)) cap = { t: 'p', c: opp(mover.c) };
    if (cap) (cap.c === color ? lost : gained).push(cap.t);
    if (u.length > 4) (mover.c === color ? gained : lost).push('=' + u[4]);
    b = applyUci(b, u);
  }
  const end = material(b);
  const delta = (end[color] - start[color]) - (end[opp(color)] - start[opp(color)]);
  return { delta, gained, lost, plies: n };
}

/**
 * How many plies of a line a person has to see to get its point: up to where it has won its material (exchanges
 * finished), or to the mate (mateIn = moves to mate for the side starting the line); 0 for a line that wins nothing.
 */
export function cashIn(fen, pv, mateIn = 0) {
  if (mateIn) return Math.min(pv.length, 2 * mateIn - 1);
  const side = fen.split(' ')[1];
  const fin = lineMaterial(fen, pv, side).delta;
  if (fin < 1) return 0;
  for (let L = 1; L <= pv.length; L++) {
    const m = lineMaterial(fen, pv, side, L);
    if (m.delta >= fin) return m.plies;
  }
  return pv.length;
}

/** describe a net material gain in words */
export function materialWords(gained, lost, delta) {
  const g = gained.filter((x) => x[0] !== '='), l = lost.filter((x) => x[0] !== '=');
  // cancel the trades (a knight for a bishop is a trade too); what's left is what the line nets — so the earliest
  // captures cancel first, and the last capture is the one that "wins"
  const val = (x) => VAL[x];
  for (let j = l.length - 1; j >= 0; j--) {
    const i = g.findIndex((x) => val(x) === val(l[j]));
    if (i >= 0) { g.splice(i, 1); l.splice(j, 1); }
  }
  const proms = gained.filter((x) => x[0] === '=');
  if (proms.length && delta >= 5) return 'a new queen';
  if (g.length === 1 && g[0] === 'r' && l.length === 1 && 'nb'.includes(l[0])) return 'the exchange';
  if (g.length === 1 && !l.length) return g[0] === 'q' ? 'the queen' : g[0] === 'p' ? 'a pawn' : `a ${NAME[g[0]]}`;
  if (g.length === 1 && g[0] !== 'p' && l.length && l.every((x) => x === 'p')) return `${g[0] === 'q' ? 'the queen' : `a ${NAME[g[0]]}`} for ${l.length === 1 ? 'a pawn' : `${l.length} pawns`}`;
  if (g.length && !l.length && g.every((x) => x === 'p')) return `${g.length} pawns`;
  if (delta >= 8) return 'a large amount of material';
  if (delta >= 3) return 'a piece';
  if (delta === 2 && g.length && g.every((x) => x === 'p')) return 'two pawns';
  if (delta === 2) return 'material';
  return 'a pawn';
}

/** what the better move does for the evaluation: keeps an edge / holds the balance / limits the damage */
export function keepsWords(win, e) {
  if (win >= 56) return `keeping ${evalWords(win)}`;
  if (win > 44) return 'keeping the balance';
  return `limiting the damage (${formatEval(e)})`;
}

export function evalWords(win) {
  if (win >= 85) return 'a winning position';
  if (win >= 65) return 'a clear advantage';
  if (win >= 56) return 'a slight edge';
  if (win > 44) return 'a roughly equal position';
  if (win > 35) return 'a slightly worse position';
  if (win > 15) return 'a difficult position';
  return 'a lost position';
}

/** does `color` (who just moved) threaten mate in one if it were their move again? */
export function mateThreat(fenAfter) {
  const parts = fenAfter.split(' ');
  parts[1] = parts[1] === 'w' ? 'b' : 'w';
  parts[3] = '-';
  try {
    const c = new Chess(parts.join(' '));
    if (c.inCheck()) return null;
    // SAN already marks mating moves with '#', so no need to play each move out
    return c.moves().find((san) => san.endsWith('#')) || null;
  } catch { /* illegal flipped position (e.g. we gave check) */ }
  return null;
}

const P = (b, s) => `${NAME[b[s].t]} on ${sqName(s)}`;
export const list = (xs) => (xs.length <= 1 ? xs.join('') : xs.slice(0, -1).join(', ') + ' and ' + xs[xs.length - 1]);

export function person(game, color) {
  // "you" only for the side that is actually you (a name from Settings), otherwise White/Black
  if (game.youColor === color) return { subj: 'you', Subj: 'You', poss: 'your', obj: 'you' };
  const n = color === 'w' ? 'White' : 'Black';
  return { subj: n, Subj: n, poss: n + "'s", obj: n };
}

// ------------------------------------------------------------------ motif sentences

/** short phrases describing what a move does (positive content) */
export function motifPhrases(m, opts = {}) {
  if (!m) return [];
  const out = [];
  const b = m.after;
  if (m.doubleCheck) out.push('gives a double check');
  if (m.fork) {
    // biggest targets first; pawns only when they're among the main targets
    const t = [...m.fork].sort((x, y) => VAL[b[y].t] - VAL[b[x].t]);
    const big = t.filter((s) => b[s].t !== 'p');
    out.push(`forks the ${list((big.length >= 2 ? big : t).map((s) => P(b, s)))}`);
  }
  if (m.skewer) out.push(`skewers the ${NAME[b[m.skewer.front].t]} to the ${P(b, m.skewer.back)}`);
  if (m.pinsCreated) for (const p of m.pinsCreated) if (b[p.pinned].t !== 'p') out.push(`pins the ${NAME[b[p.pinned].t]} to the ${NAME[b[p.target].t]}`);
  if (m.discovered && !m.doubleCheck && !(m.fork && m.fork.includes(m.discovered[0].target))) {
    const d = m.discovered[0];
    out.push(b[d.target].t === 'k' ? `uncovers a discovered check from the ${NAME[b[d.by].t]}` : `uncovers a discovered attack on the ${P(b, d.target)}`);
  }
  if (m.captured && opts.recapture) out.push(`recaptures on ${sqName(m.to)}`);
  else if (m.captured && opts.inReturn && Math.abs(VAL[m.captured.t] - VAL[opts.inReturn]) <= 1) out.push(`takes the ${NAME[m.captured.t]} on ${sqName(m.to)} in return`);
  else if (m.captured && m.captureNet > 0 && !m.fork) {
    const paid = VAL[m.captured.t] - m.captureNet; // what the capturing piece costs if it's taken back
    if (m.captureNet >= VAL[m.captured.t]) out.push(`wins the ${NAME[m.captured.t]} on ${sqName(m.to)}`);
    else if (m.captured.t === 'r' && 'nb'.includes(m.mover.t)) out.push('wins the exchange');
    else if (paid === VAL[m.mover.t]) out.push(`wins the ${NAME[m.captured.t]} for ${m.mover.t === 'p' ? 'a pawn' : `a ${NAME[m.mover.t]}`}`);
    else out.push(`takes the ${NAME[m.captured.t]} on ${sqName(m.to)} and comes out ahead`);
  }
  if (!opts.recapture && m.captured && m.captureNet === 0 && VAL[m.captured.t] === VAL[m.mover.t] && m.captured.t !== 'p') out.push(m.captured.t === m.mover.t ? `trades ${NAME[m.mover.t]}s` : 'trades pieces');
  if (m.promotion) out.push(`promotes to a ${NAME[m.promotion]}`);
  if (!out.length && m.newThreats.length && !m.check) out.push(`attacks the ${P(b, m.newThreats[0].sq)}`);
  if (m.defended.length && opts.includeDefence !== false) {
    const d = m.defended[0];
    out.push(d.sq === m.from ? `gets the ${NAME[d.piece.t]} out of danger` : `takes care of the threat to the ${NAME[d.piece.t]} on ${sqName(d.sq)}`);
  }
  if (m.castle) out.push('gets the king to safety and connects the rooks');
  if (opts.opening && !out.length) {
    if ('nb'.includes(m.mover.t) && ((m.mover.c === 'w' && m.from < 8) || (m.mover.c === 'b' && m.from >= 56))) out.push(`develops the ${NAME[m.mover.t]}`);
    else if (m.mover.t === 'p' && ['d4', 'e4', 'd5', 'e5', 'c4', 'c5'].includes(sqName(m.to))) out.push('fights for the center');
  }
  if (m.check && !m.doubleCheck && !(m.discovered && b[m.discovered[0].target].t === 'k') && !m.fork) out.push('gives check');
  return out;
}

export const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

// ------------------------------------------------------------------ line references in comments
// A comment can embed engine lines as  \u0001<fen>\u0002<uci uci …>\u0003<visible text>\u0004
// so the UI can make them clickable; plainComment() turns them back into ordinary text.

export const lineRef = (fen, ucis, text) => (ucis && ucis.length ? `\u0001${fen}\u0002${ucis.join(' ')}\u0003${text}\u0004` : text);

const REF_RE = /\u0001([^\u0002]*)\u0002([^\u0003]*)\u0003([^\u0004]*)\u0004/g;

export const plainComment = (s) => String(s || '').replace(REF_RE, '$3');

/** split a comment into [{text}] and [{text, fen, ucis}] parts */
export function commentParts(s) {
  const out = [];
  let last = 0;
  for (const m of String(s || '').matchAll(REF_RE)) {
    if (m.index > last) out.push({ text: s.slice(last, m.index) });
    out.push({ text: m[3], fen: m[1], ucis: m[2].split(' ').filter(Boolean) });
    last = m.index + m[0].length;
  }
  if (last < String(s || '').length) out.push({ text: s.slice(last) });
  return out;
}

// ------------------------------------------------------------------ lines, threats, structure

/** only real tactics (not "attacks the pawn" or "gives check") */
export function tacticPhrase(m) {
  if (!m) return null;
  return motifPhrases(m, { includeDefence: false }).find((p) => /^(forks|skewers|pins|uncovers|gives a double check|promotes)/.test(p) && !/^pins the pawn/.test(p)) || null;
}

/** walk a line: each move with the position before it, the first real tactic in it, and whether it ends in mate */
export function walkLine(fen, ucis, max = 10) {
  const c = new Chess(fen);
  const steps = [];
  for (const u of ucis.slice(0, max)) {
    const before = c.fen();
    let mv;
    try { mv = c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] }); } catch { break; }
    steps.push({ uci: u, san: mv.san, before, color: mv.color, mate: c.isCheckmate() });
  }
  let key = null;
  for (let k = 0; k < Math.min(steps.length, 7); k++) {
    const st = steps[k];
    if (st.mate) { key = { k, mate: true, color: st.color }; break; }
    const ph = tacticPhrase(moveMotifs(st.before, st.uci));
    if (ph) { key = { k, phrase: ph, color: st.color }; break; }
  }
  return { steps, key };
}

/** "16.Nd5" / "16...Nd5" for one step of a walked line */
export const stepLabel = (st) => numberedLine(st.before, [st.san]);

/** the position with the other side to move, for showing what they threaten */
function flipTurn(fen) {
  const parts = fen.split(' ');
  parts[1] = opp(parts[1]);
  parts[3] = '-';
  return parts.join(' ');
}

function lineEnd(fen, ucis) {
  const c = new Chess(fen);
  for (const u of ucis) { try { c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] }); } catch { break; } }
  return c.fen();
}

const FILES = 'abcdefgh';

/** a few robust structural facts about `color`'s position (for explaining quiet engine preferences) */
export function structure(fen, color) {
  const { sq: b, castling } = parseFen(fen);
  const o = opp(color);
  const pf = { w: Array(8).fill(0), b: Array(8).fill(0) };
  const pawns = { w: [], b: [] };
  const bishops = { w: 0, b: 0 };
  let queens = 0, mob = 0;
  b.forEach((p, sq) => {
    if (!p) return;
    if (p.t === 'p') { pf[p.c][sq & 7]++; pawns[p.c].push(sq); }
    if (p.t === 'q') queens++;
    if (p.t === 'b') bishops[p.c]++;
    if (p.c === color && 'nbrq'.includes(p.t)) mob += attacksFrom(b, sq).filter((t) => !b[t] || b[t].c !== color).length;
  });
  const passed = (c) => pawns[c].filter((sq) => {
    const f = sq & 7, r = sq >> 3;
    return !pawns[opp(c)].some((t) => Math.abs((t & 7) - f) <= 1 && (c === 'w' ? (t >> 3) > r : (t >> 3) < r));
  }).map((sq) => sq & 7);
  const k = kingSq(b, color);
  const kf = k & 7, kr = k >> 3, home = color === 'w' ? 0 : 7, dir = color === 'w' ? 1 : -1;
  const castled = kr === home && (kf >= 6 || kf <= 2);
  const canCastle = color === 'w' ? /[KQ]/.test(castling) : /[kq]/.test(castling);
  let shield = 0;
  for (let df = -1; df <= 1; df++) for (let dr = 1; dr <= 2; dr++) {
    const f = kf + df, r = kr + dr * dir;
    if (f < 0 || f > 7 || r < 0 || r > 7) continue;
    const p = b[r * 8 + f];
    if (p && p.t === 'p' && p.c === color) shield++;
  }
  const minorsHome = (color === 'w' ? [1, 2, 5, 6] : [57, 58, 61, 62]).filter((sq) => b[sq] && b[sq].c === color && 'nb'.includes(b[sq].t)).length;
  return {
    doubled: pf[color].map((n, f) => (n >= 2 ? f : -1)).filter((f) => f >= 0),
    isolated: [...new Set(pawns[color].map((sq) => sq & 7))].filter((f) => !pf[color][f - 1] && !pf[color][f + 1]),
    oppPassed: [...new Set(passed(o))],
    stuck: !castled && !canCastle && kf >= 2 && kf <= 5,
    castled, shield, queens, bishops: bishops[color], oppBishops: bishops[o], minorsHome, mob,
  };
}

/** what is structurally worse in position A than in position B, for `me` (A = after the game move, B = after the best line) */
function structureFacts(A, B, me, op, phase) {
  const out = [];
  const v = (who, base, third) => (who.subj === 'you' ? base : third);
  if (A.stuck && !B.stuck && A.queens) out.push(`${me.poss} king gets stuck in the center`);
  if (phase === 'opening' && A.minorsHome > B.minorsHome) out.push(`${me.subj} ${v(me, 'fall', 'falls')} behind in development`);
  const passed = A.oppPassed.filter((f) => !B.oppPassed.includes(f));
  if (passed.length) out.push(`${op.subj} ${v(op, 'get', 'gets')} a passed pawn on the ${FILES[passed[0]]}-file`);
  const dbl = A.doubled.filter((f) => !B.doubled.includes(f));
  if (dbl.length) out.push(`${me.subj} ${v(me, 'end', 'ends')} up with doubled pawns on the ${FILES[dbl[0]]}-file`);
  const iso = A.isolated.filter((f) => !B.isolated.includes(f));
  if (iso.length) out.push(`${me.poss} ${FILES[iso[0]]}-pawn is left isolated`);
  if (A.bishops < 2 && B.bishops >= 2 && A.oppBishops >= 2) out.push(`${op.subj} ${v(op, 'get', 'gets')} the bishop pair`);
  if (A.castled && A.shield < B.shield && A.queens) out.push(`the pawns in front of ${me.poss} king are loosened`);
  if (A.mob + 6 <= B.mob * 0.75) out.push(`${me.poss} pieces end up much more passive`);
  return out;
}

// ------------------------------------------------------------------ deeper themes of a line
// For big swings with no quick tactic: what the engine's line is really about — a king hunt, a pawn that can't be
// stopped, a queen trade that lets the other side off the hook, a perpetual check, a piece that gets trapped.

/** the plies of a line with what each does: [{ uci, san, color, piece, check, promo, capture, before, after }] */
export function stepsOf(fen, pv, max = 12) {
  const c = new Chess(fen);
  const out = [];
  for (const u of (pv || []).slice(0, max)) {
    const before = c.fen();
    let mv;
    try { mv = c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] }); } catch { break; }
    out.push({ uci: u, san: mv.san, color: mv.color, piece: mv.piece, check: c.inCheck(), promo: mv.promotion || null, capture: mv.captured || null, before, after: c.fen() });
  }
  return out;
}

/** how many plies of a line to count material over: up to max, but not ending on a capture whose answer isn't in it */
export function settledPlies(fen, ucis, max) {
  let L = Math.min(max, ucis.length);
  if (L < ucis.length) return L; // (lineMaterial finishes an exchange in progress itself)
  const st = stepsOf(fen, ucis, L);
  L = st.length;
  while (L > 0 && st[L - 1].capture) L--;
  return L;
}

/** the squares strictly between two squares on a line (empty if they're not on one) */
function between(a, b) {
  const fa = a & 7, ra = a >> 3, fb = b & 7, rb = b >> 3;
  if (!(fa === fb || ra === rb || Math.abs(fb - fa) === Math.abs(rb - ra))) return [];
  const df = Math.sign(fb - fa), dr = Math.sign(rb - ra), out = [];
  for (let f = fa + df, r = ra + dr; f !== fb || r !== rb; f += df, r += dr) out.push(r * 8 + f);
  return out;
}
const ORD = ['1st', '2nd', '3rd', '4th', '5th', '6th', '7th', '8th'];
const lineName = (k, c) => ((k & 7) === (c & 7) ? `${FILES[k & 7]}-file` : (k >> 3) === (c >> 3) ? `${ORD[k >> 3]} rank` : `${sqName(k)}–${sqName(c)} diagonal`);
const canCastle = (fen, color) => { const c = fen.split(' ')[2] || '-'; return color === 'w' ? /[KQ]/.test(c) : /[kq]/.test(c); };

/**
 * A king hunt against `victim` in the first plies of a line: at least two checks, or a check that drives a king that
 * could still castle off its square. Returns { n (plies to show), lostCastle, opened (the line the vacated square
 * `vacated` opened to the king, if the first check comes through it) } or null.
 */
export function kingHunt(steps, victim, vacated = -1, max = 8) {
  const s = steps.slice(0, max);
  if (!s.length) return null;
  // only with a queen to hunt with; checks that trade pieces off (Qxd8+ Kxd8) aren't a hunt
  const hunter = opp(victim);
  if (!s[0].before.split(' ')[0].includes(hunter === 'w' ? 'Q' : 'q')) return null;
  const quiet = (st) => !st.capture || st.capture === 'p';
  const checks = [];
  s.forEach((st, k) => { if (st.color !== victim && st.check && quiet(st)) checks.push(k); });
  if (!checks.length) return null;
  const walk = s.findIndex((st, k) => k > 0 && st.color === victim && st.piece === 'k' && s[k - 1].check && quiet(st) && !st.san.startsWith('O-O'));
  const lostCastle = walk >= 0 && canCastle(s[0].before, victim);
  if (checks.length < 2 && !lostCastle) return null;
  const last = Math.max(checks.length >= 2 ? checks[1] : checks[0], walk);
  const n = Math.min(s.length, last + 2);
  if (checks.length < 2 && n > 6) return null; // a single check far into the line isn't the point
  let opened = null;
  if (vacated >= 0) {
    const st = s[checks[0]], b = parseFen(st.after).sq, k = kingSq(b, victim);
    for (const c of attackers(b, k, opp(victim))) if ('bqr'.includes(b[c].t) && between(c, k).includes(vacated)) opened = lineName(k, c);
  }
  return { n, lostCastle, opened, checks: checks.length };
}

/** index of the first promotion by `side` in a line, or -1 */
export const promoAt = (steps, side) => steps.findIndex((st) => st.color === side && st.promo);

const queenCount = (fen) => { const p = fen.split(' ')[0]; return (p.includes('Q') ? 1 : 0) + (p.includes('q') ? 1 : 0); };
/** the ply (index into steps) at which both queens are gone, within `within` plies, if both were on at `fen` */
export function queensOff(fen, steps, within) {
  if (queenCount(fen) < 2) return -1;
  for (let k = 0; k < Math.min(within, steps.length); k++) if (!queenCount(steps[k].after)) return k;
  return -1;
}

/** a line where `side` gives check on every move and it ends level: a perpetual check */
export function perpetual(steps, side, e) {
  const mine = steps.filter((st) => st.color === side);
  return steps.length >= 3 && mine.length >= 2 && mine.every((st) => st.check) && !!e && e.mate === undefined && Math.abs(e.cp || 0) <= 25;
}

/** is `color`'s piece on `sq` attacked and without a safe square to go to? */
export function trapped(fen, sq, color) {
  const b = parseFen(fen).sq, p = b[sq];
  if (!p || p.c !== color || !'nbrq'.includes(p.t) || see(b, sq, opp(color)) <= 0) return false;
  for (const t of attacksFrom(b, sq)) {
    if (b[t] && b[t].c === color) continue;
    const won = b[t] ? VAL[b[t].t] : 0;
    const a = applyUci(b, sqName(sq) + sqName(t));
    if (won - Math.max(0, see(a, t, opp(color))) >= 0) return false;
  }
  return true;
}

export const pct = (p) => (p < 0.01 ? 'under 1%' : `${Math.round(p * 100)}%`);
const MAX_SHOW = 7; // never show more of an engine line than this in an explanation
const STRONG = `${REF_ELO}-rated players`;
/** "only 3% of players around 1500" / "fewer than 1 in 100 players around 1500" */
export const share = (p, who) => (p < 0.01 ? `fewer than 1 in 100 ${who}` : `only ${pct(p)} of ${who}`);

/**
 * What the opponent threatens in `fen` (the side to move's opponent), from thr = { pv, eval } — an engine search of
 * the position with the move passed to them. baseEval: the position's own evaluation. Returns null if there's no line,
 * else { nf (the position with the opponent to move), uci, san, label ("...d5"), pv, n (plies until it pays off),
 * mate, words (material it wins), phrase (the tactic), what, significant, ref (clickable line) }.
 */
export function threatSummary(fen, thr, baseEval) {
  if (!thr || !thr.pv || !thr.pv.length) return null;
  const color = fen.split(' ')[1], them = opp(color);
  const nf = flipTurn(fen);
  const sans = sanLine(nf, thr.pv, 8);
  if (!sans.length) return null;
  const e = thr.eval;
  const mate = e && e.mate !== undefined && e.mate !== 0 && (e.mate > 0) === (them === 'w') ? Math.abs(e.mate) : 0;
  const mat = lineMaterial(nf, thr.pv, them);
  const phrase = tacticPhrase(moveMotifs(nf, thr.pv[0]));
  const words = mat.delta >= 1 ? materialWords(mat.gained, mat.lost, mat.delta) : null;
  const what = mate ? (mate === 1 ? 'mate' : `mate in ${mate}`) : words ? `winning ${words}` : phrase || `an advantage (${formatEval(e)})`;
  const drop = baseEval ? winFor(baseEval, color) - winFor(e, color) : 20;
  const significant = (mate > 0 && mate <= 3) || (drop >= 10 && (mat.delta >= 1 || !!phrase));
  const n = Math.max(1, Math.min(7, thr.pv.length, cashIn(nf, thr.pv, mate) || 1));
  const label = (them === 'b' ? '...' : '') + sans[0];
  return { nf, uci: thr.pv[0], san: sans[0], label, pv: thr.pv, eval: e, n, mate, words, phrase, what, significant, ref: lineRef(nf, thr.pv.slice(0, n), numberedLine(nf, sans.slice(0, n))) };
}

/** "players around 1450" (the side's own rating in this game, rounded), or a neutral phrase */
export function levelOf(game, color) {
  const r = +(color === 'w' ? game.whiteElo : game.blackElo) || 0;
  return r ? `players around ${Math.round(r / 50) * 50}` : 'players at this level';
}

// ------------------------------------------------------------------ main entry

/**
 * ctx: { game, i, move, P (position before), Q (after), cls, loss, bestUci, playedEval, bestWin, playedWin, winBefore,
 *        prevCls, legalCount, phase, opening, H (practical.js result, if any), hard ({ ecls, why } when the engine
 *        alone would call it worse because of an engine-only line) }
 * returns { text, tags, bestSan, bestLine, replyLine, threat, lines: [{ kind, label, fen, ucis, show, note }] }
 * (`show`: how many plies of the line matter — where it wins its material or mates)
 */
export function explainMove(ctx) {
  const { game, move, P: pos, Q, cls, bestUci, H, hard } = ctx;
  const color = move.color, them = opp(color);
  const me = person(game, color), op = person(game, them);
  const san = move.san;
  const motifs = moveMotifs(move.before, move.uci);
  const threat = !motifs.check ? mateThreat(move.after) : null;
  // taking back on the square where the opponent just captured is a recapture, not "winning" a piece
  const prev = ctx.i > 0 ? game.moves[ctx.i - 1] : null;
  const isRecapture = (u) => !!(u && prev && prev.captured && prev.to === u.slice(2, 4));
  const out = [];
  const mateFor = (e, c) => e && e.mate !== undefined && e.mate !== 0 && (e.mate > 0) === (c === 'w');
  const qEval = Q.eval;
  const isMateNow = qEval && qEval.mate === 0 && qEval.winner === color;
  const bad = ['inaccuracy', 'mistake', 'blunder', 'miss'].includes(cls);
  const lvl = levelOf(game, color);
  const J = H && H.judged ? H : null; // the human-aware judgement, when this move needed one

  /**
   * A line as the explanation uses it: SAN, its first move's motifs, and how much of it to show — only as far as a
   * person needs to see (to where it has won its material, or mated; 3 plies for a line that wins nothing).
   * side: who starts it. L(n): a clickable reference to its first n plies.
   */
  /** does a line's side take back on `sq` (before the piece there moves away)? */
  const retakes = (pv, sq) => {
    for (let k = 0; k < Math.min(pv.length, 6); k++) {
      if (k % 2 === 0 && pv[k].slice(2, 4) === sq) return true;
      if (k % 2 === 1 && pv[k].slice(0, 2) === sq) return false;
    }
    return false;
  };
  /**
   * The material a line nets for its side, counted from before any exchange it completes: a line that takes back on
   * the square where the other side just captured (the last game move, or the move itself for a reply) is a
   * recapture, not a win — Qxf3 after ...Bxf3 "recaptures", and a reply that takes back nets the whole trade.
   */
  const gainFrom = (fen, pv, side, max = 8) => {
    if (!pv.length || (fen !== move.after && fen !== move.before)) return lineMaterial(fen, pv, side, max);
    let seq = pv, start = fen;
    if (fen === move.after) {
      // a reply: counted with the move itself when the move captured (the net of move + reply)
      if (move.captured) { seq = [move.uci, ...pv]; start = move.before; }
      // … and with the opponent's capture before it, when we take that back somewhere in the line
      if (prev && prev.captured && retakes([move.uci, ...pv], prev.to)) { seq = [prev.uci, move.uci, ...pv]; start = prev.before; }
    } else if (prev && prev.captured && retakes(pv, prev.to)) { seq = [prev.uci, ...pv]; start = prev.before; }
    const extra = seq.length - pv.length;
    if (!extra) return lineMaterial(fen, pv, side, max);
    const m = lineMaterial(start, seq, side, max + extra);
    return { ...m, plies: Math.max(0, m.plies - extra) };
  };
  const lineOf = (fen, pv, e, side) => {
    pv = pv || [];
    const mate = mateFor(e, side) ? Math.abs(e.mate) : 0;
    const sans = sanLine(fen, pv, 12);
    const gain = gainFrom(fen, pv, side);
    const raw = lineMaterial(fen, pv, side); // (without the exchange it completes: what it wins back)
    const cash = pv.length && (mate || gain.delta >= 1 || (raw.delta >= 1 && !isRecapture(pv[0]))) ? cashIn(fen, pv, mate) : 0;
    const show = pv.length ? Math.max(1, Math.min(MAX_SHOW, pv.length, cash || 3)) : 0;
    const L = (n) => lineRef(fen, pv.slice(0, n), numberedLine(fen, sans.slice(0, n)));
    return {
      fen, pv, e, side, mate, sans, san: sans[0] || null, show, L, uci: pv[0] || null, gain, raw,
      paren: show > 1 ? ` (${L(show)}${cash > show ? ' …' : ''})` : '', // the line in brackets, unless it's just the move
      motifs: pv[0] ? moveMotifs(fen, pv[0]) : null,
      full: L(show) + (cash > show ? ' …' : ''), // the shown part as a clickable line
      ref: sans[0] ? lineRef(fen, pv.slice(0, show), sans[0]) : null, // the first move, clickable
      refN: sans[0] ? lineRef(fen, pv.slice(0, show), numberedLine(fen, [sans[0]])) : null, // "21.Rxg1", clickable
    };
  };
  // the engine's own lines …
  const EB = lineOf(move.before, pos.lines[0] ? pos.lines[0].pv : [], pos.lines[0] ? pos.lines[0].eval : pos.eval, color);
  const ER = lineOf(move.after, Q.lines[0] ? Q.lines[0].pv : [], qEval, them);
  // … and the ones the explanation talks about: the engine's, unless they're engine-only — then the best a strong
  // human would play (the engine's line is still mentioned, and shown among the lines)
  const altBest = J && J.best && J.best.eo && J.alt && J.alt.e && J.alt.w > ctx.playedWin + 1 ? J.alt : null;
  const altReply = J && J.refute && J.refute.eo && J.humanReply ? J.humanReply : null;
  const BB = altBest ? lineOf(move.before, altBest.pv, altBest.e, color) : EB;
  const RR = altReply ? lineOf(move.after, altReply.pv, altReply.e, them) : ER;
  const bestSan = EB.san;

  /** "Black wins the exchange" / "mate follows" for a line, from its starting side's point of view, or '' */
  const outcome = (l) => {
    if (walkLine(l.fen, l.pv, l.show).steps.some((st) => st.mate)) return 'mate follows';
    const mat = l.gain;
    const who = person(game, l.side);
    if (mat.delta >= 1) return `${who.subj} ${who.subj === 'you' ? 'win' : 'wins'} ${materialWords(mat.gained, mat.lost, mat.delta)}`;
    return '';
  };

  /**
   * How much more material the better line has than the move played followed by line R, over the same number of
   * plies from the same start (before the opponent's last capture, if any; exchanges finished) — so material both
   * lines lose isn't blamed on the move. plies: by default as far as R's point (where it has won its material).
   */
  const matDiff = (R, plies = R.show + 1) => {
    if (!BB.uci || BB.uci === move.uci) return 99;
    const pre = prev && prev.captured ? [prev.uci] : [];
    const start = pre.length ? prev.before : move.before;
    const ps = [...pre, move.uci, ...R.pv], bs = [...pre, ...BB.pv];
    const played = lineMaterial(start, ps, color, settledPlies(start, ps, plies + pre.length));
    const best = lineMaterial(start, bs, color, settledPlies(start, bs, plies + pre.length));
    return best.delta - played.delta;
  };
  /** the piece the move leaves hanging — unless the punishing line gives the material straight back */
  const hungBy = (R) => {
    const h = motifs.hangs.find((x) => R.uci && R.uci.slice(2, 4) === sqName(x.sq)) || (motifs.hangs[0] && motifs.hangs[0].loss >= 2 ? motifs.hangs[0] : null);
    return h && !(R.pv.length && (R.gain.delta < Math.min(2, h.loss) || matDiff(R) < 0.75 * Math.min(R.gain.delta, h.loss))) ? h : null;
  };
  /** a capture right after the opponent captured elsewhere: taking something back (opts.inReturn for motifPhrases) */
  const inReturn = (u) => (u && prev && prev.captured && prev.to !== u.slice(2, 4) ? prev.captured : null);

  // ---- what the opponent was threatening before this move (an engine search with the move "passed")
  const threatInfo = (() => {
    const thr = H && H.thr;
    if (!thr || !thr.pv || !thr.pv.length || !(bad || hard)) return null;
    const nf = flipTurn(move.before);
    const sans = sanLine(nf, thr.pv, 8);
    if (!sans.length) return null;
    const mate = mateFor(thr.eval, them);
    const mat = lineMaterial(nf, thr.pv, them);
    const ph = tacticPhrase(moveMotifs(nf, thr.pv[0]));
    const drop = ctx.bestWin - winFor(thr.eval, color);
    if (!(mate && Math.abs(thr.eval.mate) <= 3) && !(drop >= 10 && (mat.delta >= 1 || ph))) return null;
    const words = mat.delta >= 1 ? materialWords(mat.gained, mat.lost, mat.delta) : null;
    const what = mate ? (Math.abs(thr.eval.mate) === 1 ? 'mate' : `mate in ${Math.abs(thr.eval.mate)}`) : words ? `winning ${words}` : ph;
    // did the move played leave it on? (the punishing reply is that same move, or captures on the same square)
    const t0 = thr.pv[0];
    const hits = (r0) => !!r0 && (r0 === t0 || (r0.slice(2, 4) === t0.slice(2, 4) && !!parseFen(move.after).sq[sqIdxOf(r0.slice(2, 4))]));
    const ignored = hits(RR.uci) || hits(ER.uci);
    const label = (them === 'b' ? '...' : '') + sans[0];
    const n = Math.max(1, Math.min(MAX_SHOW, thr.pv.length, cashIn(nf, thr.pv, mate ? Math.abs(thr.eval.mate) : 0) || 1));
    const ref = lineRef(nf, thr.pv.slice(0, n), label);
    return { nf, pv: thr.pv, n, sans, what, words, delta: mat.delta, mate, ignored, label, ref, desc: mate || words ? `${ref} (${what})` : `${ref}, which ${ph}` };
  })();

  /** what the better move (line l) achieves */
  const whyBest = (l = BB) => {
    if (!l.san || l.uci === move.uci) return '';
    if (ctx.noSpoiler) {
      // puzzles: say what kind of improvement exists without naming the move
      if (EB.mate) return 'There is a forced mate in this position — keep looking.';
      const m2 = EB.gain;
      if (EB.motifs && EB.motifs.fork) return 'There is a stronger move here: look for a fork.';
      if (EB.motifs && EB.motifs.pinsCreated) return 'There is a stronger move here: look for a pin.';
      if (EB.motifs && EB.motifs.skewer) return 'There is a stronger move here: look for a skewer.';
      if (m2.delta >= 1) return `There is a stronger move here that wins ${materialWords(m2.gained, m2.lost, m2.delta)}.`;
      return 'There is a stronger move here.';
    }
    if (l.mate) return `${l.ref} forces mate in ${l.mate} (${l.full}).`;
    const mat = l.gain;
    const walked = walkLine(l.fen, l.pv, l.show);
    const key = walked.key && walked.key.k >= 2 && walked.key.color === color && !walked.key.mate ? walked.key : null;
    const point = key ? ` The point is ${stepLabel(walked.steps[key.k])}, which ${key.phrase}.` : '';
    const recap = isRecapture(l.uci);
    const ph = motifPhrases(l.motifs, { opening: ctx.phase === 'opening', recapture: recap, inReturn: inReturn(l.uci) });
    // a quiet move whose material only comes at the end of a long line isn't a move that "wins" it for a human
    const quietWin = mat.delta >= 1 && l.show >= 5 && !key && !(l.motifs && (l.motifs.captured || l.motifs.check || tacticPhrase(l.motifs)));
    if (mat.delta >= 1 && !quietWin) {
      const lead = ph.find((p) => !/^(wins|captures|takes|recaptures|trades)/.test(p));
      const words = materialWords(mat.gained, mat.lost, mat.delta);
      return `${l.ref} ${lead ? `${lead}, winning ${words}` : `wins ${words}`}${l.show > 1 ? `: ${l.full}` : ''}.${point}`;
    }
    const deep = deepBest(l);
    if (deep) return deep;
    if (regains(l)) {
      const lead = ph.find((p) => !/^(wins|captures|takes|recaptures)/.test(p));
      const words = materialWords(l.raw.gained, l.raw.lost, l.raw.delta);
      return `${l.ref} ${lead ? `${lead}, winning back ${words}` : `wins back ${words}`}${l.show > 1 ? `: ${l.full}` : ''}.${point}`;
    }
    if (threatInfo && threatInfo.ignored && l === BB) return `${l.ref} was the way to meet it${l.paren}.`;
    const tail = quietWin && cls !== 'good' ? ` — in the engine's line ${me.subj} eventually ${me.subj === 'you' ? 'win' : 'wins'} ${materialWords(mat.gained, mat.lost, mat.delta)}` : '';
    if (ph.length) return `${l.ref} was stronger — it ${list(ph.slice(0, recap ? 1 : 2))} (${l.full})${tail}.${point}`;
    return `${l.ref} was stronger, ${keepsWords(winFor(l.e, color), l.e)} (${l.full})${tail}.`;
  };

  /** a line that wins back material the other side just took (not as its first move — that's a plain recapture) */
  const regains = (l) => l.uci && l.gain.delta < 1 && l.raw.delta >= 1 && !isRecapture(l.uci);
  const wins = (who) => (who.subj === 'you' ? 'win' : 'wins');

  /**
   * Why the punishing line R is strong when it wins nothing quickly: a perpetual check, a pawn that can't be stopped,
   * a king hunt, a queen trade that lets the other side off the hook, or material that falls a few moves later
   * (a trapped piece, say). null if none of these.
   */
  const deepReason = (R) => {
    if (!R.pv.length) return null;
    const st = stepsOf(R.fen, R.pv, 12);
    const evals = `(${formatEval(BB.e)} → ${formatEval(R.e)})`;
    if (ctx.bestWin >= 60 && perpetual(st, them, R.e)) return `This lets ${op.obj} escape with a perpetual check: ${R.L(Math.min(st.length, 6))}.`;
    const pt = promoAt(st, them);
    if (pt >= 0) {
      const ours = promoAt(st, color);
      if (ours < 0) return `This lets ${op.poss} ${st[pt].uci[0]}-pawn run through to queen: ${R.L(pt + 1)}.`;
      if (ours < pt + 3) return `This turns it into a race in which both sides queen: ${R.L(Math.max(pt, ours) + 1)} ${evals}.`;
    }
    // the king: driven out by checks (worse than in the better line, where it may have to move anyway)
    const bst = BB.uci ? stepsOf(BB.fen, BB.pv, 6) : [];
    const hunt = kingHunt(st, color, sqIdxOf(move.uci.slice(0, 2)));
    if (hunt && hunt.lostCastle && bst.some((x) => x.color === color && x.piece === 'k' && !x.san.startsWith('O-O'))) hunt.lostCastle = false;
    const huntText = hunt && (hunt.lostCastle || hunt.checks >= 2) ? (() => {
      const how = `${R.L(hunt.n)}${hunt.lostCastle ? `, and ${me.poss} king can no longer castle` : ''}`;
      return hunt.opened ? `${san} opens the ${hunt.opened} to ${me.poss} king: ${how}.` : `This exposes ${me.poss} king: ${how}.`;
    })() : null;
    if (huntText && (hunt.opened || hunt.checks >= 2)) return huntText;
    // the move gives up castling while the king is still in the center (and the better move doesn't)
    const home = color === 'w' ? 'e1' : 'e8';
    const kingHome = parseFen(move.before).sq[sqIdxOf(home)];
    const rights = (f) => (f.split(' ')[2] || '').split('').filter((c) => (color === 'w' ? /[KQ]/ : /[kq]/).test(c)).length;
    if (!move.san.startsWith('O-O') && kingHome && kingHome.t === 'k' && rights(move.after) < rights(move.before) && queenCount(move.after) === 2
      && (!bst.length || bst[0].san.startsWith('O-O') || rights(bst[bst.length - 1].after) >= rights(move.before))) {
      return `${san} gives up the right to castle${rights(move.after) ? ' on that side' : ''}, and ${me.poss} king stays stuck in the center: ${R.L(Math.min(R.pv.length, 3))} ${evals}.`;
    }
    // the queens come off while we stood better, and the better move kept them on
    const qk = queensOff(move.before, [{ after: move.after }, ...st], 3);
    if (qk >= 0 && ctx.bestWin >= 60 && BB.uci && queensOff(BB.fen, stepsOf(BB.fen, BB.pv, 4), 4) < 0) {
      return `${qk === 1 ? 'Trading queens' : `Allowing the queen trade ${R.L(qk)}`} lets ${op.obj} off the hook: with the queens on, ${me.subj} ${me.subj === 'you' ? 'had' : 'had'} ${evalWords(ctx.bestWin)} ${evals}.`;
    }
    // material that only falls a few moves later — often a piece with nowhere to go
    const rpv = R.pv.slice(0, settledPlies(R.fen, R.pv, 12));
    const full = gainFrom(R.fen, rpv, them, 12);
    if (full.delta >= 1) {
      const words = materialWords(full.gained, full.lost, full.delta);
      // from which ply on the gain stays (material can change hands back and forth before that)
      let n = Math.max(1, full.plies);
      for (let L = rpv.length; L >= 1; L--) {
        const m = gainFrom(R.fen, rpv, them, L);
        if (m.delta < full.delta) break;
        n = Math.max(1, m.plies);
      }
      if (matDiff(R, n + 1) < 0.75 * full.delta) return huntText; // (the better line loses it too)
      // the last of our pieces they capture, and whether it was trapped before that
      let j = -1;
      for (let k = 0; k < Math.min(n, st.length); k++) if (st[k].color === them && st[k].capture && st[k].capture !== 'p') j = k;
      if (j >= 0) {
        const sq = st[j].uci.slice(2, 4), idx = sqIdxOf(sq);
        const moved = (a, b) => st.slice(a, b).some((x) => x.color === color && x.uci.slice(0, 2) === sq);
        const pieceName = NAME[st[j].capture];
        if (!moved(0, j) && trapped(R.fen, idx, color)) return `This leaves ${me.poss} ${pieceName} on ${sq} trapped: ${op.subj} ${wins(op)} ${words} (${R.L(n)}).`;
        for (let k = 0; k < j; k++) {
          if (st[k].color === them && !moved(k + 1, j) && trapped(st[k].after, idx, color)) {
            return `After ${R.L(k + 1)}, ${me.poss} ${pieceName} on ${sq} is trapped: ${op.subj} ${wins(op)} ${words} (${R.L(n)}).`;
          }
        }
      }
      if (n > 8 && n <= 10) return `It takes a few moves, but ${op.subj} ${wins(op)} ${words}: ${R.L(n)}.`;
    }
    // a tactic a few moves into the line (further than the quick look goes)
    const wk = walkLine(R.fen, R.pv, 9).key;
    if (wk && !wk.mate && wk.color === them && wk.k >= 3 && !(/^forks/.test(wk.phrase) && !/king|queen|rook|bishop|knight/.test(wk.phrase))) {
      const w = walkLine(R.fen, R.pv, 9).steps;
      return `The point comes a few moves later: after ${R.L(wk.k)}, ${stepLabel(w[wk.k])} ${wk.phrase}.`;
    }
    return huntText;
  };

  /** the deeper point of a better line (l, for the mover): a perpetual, a pawn that queens, a king hunt */
  const deepBest = (l) => {
    if (!l.uci) return null;
    const st = stepsOf(l.fen, l.pv, 12);
    if (ctx.playedWin < 40 && perpetual(st, color, l.e)) return `${l.ref} forces a draw by perpetual check (${l.L(Math.min(st.length, 6))}).`;
    const pt = promoAt(st, color);
    if (pt >= 0 && promoAt(st, them) < 0) return `${l.ref} wins the race: ${me.poss} ${st[pt].uci[0]}-pawn queens (${l.L(pt + 1)}).`;
    const hunt = kingHunt(st, them);
    // (a single check only counts when it's the move itself: Bg6+ Kd7 — the king has to give up castling)
    if (hunt && (hunt.opened || hunt.checks >= 2 || st[0].check)) {
      const back = regains(l) ? ` and wins back ${materialWords(l.raw.gained, l.raw.lost, l.raw.delta)}` : '';
      return `${l.ref} drives ${op.poss} king into the open${back} (${l.L(Math.max(hunt.n, back ? l.show : 0))})${hunt.lostCastle ? ` — ${op.subj} can no longer castle` : ''}.`;
    }
    return null;
  };

  /** what's wrong with the move: how it gets punished (line R), most concrete reason first */
  const problem = (generic = false, R = RR, noFacts = false) => {
    if (R.mate) return `This allows a forced mate in ${R.mate}: ${R.full}.`;
    const walked = walkLine(R.fen, R.pv, R.show);
    // what the punishment wins — only a reason if the better move wouldn't have lost the same
    const res = outcome(R) && (R.mate || matDiff(R) >= 0.75 * R.gain.delta) ? outcome(R) : '';
    if (threatInfo && threatInfo.ignored) {
      // the move made it worse (e.g. it took away a defender): say so, with what the line now wins
      if (!threatInfo.mate && R.gain.delta >= threatInfo.delta + 2 && res && R.show > 1) {
        return `${op.Subj} ${op.subj === 'you' ? 'were' : 'was'} already threatening ${threatInfo.desc}, and ${san} makes it worse: after ${R.full}, ${res}.`;
      }
      // the follow-up only if it adds something (e.g. the threat was a fork; the line shows what it wins)
      const rest = res && R.show > 1 && !(threatInfo.words && res.endsWith(threatInfo.words)) ? ` After ${R.full}, ${res}.` : '';
      return `${op.Subj} ${op.subj === 'you' ? 'were' : 'was'} threatening ${threatInfo.desc}, and ${san} doesn't deal with it.${rest}`;
    }
    const hung = hungBy(R);
    if (hung) {
      const takes = R.uci && R.uci.slice(2, 4) === sqName(hung.sq);
      return `This leaves ${me.poss} ${NAME[hung.piece.t]} on ${sqName(hung.sq)} hanging${takes ? ` — ${R.ref} wins it` : ''}.`;
    }
    const ign = motifs.ignored.find((h) => R.uci && R.uci.slice(2, 4) === sqName(h.sq));
    if (ign) return `This ignores the threat to ${me.poss} ${NAME[ign.piece.t]} on ${sqName(ign.sq)}, and ${R.ref} wins it.`;
    if (R.motifs) {
      // (a reply that only takes back what the move took isn't "winning" anything)
      const even = R.gain.delta < 1 || (move.captured && R.uci && R.uci.slice(2, 4) === move.to);
      const ph = motifPhrases(R.motifs, { includeDefence: false }).filter((p) => !/gives check|attacks the|develops|center|king to safety|trades|recaptures|out of danger|takes care of/.test(p) && !(even && /^(wins|takes|captures)/.test(p)));
      // (no "— White wins a pawn" after "which wins the pawn on e5")
      const won = (ph.map((p) => /^wins the (\w+)/.exec(p)).find(Boolean) || [])[1];
      const say = res && !(won && new RegExp(`(a|the) ${won}$`).test(res)) ? res : '';
      if (ph.length) return `This allows ${R.ref}, which ${list(ph.slice(0, 2))}${R.paren}${say ? ` — ${say}` : ''}.`;
    }
    // a tactic a few moves into the line
    const key = walked.key && walked.key.k >= 1 && walked.key.color === them ? walked.key : null;
    if (key && !key.mate) return `After ${R.L(key.k)}, ${stepLabel(walked.steps[key.k])} ${key.phrase}${res ? ` — ${res}` : ''}${R.show > key.k + 1 ? ` (${R.full})` : ''}.`;
    if (res) return `After ${R.full}, ${res}.`;
    const deep = deepReason(R);
    if (deep) return deep;
    if (R.uci && mateThreat(afterFen(R.fen, R.uci))) return `This lets ${op.obj} create a mating threat with ${R.ref}.`;
    if (noFacts) return null;
    // quiet: compare where the two lines lead — structural facts explain a small concession, not a big swing
    const from = winFor(BB.e, color), to = winFor(R.e, color);
    const A = structure(lineEnd(R.fen, R.pv.slice(0, 5)), color);
    const Bs = structure(lineEnd(BB.fen, BB.pv.slice(0, 6)), color);
    // (a big swing isn't explained by a doubled pawn — but a passed pawn or a king stuck in the center can be the point)
    const facts = structureFacts(A, Bs, me, op, ctx.phase).filter((f) => from - to < 15 || /passed pawn|king gets stuck/.test(f));
    if (facts.length) return `After ${R.L(3)}, ${list(facts.slice(0, 2))}, which the better line avoids.`;
    if (generic) return null;
    const are = op.subj === 'you' ? 'are' : 'is';
    if (from >= 70 && to < 60) return `This lets ${me.poss} advantage slip (${formatEval(BB.e)} → ${formatEval(R.e)}): after ${R.L(3)} ${op.subj} ${are} back in the game.`;
    if (from > 35 && to <= 30) return `This hands ${op.obj} the initiative (${formatEval(BB.e)} → ${formatEval(R.e)}); the engine continues ${R.L(3)}.`;
    if (from - to >= 15) return `Nothing is lost right away, but after ${R.L(3)} ${op.subj} ${are} much better off than after the best move (${formatEval(BB.e)} → ${formatEval(R.e)}).`;
    return `There's no tactic here, just a positional concession: after ${R.L(3)} ${op.subj} ${are} better off than after the best move (${formatEval(BB.e)} → ${formatEval(R.e)}).`;
  };

  /** why a bad move was bad, as theme tags (used for the weakness profile and themed practice) */
  const themeTags = () => {
    if (!bad) return [];
    const tags = [];
    const replyTo = RR.uci ? RR.uci.slice(2, 4) : null;
    if (RR.mate) tags.push('allowed-mate');
    else if (hungBy(RR)) tags.push('hung-piece');
    else if (motifs.ignored.some((h) => sqName(h.sq) === replyTo) || (threatInfo && threatInfo.ignored)) tags.push('ignored-threat');
    else if (RR.motifs) {
      if (RR.motifs.fork) tags.push('allowed-fork');
      else if (RR.motifs.pinsCreated) tags.push('allowed-pin');
      else if (RR.motifs.skewer) tags.push('allowed-skewer');
      else if (RR.motifs.discovered) tags.push('allowed-discovered');
    }
    if (BB.uci && BB.uci !== move.uci && winFor(BB.e, color) - ctx.playedWin >= 10) {
      if (BB.mate) tags.push('missed-mate');
      else if (BB.motifs && BB.motifs.fork) tags.push('missed-fork');
      else if (BB.motifs && (BB.motifs.pinsCreated || BB.motifs.skewer)) tags.push('missed-pin');
      else if (BB.motifs && BB.motifs.discovered) tags.push('missed-discovered');
      else if (BB.gain.delta >= 2) tags.push('missed-material');
    }
    if (!tags.length) tags.push('positional');
    return tags;
  };

  const goodStuff = () => {
    const ph = motifPhrases(motifs, { opening: ctx.phase === 'opening', recapture: isRecapture(move.uci), inReturn: inReturn(move.uci) });
    const sentences = [];
    if (isMateNow) return ['Checkmate!'];
    if (mateFor(ctx.playedEval, color)) sentences.push(`It leads to a forced mate in ${Math.abs(ctx.playedEval.mate)}.`);
    if (ph.length) sentences.push(`It ${list(ph.slice(0, 3))}.`);
    if (threat) sentences.push(`It also threatens ${threat}.`);
    return sentences;
  };

  /**
   * How hard the better move was for players at this rating (information only — it never changes the verdict):
   * within reach / a stretch / hard, with how often strong players find it for comparison.
   */
  const difficulty = () => {
    if (!J || ctx.noSpoiler || !BB.san) return '';
    const t = altBest ? { pYou: altBest.pYou, pRef: altBest.pRef } : J.best && !J.best.eo ? J.best : null;
    if (!t || t.pYou == null) return '';
    const py = t.pYou, pr = t.pRef;
    const tempt = H.pPlayed >= 0.3 ? ` — though ${pct(H.pPlayed)} of them play ${san}` : '';
    if (py >= 0.15) return `Within reach at this level: ${pct(py)} of ${lvl} find ${BB.san}${tempt}.`;
    const strong = pr != null && pr >= 0.01 ? `${pct(pr)} of ${STRONG}` : '';
    if (py >= 0.03) return `A stretch at this level: ${pct(py)} of ${lvl} find ${BB.san}${strong ? `, ${strong}` : ''}.`;
    if (pr != null && pr >= 0.15) return `Hard at this level (${share(py, lvl)} find ${BB.san}), but ${strong} do — a pattern worth learning.`;
    return `Hard to see (${share(py, lvl)} find ${BB.san}${strong ? `, ${strong}` : ''}).`;
  };

  /** for good moves: say so when it's one players at this level rarely find (encouragement, information only) */
  const findNote = () => {
    if (!H || ctx.noSpoiler || H.pPlayed == null || isMateNow) return '';
    return ['best', 'great', 'brilliant'].includes(cls) && H.pPlayed < 0.1 ? `A hard one to find: ${share(H.pPlayed, lvl)} play ${san} here.` : '';
  };

  /** the move that makes an engine-only line engine-only: its first move, or a later one it depends on */
  const hardMove = (l, info) => {
    if (info.follow) {
      const st = walkLine(l.fen, l.pv, 2 * info.follow.k + 1).steps[2 * info.follow.k];
      if (st) return { label: stepLabel(st), k: 2 * info.follow.k, follow: true };
    }
    return { label: numberedLine(l.fen, [l.san]), k: 0, follow: false };
  };
  /** one sentence naming the engine's line and why it doesn't count */
  // the standard a line is held to: strong players (objective) or the rating of whoever has to find it (relative)
  const rel = !!(H && H.mode === 'relative');
  const ourLvl = rel ? lvl : STRONG, theirLvl = rel ? levelOf(game, them) : STRONG;
  const engineOnlyNote = (l, info, what) => {
    const hm = hardMove(l, info);
    const line = `${what} ${l.L(Math.max(l.show, hm.k + 1))}`;
    if (rel) {
      const p = hm.follow ? info.follow.p : info.p0, who = levelOf(game, l.side);
      return `${line} — but ${hm.follow ? `it needs ${hm.label}, which ${share(p, who)} find` : `${share(p, who)} would find ${hm.label}`}, so it counts for less.`;
    }
    return `${line} — but ${hm.follow ? `it needs ${hm.label}, a move` : `${hm.label} is a move`} even ${STRONG} play less than 1 time in 100, so it doesn't count.`;
  };
  const forHuman = rel ? 'at this level' : 'for a human';

  const diffText = difficulty();
  let diffShown = false; // (then the line notes don't repeat it; shown in the Explorer tab, not the text)
  const useDiff = () => { diffShown = !!diffText; };
  const label = { inaccuracy: 'an inaccuracy', mistake: 'a mistake', blunder: 'a blunder', miss: 'a miss' }[cls];
  const fineAs = { excellent: 'an excellent move', good: 'a good move', best: 'the best move' }[cls];

  if (hard && hard.why === 'refutation' && J && J.refute && J.refute.eo) {
    // ---- the engine refutes the move, but only with a line even strong players practically never find
    out.push(bad ? `${san} is ${label}.` : `${san} is ${fineAs || 'fine'} ${forHuman} — the engine's refutation is ${rel ? 'hard to find' : 'engine-only'}.`);
    const res = outcome(ER);
    out.push(engineOnlyNote(ER, J.refute, `The engine punishes it with`).replace(' — but', `${res ? ` (${res})` : ER.mate ? ` (mate in ${ER.mate})` : ''} — but`));
    if (altReply) out.push(`Against the strongest reply ${rel ? `${theirLvl} find` : 'a strong player would find'}, ${RR.refN}, ${me.subj} ${me.subj === 'you' ? 'have' : 'has'} ${evalWords(winFor(RR.e, color))} (${RR.full}).`);
    if (bad) out.push(whyBest());
    else if (EB.san && EB.uci !== move.uci) out.push(`${EB.ref} avoids it altogether (${EB.full}).`);
    if (J.refute.found) out.push(`${op.Subj} did find it in the game, though.`);
  } else if (hard && altBest === null && J && J.best && J.best.eo) {
    // ---- the engine's better move is engine-only and nothing a strong player would consider beats the move played
    out.push(`${san} is ${fineAs || label || 'fine'}${bad ? '' : ` ${forHuman}`}.`);
    if (bad) out.push(problem());
    out.push(engineOnlyNote(EB, J.best, `The engine prefers`));
  } else if (hard && altBest) {
    // ---- the engine's better move is engine-only; judged against the best move a strong player would consider
    out.push(bad ? `${san} is ${label}.` : `${san} is ${fineAs || 'fine'} ${forHuman}.`);
    if (bad) { out.push(problem()); out.push(`Of the moves ${rel ? `${ourLvl} consider` : 'a strong player would consider'}, ${whyBest(BB)}`); }
    out.push(engineOnlyNote(EB, J.best, `The engine's own choice goes further:`));
  } else {
    switch (cls) {
      case 'book':
        out.push(`${san} is a book move${ctx.opening ? ` (${ctx.opening.name})` : ''}.`);
        break;
      case 'forced':
        out.push(`${san} was the only legal move.`);
        break;
      case 'brilliant': {
        const sc = motifs.sacrifice;
        out.push(`${san}!! is a brilliant sacrifice — it offers the ${NAME[sc.piece.t]} on ${sqName(sc.sq)}.`);
        if (ER.uci && ER.uci.slice(2, 4) === sqName(sc.sq)) {
          out.push(`If ${op.subj} ${op.subj === 'you' ? 'take' : 'takes'} it, ${ER.L(Math.max(3, ER.show))} keeps ${me.obj === 'you' ? 'you' : me.obj} in ${evalWords(ctx.playedWin)}.`);
        } else {
          out.push(`Taking it would be a mistake; after the best defence ${me.subj} ${me.subj === 'you' ? 'have' : 'has'} ${evalWords(ctx.playedWin)}.`);
        }
        out.push(...goodStuff().filter((x) => x !== 'Checkmate!'));
        out.push(findNote());
        break;
      }
      case 'great': {
        const second = pos.lines[1];
        const secondSan = second ? uciToSan(move.before, second.pv[0]) : null;
        const w = ctx.bestWin;
        const keeps = w >= 56 ? `keeps ${evalWords(w)}` : w > 44 ? 'holds the balance' : 'keeps the game alive';
        out.push(`${san}! is a great find — the only move that ${keeps}.`);
        out.push(...goodStuff());
        out.push(findNote());
        if (secondSan) out.push(`The next best move, ${lineRef(move.before, second.pv.slice(0, 3), secondSan)}, would give ${formatEval(second.eval)} instead of ${formatEval(EB.e)}.`);
        break;
      }
      case 'best': {
        out.push(isMateNow ? `${san} — checkmate!` : `${san} is the best move.`);
        if (!isMateNow) out.push(...goodStuff(), findNote());
        break;
      }
      case 'excellent':
        out.push(`${san} is an excellent move${bestSan && !ctx.noSpoiler ? `, practically as good as ${EB.ref}` : ''}.`);
        out.push(...goodStuff());
        break;
      case 'good':
        out.push(`${san} is a decent move, but there was something better.`);
        out.push(...goodStuff().slice(0, 1));
        out.push(whyBest());
        if (hard) useDiff();
        break;
      case 'miss': {
        const err = prev && (ctx.prevCls === 'mistake' || ctx.prevCls === 'blunder') ? `${op.poss} ${ctx.prevCls}, ${lineRef(prev.before, [prev.uci], numberedLine(prev.before, [prev.san]))}` : '';
        out.push(err ? `${san} misses the chance to punish ${err}.` : `${san} misses a chance.`);
        out.push(whyBest());
        out.push(`Instead the evaluation goes from ${formatEval(BB.e)} to ${formatEval(qEval)}.`);
        const own = winFor(BB.e, color) - ctx.playedWin >= 10 ? problem(true, RR, true) : null;
        if (own && /^(This leaves|This ignores|This allows a forced mate)| wins? /.test(own)) out.push(own);
        useDiff();
        break;
      }
      case 'inaccuracy':
      case 'mistake':
      case 'blunder': {
        out.push(`${san} is ${label}.`);
        // when the move itself allows nothing concrete but the better move wins something, say that's the issue
        const concrete = problem(true);
        const bestConcrete = BB.mate || (BB.uci && BB.gain.delta >= 1) || regains(BB) || tacticPhrase(BB.motifs) || (walkLine(BB.fen, BB.pv, BB.show).key || {}).color === color || !!deepBest(BB);
        if (!concrete && bestConcrete && !ctx.noSpoiler) out.push(`The issue is what it misses: ${whyBest()}`);
        else { out.push(concrete || problem()); out.push(whyBest()); }
        // a big loss that only counts as an inaccuracy or mistake: the game was already decided
        if (cls !== 'blunder' && (RR.mate || RR.gain.delta >= 3)) {
          if (ctx.bestWin < 15) out.push(`(${me.Subj} ${me.subj === 'you' ? 'were' : 'was'} already lost, so it costs less than it looks.)`);
          else if (ctx.playedWin > 85) out.push(`(${me.Subj} ${me.subj === 'you' ? 'are' : 'is'} still winning after it, so it costs less than it looks.)`);
        }
        useDiff();
        break;
      }
    }
    // the explanation used a strong human's line instead of the engine's: say so, briefly
    if (!ctx.noSpoiler && (bad || cls === 'good')) {
      if (altBest && EB.uci !== move.uci) out.push(`(The engine's own first choice, ${EB.refN}, ${rel ? `is something ${ourLvl} rarely find` : `needs a move even ${STRONG} practically never play`}.)`);
      if (altReply) out.push(`(The engine's own refutation, ${ER.refN}, ${rel ? `is something ${theirLvl} rarely find` : `needs a move even ${STRONG} practically never play`}.)`);
    }
  }

  // ---- the lines behind the explanation, for the coach panel (each opens on the mini board at its key point)
  const lines = [];
  const add = (kind, lbl, l, note = '') => { if (l.pv.length && lines.length < 3 && !lines.some((x) => x.fen === l.fen && x.ucis[0] === l.uci)) lines.push({ kind, label: lbl, fen: l.fen, ucis: l.pv.slice(0, 10), show: l.show, note }); };
  const noteFor = (l) => {
    if (l.mate) return `mate in ${l.mate}`;
    return outcome(l) || `${evalWords(winFor(l.e, color)).replace(/^an? /, '')} (${formatEval(l.e)})`;
  };
  if (!ctx.noSpoiler && !['book', 'forced'].includes(cls)) {
    const theirs = J && J.refute && J.refute.pYou != null && !altReply ? ` · ${pct(J.refute.pYou)} of ${levelOf(game, them)} would find it` : '';
    const findYou = (t) => (t && t.pYou != null && bad && !diffShown ? ` · ${pct(t.pYou)} of ${lvl} find it` : '');
    if (bad || altReply) {
      const asThreat = threatInfo && threatInfo.ignored && threatInfo.pv[0] === RR.uci;
      add('reply', altReply ? (rel ? 'Likely punishment' : 'Best human reply') : asThreat ? `${them === 'w' ? 'White' : 'Black'}'s threat` : 'Punishment', RR, noteFor(RR) + theirs);
    }
    if (BB.uci && BB.uci !== move.uci && !(BB === EB && J && J.best && J.best.eo)) add('best', bad || hard ? 'Better' : 'Best', BB, noteFor(BB) + findYou(altBest || (J && J.best)));
    if (altReply) add('engine', rel ? 'Engine refutation (rarely found)' : 'Engine-only refutation', ER, noteFor(ER));
    if (altBest || (J && J.best && J.best.eo && EB.uci !== move.uci)) add('engine', rel ? 'Engine line (rarely found)' : 'Engine-only', EB, noteFor(EB));
    if (threatInfo && threatInfo.ignored && threatInfo.pv[0] !== RR.uci) lines.push(...(lines.length < 3 ? [{ kind: 'threat', label: `${them === 'w' ? 'White' : 'Black'}'s threat`, fen: threatInfo.nf, ucis: threatInfo.pv, show: threatInfo.n, note: threatInfo.what }] : []));
  }

  return {
    text: out.filter(Boolean).join(' '),
    difficulty: diffShown ? diffText : '',
    tags: themeTags(),
    bestSan,
    bestLine: EB.sans,
    replyLine: ER.sans,
    threat,
    lines,
  };
}

const sqIdxOf = (n) => 'abcdefgh'.indexOf(n[0]) + (+n[1] - 1) * 8;

function afterFen(fen, uci) {
  try {
    const c = new Chess(fen);
    c.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
    return c.fen();
  } catch { return ''; }
}

/** a compact text dump of the facts about a move, used to ground an optional local LLM */
export function factsForLLM(game, i, rev) {
  const m = game.moves[i], r = rev.moves[i];
  const pos = rev.positions[i], Q = rev.positions[i + 1];
  const lines = [
    `Position (FEN) before the move: ${m.before}`,
    `${m.color === 'w' ? 'White' : 'Black'} played ${m.san}. Classification: ${r.cls}.`,
    `Engine evaluation before: ${formatEval(pos.eval)} (White's point of view). After ${m.san}: ${formatEval(Q.eval)}.`,
  ];
  if (r.bestSan && r.bestUci !== m.uci) lines.push(`Engine best move was ${r.bestSan}; main line: ${numberedLine(m.before, r.bestLine.slice(0, 6))}.`);
  if (r.replyLine && r.replyLine.length) lines.push(`Engine's best reply after ${m.san}: ${numberedLine(m.after, r.replyLine.slice(0, 6))}.`);
  if (r.pPlayed != null) lines.push(`Human context (Maia model of players at this rating): ${m.san} is played by about ${pct(r.pPlayed)} of them${r.pBest != null && r.bestUci !== m.uci ? `, the engine's best move by about ${pct(r.pBest)}` : ''}.`);
  if (r.hard) lines.push(`A pure engine review would call it ${r.hard.ecls}, but ${r.hard.why === 'refutation' ? 'the refutation' : 'the better move'} ${r.hard.mode === 'relative' ? 'is rarely found by players at this level' : `needs a move even ${STRONG} play less than 1 time in 100`}, so it is judged as ${r.cls}.`);
  lines.push(`Rule-based summary: ${plainComment(r.comment)}`);
  return lines.join('\n');
}
