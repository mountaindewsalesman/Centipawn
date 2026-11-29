// Play-it-out practice against Maia or Stockfish, from positions in your own games. Two modes share this trainer:
//  - Endgames: the moment the endgame began — convert a winning one, or hold a balanced/worse one.
//  - Play it out: a middlegame you were winning but didn't win (convert), or were worse in and lost (defend).
// Every move you make is graded; bad moves are explained and can be taken back.
import { Chess } from '../vendor/chess.js';
import { S, $$, esc, colorOf, isPlayer, practiceGame, practiceSides, fmtDate, playSound, playMoveSound, saveSettings, practice, loadPracticeResults, savePracticeResult, skipDone } from './state.js';
import { lineRef, numberedLine, sanLine } from './coach.js';
import { filterGames } from './library.js';
import { evalPosition } from './review.js';
import { judgeMove, terminalEval } from './analyzer.js';
import { winFor, formatEval } from './evals.js';
import { badgeSvg, CLASSES } from './classes.js';
import { renderComment, bindLinks, openViewer } from './lineviewer.js';
import { Store } from './storage.js';
import { probe, inTablebase, judgeWithTablebase, describe } from './tablebase.js';
import { moveMotifs } from './tactics.js';
import { maiaMove, maiaHistory, maiaElo } from './maia.js';

const DEPTH = 14;
const PLAYOUT_MOVES = 20; // play-it-out games are judged by the engine after this many of your moves

// How the opponent plays. Maia (a neural network trained on human games, see maia.js) plays like a person at the
// chosen rating; "Full strength" is Stockfish's best move every time.
// Ratings are chess.com rapid (converted to the Lichess rating Maia expects, see maia.js).
export const LEVELS = {
  ...Object.fromEntries([600, 900, 1200, 1500, 1800, 2100, 2400].map((r) => [`c${r}`, { label: `Maia ${r}`, maia: maiaElo(r, 'rapid') }])),
  max: { label: 'Stockfish (full strength)', depth: DEPTH },
};
export const levelKey = (k, dflt) => (LEVELS[k] ? k : dflt); // older settings used other names
const level = () => LEVELS[levelKey(S.settings.practice && S.settings.practice.oppLevel, 'c1200')];

// If Maia can't load, a human-like Stockfish stands in: it looks less far ahead, can overlook your forks, pins,
// skewers, discovered attacks and quiet moves, sometimes misses its own tactics, and has some tunnel vision.
// miss: chance of overlooking a refutation of that kind; findOwn: chance of spotting its own hidden tactic.
const FALLBACK = { depth: 10, lines: 6, noise: 3.5, tunnel: 6, findOwn: 0.65,
  miss: { fork: 0.28, pin: 0.24, skewer: 0.28, discovered: 0.32, quiet: 0.24, check: 0.06, capture: 0.03 } };

/**
 * The opponent's move at level `key` for the side to move in `fen`, or null for "use Stockfish's best move".
 * history: UCI moves from the game's start (for Maia), rootFen/ucis: for the engine, lastOwn/lastYours: tunnel vision.
 */
export async function opponentMove(fen, key, { history, rootFen = fen, ucis = [], lastOwn = null, lastYours = null } = {}) {
  const lv = LEVELS[key];
  if (!lv || !lv.maia) return null;
  try {
    const r = await maiaMove({ fen, history, elo: lv.maia, oppElo: lv.maia });
    return r.move;
  } catch {
    return humanMove(fen, FALLBACK, { rootFen, ucis, lastOwn, lastYours });
  }
}

/** what kind of idea a move is, as far as noticing it goes */
function ideaOf(fen, uci) {
  const m = moveMotifs(fen, uci);
  if (!m) return 'quiet';
  if (m.fork) return 'fork';
  if (m.skewer) return 'skewer';
  if (m.discovered) return 'discovered';
  if (m.pinsCreated) return 'pin';
  if (m.check) return 'check';
  if (m.captured) return 'capture';
  return 'quiet';
}
const hiddenOwn = (fen, uci) => {
  const m = moveMotifs(fen, uci);
  return !!m && !!(m.fork || m.skewer || m.discovered || m.pinsCreated || m.sacrifice || (m.piece && m.piece.t !== 'p' && !m.captured && !m.check && backwards(uci, m.color)));
};
const backwards = (uci, color) => (color === 'w' ? +uci[3] < +uci[1] : +uci[3] > +uci[1]);
const near = (a, b) => Math.max(Math.abs(a.charCodeAt(0) - b.charCodeAt(0)), Math.abs(+a[1] - +b[1])) <= 1;

/** the opponent's reply at the chosen strength (null = full strength: use the engine's own best move) */
function pickReply(c) {
  const mine = c.moves.filter((m) => !m.mine), yours = c.moves.filter((m) => m.mine);
  const history = maiaHistory(c.g.startFen, c.g.moves.slice(0, c.it.ply).map((m) => m.uci).concat(ucisNow()));
  return opponentMove(fenNow(), levelKey(S.settings.practice && S.settings.practice.oppLevel, 'c1200'),
    { history, rootFen: c.startFen, ucis: ucisNow(), lastOwn: mine[mine.length - 1], lastYours: yours[yours.length - 1] });
}

/** a human-like move choice for the side to move in `fen` (exported for testing) */
export async function humanMove(fen, lv, { lastOwn = null, lastYours = null, rootFen = fen, ucis = [] } = {}) {
  if (!lv.miss) return null;
  const res = await evalPosition(fen, rootFen, ucis, lv.depth, { multipv: lv.lines });
  const lines = (res.lines || []).filter((l) => l.pv && l.pv[0]);
  if (!lines.length) return null;
  // a mate in one is never missed
  if (lines[0].eval.mate !== undefined && lines[0].eval.mate !== 0 && Math.abs(lines[0].eval.mate) <= 1) return lines[0].pv[0];
  const side = fen.split(' ')[1];
  const best = winFor(lines[0].eval, side);
  const scored = [];
  for (const l of lines) {
    const uci = l.pv[0];
    // its own hidden ideas (forks, sacrifices, backward moves…) may simply not occur to it
    if (hiddenOwn(fen, uci) && Math.random() > lv.findOwn) continue;
    let seen = winFor(l.eval, side);
    // your refutation of this move: does it see it coming?
    if (l.pv[1] && best - seen > 4) {
      let afterFen = null;
      try { afterFen = new Chess(fen).move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] }).after; } catch { /* ignore */ }
      // overlooked: the move looks nearly as good as the best one (it still senses something is a bit off)
      if (afterFen && Math.random() < (lv.miss[ideaOf(afterFen, l.pv[1])] ?? 0.2)) seen += (best - seen) * 0.8;
    }
    // tunnel vision: keep playing with the same piece / around your last move
    if (lastOwn && uci.slice(0, 2) === lastOwn.to) seen += lv.tunnel;
    else if (lastYours && (near(uci.slice(2, 4), lastYours.to) || uci.slice(2, 4) === lastYours.to)) seen += lv.tunnel * 0.7;
    seen += (Math.random() * 2 - 1) * lv.noise;
    scored.push({ uci, seen });
  }
  if (!scored.length) return lines[0].pv[0];
  scored.sort((a, b) => b.seen - a.seen);
  return scored[0].uci;
}

/** an eval in pawns from one side, capped so "mate" vs "mate" doesn't count as a huge loss */
const pawnsFor = (e, side) => {
  if (!e) return 0;
  const v = e.mate !== undefined ? (e.mate === 0 ? (e.winner ? 15 * (e.winner === side ? 1 : -1) : 0) : (e.mate > 0) === (side === 'w') ? 15 : -15) : Math.max(-15, Math.min(15, e.cp / 100)) * (side === 'w' ? 1 : -1);
  return v;
};
let ctx = null;
const E = { started: false, kind: 'endgame', list: [], idx: 0, cur: null, timers: [], results: {} };
const later = (ms, fn) => E.timers.push(setTimeout(fn, ms));
const clearTimers = () => { E.timers.forEach(clearTimeout); E.timers = []; };
const key = (it) => `${it.kind || 'endgame'}:${it.id}:${it.ply}`; // ply implies the side

/** endgame positions for the given filters (used for the Practice home cards too) */
export function endgameList(f) { return rank(buildList(f).filter((it) => !skipDone(key(it), f.skip))); }

/** play-it-out positions: f.playout = 'convert' | 'defend' | 'both' */
export function playoutList(f) { return rank(buildPlayout(f).filter((it) => !skipDone(key(it), f.skip))); }

function rank(list) {
  const r = (it) => { const x = practice.results[key(it)]; return !x ? 0 : x.status === 'failed' ? 1 : 2; };
  return list.sort((x, y) => r(x) - r(y) || y.date - x.date);
}

function practiceGames(f) {
  return filterGames({ tc: f.tc, period: f.period, result: 'all', color: 'all', has: 'any', q: '' }, { sort: false })
    .filter((g) => g.analysis && practiceGame(g, f));
}

function buildPlayout(f) {
  const want = f.playout || 'both';
  const list = [];
  for (const g of practiceGames(f)) {
    const a = g.analysis;
    for (const me of practiceSides(g, f)) {
      const won = g.result === (me === 'w' ? '1-0' : '0-1');
      const lost = g.result === (me === 'w' ? '0-1' : '1-0');
      // the first moment (your move, before the endgame) where you were clearly winning but didn't go on to win,
      // or clearly worse — but not lost yet — and went on to lose
      const find = (lo, hi) => a.moves.findIndex((r, j) => j >= 8 && r.phase !== 'endgame' && g.moves[j].color === me
        && (() => { const w = winFor(a.positions[j].eval, me); return w >= lo && w <= hi; })());
      if (want !== 'defend' && !won) {
        const i = find(80, 96);
        if (i >= 0) list.push({ kind: 'playout', id: g.id, ply: i, goal: 'win', win: winFor(a.positions[i].eval, me), date: g.date, g, me });
      }
      if (want !== 'convert' && lost) {
        const i = find(18, 38);
        if (i >= 0) list.push({ kind: 'playout', id: g.id, ply: i, goal: 'hold', win: winFor(a.positions[i].eval, me), date: g.date, g, me });
      }
    }
  }
  return list;
}

function buildList(f) {
  const games = practiceGames(f);
  const list = [];
  for (const g of games) {
    const a = g.analysis;
    for (const me of practiceSides(g, f)) {
      // first endgame position where it's this side's move and the game isn't already decided
      const i = a.moves.findIndex((r, j) => r.phase === 'endgame' && g.moves[j].color === me);
      if (i < 0) continue;
      const w = winFor(a.positions[i].eval, me);
      if (w < 12 || w > 96) continue;
      list.push({ kind: 'endgame', id: g.id, ply: i, goal: w >= 75 ? 'win' : 'draw', win: w, date: g.date, g, me });
    }
  }
  return list;
}

function makeTrainer(kind) {
  return {
    init(c) { ctx = c; },
    started: () => E.started && E.kind === kind,
    stop() { if (E.kind !== kind) return; clearTimers(); E.started = false; E.cur = null; },
    async start(f) {
      clearTimers();
      E.kind = kind;
      E.started = true;
      await loadPracticeResults();
      E.list = kind === 'playout' ? playoutList(f) : endgameList(f);
      startGame(0);
    },
    onMove,
    legalDests,
    canRewind,
    rewindTo,
    turnColor: () => (E.cur ? E.cur.me : 'w'),
  };
}

/** legal moves from the current position — or from an earlier one you stepped back to (fen) */
function legalDests(sq, fen = null) {
  const c = E.cur;
  if (!c) return [];
  if (fen) { if (!canRewind(fen)) return []; } else if (c.state !== 'yours') return [];
  try { return new Chess(fen || fenNow()).moves({ square: sq, verbose: true }).map((m) => m.to); } catch { return []; }
}

/** can you play on from this earlier position (stepped back to with ←)? Your own turns in this game only */
function canRewind(fen) {
  const c = E.cur;
  if (!c || !['yours', 'review', 'over'].includes(c.state) || fen === fenNow()) return false;
  return fen.split(' ')[1] === c.me && (fen === c.startFen || c.moves.some((m) => m.after === fen));
}

/** take back to an earlier position of yours, so you can play a different move there */
function rewindTo(fen) {
  const c = E.cur;
  if (!canRewind(fen)) return false;
  clearTimers();
  while (c.moves.length && fenNow() !== fen) { c.moves.pop(); c.chess.undo(); }
  c.takebacks++;
  c.state = 'yours';
  c.result = null; c.judgedW = null; c.stoppedEarly = false; c.flawless = false;
  const last = c.moves[c.moves.length - 1];
  ctx.board.setPosition(fenNow(), { animate: false });
  ctx.board.setLastMove(last ? { from: last.from, to: last.to } : null);
  ctx.board.setBadge(null);
  refreshTb();
  render();
  return true;
}

export const EndgameTrainer = makeTrainer('endgame');
export const PlayoutTrainer = makeTrainer('playout');

function startGame(i) {
  clearTimers();
  E.idx = i;
  const it = E.list[i];
  const board = ctx.board;
  board.setArrows([]); board.setCircles([]); board.setBadge(null); board.setLastMove(null);
  if (!it) { E.cur = null; ctx.setPlayers(null); render(); return; }
  const g = it.g, me = it.me || colorOf(g);
  const fen = it.ply === 0 ? g.startFen : g.moves[it.ply - 1].after;
  E.cur = {
    it, g, me, startFen: fen, chess: new Chess(fen), moves: [], // {san, uci, from, to, after, mine, cls, comment}
    state: 'yours', showEval: false, lastEval: g.analysis.positions[it.ply].eval, takebacks: 0, bad: 0, tb: null,
  };
  refreshTb(c => {
    // with ≤7 pieces the tablebase knows the true result — use it for the goal
    if (it.kind === 'endgame' && c.tb && c.moves.length === 0 && c.tb.outcome !== 'loss') it.goal = c.tb.outcome;
  });
  board.setOrientation(me);
  ctx.setPlayers(g, me);
  ctx.resetHistory();
  board.setPosition(fen, { animate: false });
  const prev = it.ply > 0 ? g.moves[it.ply - 1] : null;
  if (prev) board.setLastMove({ from: prev.from, to: prev.to });
  render();
}

const fenNow = () => E.cur.chess.fen();

/** an eval from one side's point of view, e.g. "+7.1 for Black" */
const evalFor = (e, me) => `${formatEval(me === 'w' ? e : e.mate !== undefined ? { ...e, mate: -e.mate } : { ...e, cp: -e.cp })} for ${me === 'w' ? 'White' : 'Black'}`;

/** look up the current position in the tablebase (≤ 7 pieces); c.tb = result for the side to move */
function refreshTb(then) {
  const c = E.cur;
  if (!c) return;
  const fen = fenNow();
  c.tb = null;
  if (!inTablebase(fen)) return;
  probe(fen).then((r) => {
    if (E.cur !== c || fenNow() !== fen) return;
    c.tb = r;
    if (then) then(c);
    render();
  });
}

/** the tablebase result from your side, or null */
function tbForMe(c) {
  if (!c.tb) return null;
  return c.chess.turn() === c.me ? c.tb.outcome : { win: 'loss', loss: 'win', draw: 'draw' }[c.tb.outcome];
}
const ucisNow = () => E.cur.moves.map((m) => m.uci);

async function onMove(from, to, promotion) {
  const c = E.cur;
  if (!c || c.state !== 'yours') return;
  const before = fenNow();
  let m;
  try { m = c.chess.move({ from, to, promotion: promotion || 'q' }); } catch { return; }
  const mv = { san: m.san, uci: m.lan, from: m.from, to: m.to, after: m.after, before, mine: true };
  c.moves.push(mv);
  ctx.board.setPosition(m.after);
  ctx.board.setLastMove({ from: m.from, to: m.to });
  ctx.board.setCircles([]);
  playMoveSound(m);
  c.state = 'thinking';
  render();
  if (c.chess.isGameOver()) { await grade(mv, before); return gameOver(); }
  await grade(mv, before);
  if (E.cur !== c) return;
  if (['mistake', 'blunder'].includes(mv.cls)) { c.state = 'review'; render(); return; } // let them take it back
  engineReply();
}

/** grade your move and explain it if it was bad */
async function grade(mv, before) {
  const c = E.cur;
  const prevMoves = ucisNow().slice(0, -1);
  try {
    const [P, Q, tbRes] = await Promise.all([
      evalPosition(before, c.startFen, prevMoves, DEPTH),
      terminalEval(mv.after) ? Promise.resolve({ eval: terminalEval(mv.after), lines: [] }) : evalPosition(mv.after, c.startFen, prevMoves.concat(mv.uci), DEPTH),
      probe(before),
    ]);
    if (E.cur !== c) return;
    // no spoilers: a bad move is explained (what it allows) without naming the better move you should find
    const j = judgeMove(before, mv.uci, P, Q, { userColor: c.me, noSpoiler: true });
    mv.cls = j.cls; mv.comment = j.comment;
    // win-% barely moves in a lost (or won) position, so a big loss of material can look "good".
    // Also judge by how many pawns of evaluation the move gave away.
    const lost = pawnsFor(P.eval, c.me) - pawnsFor(Q.eval, c.me);
    const SEV = ['brilliant', 'great', 'best', 'excellent', 'good', 'book', 'inaccuracy', 'mistake', 'blunder'];
    const floor = lost >= 4 ? 'blunder' : lost >= 2 ? 'mistake' : lost >= 1 ? 'inaccuracy' : null;
    if (floor && SEV.indexOf(mv.cls) < SEV.indexOf(floor) && mv.cls !== 'forced') {
      mv.cls = floor;
      const reply = (Q.lines[0] && Q.lines[0].pv) || [];
      const rl = reply.length ? lineRef(mv.after, reply.slice(0, 8), numberedLine(mv.after, sanLine(mv.after, reply, 6))) : '';
      mv.comment = `${mv.san} is ${floor === 'inaccuracy' ? 'an inaccuracy' : 'a ' + floor}. It gives away about ${lost.toFixed(1)} pawns' worth (engine: ${evalFor(P.eval, c.me)} → ${evalFor(Q.eval, c.me)})${rl ? `: ${rl}` : ''}. There is a better move here.`;
    }
    // the tablebase has the last word: only a move that changes the result is a real error
    const tb = judgeWithTablebase(tbRes, mv.uci, mv.san, { noSpoiler: true });
    if (tb) {
      mv.tb = tb;
      if (tb.drop) { mv.cls = 'blunder'; mv.comment = `${mv.san} is a blunder. ${tb.text}`; }
      // still winning / still drawn with perfect play: not a real error. (In an already-lost position the material
      // count above still applies — giving away pieces makes it easier for the opponent.)
      else if (tb.after !== 'loss' && ['inaccuracy', 'mistake', 'blunder', 'miss'].includes(mv.cls)) { mv.cls = 'good'; mv.comment = `${mv.san} is fine. ${tb.text}`; }
      else if (tb.best.some((b) => b.uci === mv.uci) && !['brilliant', 'great'].includes(mv.cls)) mv.cls = 'best';
    }
    c.lastEval = Q.eval;
    c.replyUci = Q.lines[0] ? Q.lines[0].pv[0] : null;
    if (['mistake', 'blunder', 'miss', 'inaccuracy'].includes(mv.cls)) c.bad++;
    ctx.board.setBadge({ sq: mv.to, cls: mv.cls });
  } catch { /* engine cancelled */ }
}

function engineReply() {
  const c = E.cur;
  c.state = 'engine';
  render();
  // in tablebase territory Stockfish plays the perfect defence (or the fastest win)
  const fen = fenNow();
  const perfect = level() === LEVELS.max;
  const tbMove = perfect && inTablebase(fen) ? probe(fen).then((r) => (r && r.moves[0] ? r.moves[0].uci : null)) : Promise.resolve(null);
  const reply = perfect ? Promise.resolve(null) : pickReply(c).catch(() => null);
  later(450, async () => {
    if (E.cur !== c) return;
    const uci = (await tbMove) || (await reply) || c.replyUci;
    if (E.cur !== c || fenNow() !== fen) return;
    if (!uci) return gameOver();
    const before = fenNow();
    const m = c.chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
    c.moves.push({ san: m.san, uci: m.lan, from: m.from, to: m.to, after: m.after, before, mine: false });
    ctx.board.setPosition(m.after);
    ctx.board.setLastMove({ from: m.from, to: m.to });
    playMoveSound(m);
    if (c.chess.isGameOver()) return gameOver();
    // play it out: after PLAYOUT_MOVES of your moves the engine judges where you stand
    if (E.kind === 'playout' && c.moves.filter((x) => x.mine).length >= PLAYOUT_MOVES) {
      c.state = 'judging';
      render();
      evalPosition(fenNow(), c.startFen, ucisNow(), DEPTH).then((p) => { if (E.cur === c) { c.lastEval = p.eval; adjudicate(true); } }).catch(() => {});
      return;
    }
    c.state = 'yours';
    refreshTb();
    // pre-compute the next position's eval so grading is quick
    evalPosition(fenNow(), c.startFen, ucisNow(), DEPTH).then((p) => { if (E.cur === c) { c.lastEval = p.eval; if (c.showEval) render(); } }).catch(() => {});
    render();
  });
}

function takeBack() {
  const c = E.cur;
  if (!c || !c.moves.length) return;
  clearTimers();
  // undo back to your last decision point
  while (c.moves.length) {
    const m = c.moves.pop();
    c.chess.undo();
    if (m.mine) break;
  }
  c.takebacks++;
  c.state = 'yours';
  const last = c.moves[c.moves.length - 1];
  ctx.board.setPosition(fenNow());
  ctx.board.setLastMove(last ? { from: last.from, to: last.to } : null);
  ctx.board.setBadge(null);
  refreshTb();
  render();
}

async function gameOver() {
  const c = E.cur;
  const ch = c.chess;
  let result;
  if (ch.isCheckmate()) result = ch.turn() === c.me ? 'loss' : 'win';
  else result = 'draw';
  const why = ch.isCheckmate() ? 'checkmate' : ch.isStalemate() ? 'stalemate' : ch.isInsufficientMaterial() ? 'insufficient material' : ch.isThreefoldRepetition() ? 'threefold repetition' : ch.isDrawByFiftyMoves() ? '50-move rule' : 'game over';
  finish(result, why);
}

/** you can also stop early (or hit the move limit): the tablebase or the engine's evaluation decides */
function adjudicate(limit = false) {
  const c = E.cur;
  const tb = tbForMe(c);
  if (tb) return finish(tb, 'stopped — the tablebase gives the exact result with perfect play');
  const w = winFor(c.lastEval, c.me);
  const po = c.it.kind === 'playout';
  if (po) { c.judgedW = w; c.stoppedEarly = !limit; }
  const ev = po ? evalFor(c.lastEval, c.me) : formatEval(c.lastEval);
  const why = limit ? `${PLAYOUT_MOVES} moves played — judged by the engine: ${ev}`
    : po ? `stopped after ${c.moves.filter((m) => m.mine).length} of ${PLAYOUT_MOVES} moves — engine: ${ev}` : `stopped — judged by the engine's evaluation (${ev})`;
  finish(w >= 85 ? 'win' : w <= 15 ? 'loss' : 'draw', why);
}

/** play it out: what counts as success when the engine judges the position */
const convertOk = (w) => w >= 90; // still clearly winning
const holdOk = (c, w) => w >= c.it.win - 5; // no worse than when you took over

async function finish(result, why) {
  const c = E.cur;
  clearTimers();
  c.state = 'over';
  c.result = result;
  c.why = why;
  const goal = c.it.goal;
  c.success = goal === 'win' ? result === 'win' : result !== 'loss';
  if (c.judgedW != null) {
    c.success = goal === 'win' ? convertOk(c.judgedW) : holdOk(c, c.judgedW);
    // the start eval can be optimistic: playing all 20 moves without an inaccuracy counts too
    if (!c.success && !c.bad && !c.stoppedEarly) { c.success = true; c.flawless = true; }
  }
  if (c.stoppedEarly) c.success = false; // play it out only counts when you play it out
  ctx.setEvalVisible(true);
  if (c.stoppedEarly) { render(); return; } // nothing to record
  await savePracticeResult(key(c.it), { status: c.success && !c.takebacks ? 'solved' : 'failed', at: Date.now() });
  render();
}

function action(a) {
  const c = E.cur;
  if (a === 'takeback') takeBack();
  else if (a === 'continue' && c && c.state === 'review') engineReply();
  else if (a === 'eval' && c) { c.showEval = !c.showEval; ctx.setEvalVisible(c.showEval); render(); }
  else if (a === 'hint' && c && c.state === 'yours' && c.tb && c.tb.moves[0]) {
    ctx.board.setCircles([{ sq: c.tb.moves[0].uci.slice(0, 2), color: '#3fae5b' }]);
    c.hinted = true;
  } else if (a === 'hint' && c && c.state === 'yours') {
    evalPosition(fenNow(), c.startFen, ucisNow(), DEPTH).then((p) => {
      if (E.cur === c && p.lines[0]) ctx.board.setCircles([{ sq: p.lines[0].pv[0].slice(0, 2), color: '#3fae5b' }]);
    });
    c.hinted = true;
  } else if (a === 'stop' && c) adjudicate();
  else if (a === 'next') startGame(E.idx + 1 < E.list.length ? E.idx + 1 : 0);
  else if (a === 'again') startGame(E.idx);
  else if (a === 'analyze' && c) ctx.openAnalysis(c.g, c.it.ply, ucisNow());
  else if (a === 'replay' && c) openViewer({ fen: c.startFen, ucis: ucisNow(), title: E.kind === 'playout' ? 'Your game' : 'Your endgame', idx: c.moves.length });
}

// ---------------------------------------------------------------- panel

function render() {
  const body = ctx.body();
  const c = E.cur;
  if (!c) {
    body.innerHTML = E.kind === 'playout'
      ? `<div class="pz-empty"><h3>No positions to play out here</h3><p class="muted">These come from analyzed games where the player was clearly winning but didn't win, or was worse and lost. Analyze more games, or widen the filters.</p></div>`
      : `<div class="pz-empty"><h3>No endgames to practice here</h3><p class="muted">Endgames come from your analyzed games that reached an endgame that wasn't already decided. Analyze more games, or widen the filters.</p></div>`;
    ctx.turn().textContent = '';
    return;
  }
  const g = c.g, it = c.it;
  const side = c.me === 'w' ? 'White' : 'Black';
  const po = it.kind === 'playout';
  const goalTxt = po ? (it.goal === 'win' ? 'Convert this advantage' : 'Hold this position')
    : it.goal === 'win' ? 'Win this endgame' : 'Hold this endgame — draw or better';
  ctx.turn().innerHTML = `<span class="pc ${c.me}"></span><span>You're playing <b>${esc(c.me === 'w' ? g.white : g.black)}</b> (${side}) against ${esc(level().label)} · <b>${goalTxt.toLowerCase()}</b></span>`;
  const gameResult = { '1-0': 'White won', '0-1': 'Black won', '1/2-1/2': 'it was drawn' }[g.result] || '';
  const mine = c.moves.filter((m) => m.mine);
  const last = mine[mine.length - 1];
  let status = '';
  if (c.state === 'thinking') status = '<div class="muted">Grading your move…</div>';
  else if (c.state === 'judging') status = `<div class="muted">${PLAYOUT_MOVES} moves played — the engine is judging the position…</div>`;
  else if (c.state === 'engine') status = `<div class="muted">Stockfish is replying…</div>`;
  if (last && last.cls && c.state !== 'over') {
    const bad = ['mistake', 'blunder', 'inaccuracy', 'miss'].includes(last.cls);
    status += `<div class="pz-why ${bad ? 'wrong-why' : ''}"><div class="lv-cls">${badgeSvg(last.cls, 18)}<b style="color:${CLASSES[last.cls].color}">${esc(last.san)} — ${CLASSES[last.cls].label}</b></div>
      ${bad ? `<div class="coach-text">${renderComment(last.comment.replace(/^.*?\.\s/, ''), esc)}</div>` : ''}</div>`;
  }
  if (c.state === 'review') status += '<div class="coach-text">That move throws away a lot. Take it back and try again, or play on and see what happens.</div>';
  if (c.state === 'over') {
    status = `<div class="${c.success ? 'result-ok' : 'result-bad'}">${c.success ? '✓ Goal reached' : c.stoppedEarly ? 'Stopped early' : '✕ Goal not reached'}: ${c.flawless ? 'you played every move accurately' : c.judgedW != null ? (c.judgedW >= 85 ? 'you are clearly winning' : c.judgedW <= 15 ? 'you are clearly losing' : c.judgedW >= 60 ? 'you are better' : c.judgedW <= 40 ? 'you are worse' : 'about equal') : c.result === 'win' ? 'you won' : c.result === 'loss' ? 'you lost' : 'draw'} (${esc(c.why)}).</div>
      ${c.flawless ? `<div class="coach-text">The engine now says ${c.judgedW >= 60 ? 'you are better' : c.judgedW <= 40 ? 'you are worse' : 'it is about equal'}, but with no inaccurate moves the position was simply harder than the first evaluation suggested, so this counts.</div>` : ''}
      <div class="coach-text">${mine.length} move${mine.length === 1 ? '' : 's'} played · ${c.bad} inaccurate or worse${c.takebacks ? ` · ${c.takebacks} take-back${c.takebacks > 1 ? 's' : ''}` : ''}. In the real game ${esc(gameResult)}.</div>`;
  }
  const tb = c.state !== 'thinking' ? tbForMe(c) : null;
  const evalRow = tb && (c.showEval || c.state === 'over')
    ? `<div class="tb-row tb-${tb}"><b>Tablebase:</b> ${tb === 'win' ? 'you are winning' : tb === 'loss' ? 'you are losing' : 'drawn'}${c.tb.dtm && tb !== 'draw' ? ` — ${describe(tb, c.tb.dtm)}` : ''} with perfect play</div>`
    : '';
  const line = c.moves.length ? `<div class="var-line">${esc(c.moves.map((m) => (m.mine ? '' : '·') + m.san).join(' '))}</div>` : '';
  const name = esc(c.me === 'w' ? g.white : g.black);
  const e0 = g.analysis.positions[it.ply].eval;
  // the eval from the player's side, e.g. "+7.1 for Black"
  const ev0 = po ? evalFor(e0, c.me) : formatEval(e0);
  const prompt = !po
    ? `<b>${goalTxt}.</b> This is the position from the game when the endgame began (engine: ${ev0}). ${level() === LEVELS.max ? `Stockfish plays at full strength${inTablebase(c.startFen) ? ', and with 7 or fewer pieces it plays perfectly from the endgame tablebase' : ''}` : `your opponent is <b>${level().label}</b>, which plays like a human at that rating (change it above)`}.`
    : it.goal === 'win'
      ? `<b>${goalTxt}.</b> ${name} was clearly winning here (engine: ${ev0}) but didn't win — ${esc(gameResult)}. Win the game against ${esc(level().label)}, or still be clearly winning after ${PLAYOUT_MOVES} moves.`
      : `<b>${goalTxt}.</b> ${name} was worse here (engine: ${ev0}) and lost the game. Survive against ${esc(level().label)}: draw or better, or after ${PLAYOUT_MOVES} moves be no worse off than you are now.`;
  const label = po ? (it.goal === 'win' ? 'Convert' : 'Defend') : 'Endgame';
  const lvKey = levelKey(S.settings.practice && S.settings.practice.oppLevel, 'c1200');
  const lvSel = `<label class="small muted pz-level" title="Who plays against you. Maia is a neural network trained on human games: it plays like a person with that chess.com rapid rating, mistakes included. Stockfish at full strength never lets up. Your own moves are always graded by Stockfish at full strength.">Opponent <select data-lv>${Object.entries(LEVELS).map(([k, v]) => `<option value="${k}" ${k === lvKey ? 'selected' : ''}>${v.label}</option>`).join('')}</select></label>`;
  body.innerHTML = `<div class="pz-count"><span>${label} · <b>${E.idx + 1}</b> of ${E.list.length}</span>${po && c.state !== 'over' ? `<span class="muted small">your move ${Math.min(PLAYOUT_MOVES, mine.length + 1)} of ${PLAYOUT_MOVES}</span>` : ''}${lvSel}</div>
    ${ctx.playersHeader(g, c.me)}
    <div class="pz-prompt">${prompt}</div>
    ${line}${evalRow}
    <div class="pz-status">${status}</div>
    <div class="pz-actions">
      ${c.state === 'review' ? '<button class="btn primary" data-e="takeback">Take back</button><button class="btn" data-e="continue">Play on</button>' : ''}
      ${c.state === 'yours' ? `<button class="btn" data-e="hint">Hint</button>${c.moves.length ? '<button class="btn" data-e="takeback">Take back</button>' : ''}<button class="btn" data-e="eval">${c.showEval ? 'Hide eval' : 'Show eval'}</button><button class="btn ghost" data-e="stop" title="${tbForMe(c) ? 'End here; the tablebase gives the exact result' : 'End here; the engine evaluation decides the result'}">Stop &amp; judge${tbForMe(c) ? ' (tablebase)' : ''}</button>` : ''}
      ${c.state === 'over' ? `<button class="btn primary" data-e="next">${po ? 'Next position' : 'Next endgame'} ▶</button><button class="btn" data-e="again">Play again</button><button class="btn ghost" data-e="replay">Replay</button>` : ''}
      <span class="spacer"></span>
      <button class="btn ghost" data-e="analyze" title="Open the whole game in the Analysis tab from this endgame${c.moves.length ? ', with your moves as a variation' : ''}">Open in Analysis ↗</button>
    </div>`;
  $$('[data-e]', body).forEach((b) => b.addEventListener('click', () => action(b.dataset.e)));
  $$('[data-lv]', body).forEach((sel) => sel.addEventListener('change', () => { S.settings.practice.oppLevel = sel.value; saveSettings(); render(); }));
  bindLinks(body);
}
