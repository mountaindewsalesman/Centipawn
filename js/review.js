// Analysis / game-review view: board, eval bar, coach, graph, move list, summary, variations, retry & practice.
import { Chess } from '../vendor/chess.js';
import { S, $, $$, esc, toast, on, emit, colorOf, youColorOf, isMe, fmtDate, fmtClock, fmtSpent, fmtTc, accColor, playSound, playMoveSound, saveSettings, TC_ICON } from './state.js';
import { Board } from './board.js';
import { EvalGraph } from './graph.js';
import { CLASSES, ORDER, BAD, KEY, badgeSvg } from './classes.js';
import { winW, winFor, formatEval } from './evals.js';
import { positionOverlays, parseFen, sqName } from './tactics.js';
import { buildReview, terminalEval, judgeMove } from './analyzer.js';
import { fromEngine } from './evals.js';
import { sanLine, numberedLine, factsForLLM, plainComment, threatSummary } from './coach.js';
import { initViewer, openViewer, renderComment, bindLinks } from './lineviewer.js';
import { identifyOpening } from './openings.js';
import { enqueue, isQueued, jobState, jobKind } from './jobs.js';
import { hasHuman } from './human.js';
import { REF_ELO } from './practical.js';
import { moveBreakdown, gameReport, keyFacts, gameHighlights, gameLessons } from './breakdown.js';
import { THEMES } from './themes.js';
import { Store, saveFile, annotatedPgn, gameFileBase } from './storage.js';
import { explainWithLLM } from './llm.js';
import { renderExplorerBox, loadExplorer, explorerMoves } from './explorer.js';
import { probe, cached, inTablebase, judgeWithTablebase, tbEval } from './tablebase.js';

const R = {
  game: null,
  ply: 0,
  // Variations form a tree. R.vars: main-line ply → lines that branch off there (alternatives to game move #ply).
  // A node is { id, mv, base, parent, children, rev, pos }: children[0] continues its line, further children are
  // sub-branches. R.node is the variation node on the board (null = on the main line at R.ply).
  vars: new Map(),
  node: null,
  variation: null, // derived from R.node by syncLine(): { base, nodes, moves, idx, review }
  evalToken: 0,
  retry: null, // { ply, state: 'waiting'|'checking'|'solved'|'wrong', tries, hint }
  live: null, // { fen, lines, depth }
  evalCache: new Map(),
  ai: new Map(),
  autoplay: null,
  think: { on: false, ask: null, answers: new Map(), gameId: null }, // think-first review
};

let board, graph;

/** the position the board accepts moves in: during a think-first threat question, the opponent's side */
const threatQuestion = () => R.think.ask != null && R.think.stage === 'threat' && R.think.threat && !current().inVar;
const liveFen = () => (threatQuestion() ? R.think.threat.nf : current().fen);
/** during the threat question either side can move: the opponent's pieces show the threat, yours skip it */
const fenForPiece = (sq) => {
  if (!threatQuestion()) return current().fen;
  const fen = current().fen, p = new Chess(fen).get(sq);
  return p && p.color === fen.split(' ')[1] ? fen : R.think.threat.nf;
};

// ---------------------------------------------------------------- position helpers

const mainFen = (ply) => (ply === 0 ? R.game.startFen : R.game.moves[ply - 1].after);

/** positions from the game start to the current one (main line + variation), for repetition checks */
function historyFens() {
  const v = R.variation;
  const base = v ? v.base : R.ply;
  const out = [];
  for (let i = 0; i <= base; i++) out.push(mainFen(i));
  if (v) for (let i = 0; i < v.idx; i++) out.push(v.moves[i].after);
  return out;
}

/** why the current position is a finished draw ('stalemate', …) or null */
function drawReason(fen) {
  const ch = new Chess(fen);
  if (ch.isCheckmate()) return null;
  if (ch.isStalemate()) return 'stalemate';
  if (ch.isInsufficientMaterial()) return 'insufficient material';
  if (+fen.split(' ')[4] >= 100) return 'the 50-move rule';
  const k = (f) => f.split(' ').slice(0, 4).join(' ');
  const me = k(fen);
  if (historyFens().filter((f) => k(f) === me).length >= 3) return 'threefold repetition';
  return null;
}

/** the eval we know for certain: a finished draw or an endgame tablebase result */
function knownEval(fen) {
  if (drawReason(fen)) return { cp: 0, draw: true };
  const term = terminalEval(fen);
  if (term) return term;
  return inTablebase(fen) ? tbEval(cached(fen), fen) : null;
}

// ---------------------------------------------------------------- variation tree

let nodeSeq = 0;
const nodeById = new Map();

/**
 * Walk/extend the tree with moves from a starting point (node, or the main line at ply `base` when node is null).
 * Moves that follow the game stay on the main line; existing branches are reused; anything new becomes a branch.
 * Returns where it ends: { node, base } (node null = main line at ply base).
 */
function extend(node, base, mvs) {
  for (const mv of mvs) {
    if (!node && R.game.moves[base] && R.game.moves[base].uci === mv.uci) { base++; continue; }
    let list = node ? node.children : R.vars.get(base);
    if (!list) R.vars.set(base, (list = []));
    let next = list.find((x) => x.mv.uci === mv.uci);
    if (!next) {
      next = { id: ++nodeSeq, mv, base: node ? node.base : base, parent: node, children: [], rev: null, pos: null };
      nodeById.set(next.id, next);
      list.push(next);
    }
    node = next;
  }
  return { node, base };
}

/** go to a place in the tree */
function setAt({ node, base }) {
  R.node = node;
  if (!node) R.ply = base;
  syncLine();
}

/** play UCI moves from a position (FEN) into the tree; returns the move objects */
function movesFrom(fen, ucis) {
  const chess = new Chess(fen);
  const out = [];
  for (const u of ucis) {
    const before = chess.fen();
    try { out.push(makeMove(before, chess.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] }))); } catch { break; }
  }
  return out;
}

/** add a line starting at node/base and put the board `idx` moves into it */
function addLine(node, base, mvs, idx = mvs.length) {
  extend(node, base, mvs);
  setAt(extend(node, base, mvs.slice(0, Math.max(0, idx))));
}

/** remove a branch (a node and everything after it) */
function deleteBranch(n) {
  const list = n.parent ? n.parent.children : R.vars.get(n.base);
  if (list) list.splice(list.indexOf(n), 1);
  for (let x = R.node; x; x = x.parent) {
    if (x === n) { setAt(n.parent ? { node: n.parent } : { node: null, base: n.base }); break; }
  }
  syncLine();
}

/** the first move of the line the board is on (where it branched off its parent line) */
function lineStart(n) {
  while (n && n.parent && n.parent.children[0] === n) n = n.parent;
  return n;
}

/** delete the line you're on — from where it branched — and go back to the parent line at that point */
function deleteLine() {
  const s = lineStart(R.node);
  if (!s) return;
  deleteBranch(s);
  render();
  soundFor(current());
}

/**
 * The line the board is on, in the shape the rest of the review uses: from the main-line base through the current
 * node and on along each node's first child. review.positions[i] is the position before moves[i].
 */
function syncLine() {
  const n = R.node;
  if (!n) { R.variation = null; return; }
  const path = [];
  for (let x = n; x; x = x.parent) path.unshift(x);
  const nodes = path.slice();
  for (let x = n.children[0]; x; x = x.children[0]) nodes.push(x);
  const a = R.game.analysis;
  const basePos = a ? a.positions[n.base] : R.evalCache.get(mainFen(n.base))?.value || null;
  R.variation = {
    base: n.base, nodes, moves: nodes.map((x) => x.mv), idx: path.length,
    review: { moves: nodes.map((x) => x.rev), positions: [basePos, ...nodes.map((x) => x.pos)] },
  };
}

function current() {
  syncLine();
  const n = R.node;
  if (n) {
    const pos = n.pos || R.evalCache.get(n.mv.after)?.value || null;
    return { fen: n.mv.after, move: n.mv, rev: n.rev, pos, inVar: true };
  }
  const v = R.variation;
  const base = v ? v.base : R.ply;
  const a = R.game.analysis;
  return {
    fen: mainFen(base),
    move: base > 0 ? R.game.moves[base - 1] : null,
    rev: a && base > 0 ? a.moves[base - 1] : null,
    pos: a ? a.positions[base] : null,
    inVar: false,
  };
}

function makeMove(fen, m) {
  return {
    san: m.san, uci: m.lan, from: m.from, to: m.to, color: m.color, piece: m.piece,
    captured: m.captured || null, before: fen, after: m.after, clock: null,
  };
}

// ---------------------------------------------------------------- init

export function initReview() {
  board = new Board($('#board'), {
    onMove: onBoardMove,
    legalDests: (sq) => {
      const fen = fenForPiece(sq);
      if (drawReason(fen)) return []; // the game is over: a draw
      try { return new Chess(fen).moves({ square: sq, verbose: true }).map((m) => m.to); } catch { return []; }
    },
    turnColor: () => (threatQuestion() ? 'wb' : liveFen().split(' ')[1]),
  });
  graph = new EvalGraph($('#graph'), { onSelect: (i) => goto(i) });
  initViewer({
    evalPosition,
    buildReview,
    userColor: () => (R.game ? colorOf(R.game) : null),
    orientation: () => board.orientation,
    sendToBoard,
  });

  $$('.controls [data-nav]').forEach((b) => b.addEventListener('click', () => nav(b.dataset.nav)));
  $$('#toggles button').forEach((b) => {
    b.classList.toggle('on', !!S.settings.toggles[b.dataset.t]);
    b.addEventListener('click', () => {
      const t = b.dataset.t;
      S.settings.toggles[t] = !S.settings.toggles[t];
      b.classList.toggle('on', S.settings.toggles[t]);
      saveSettings();
      if (t === 'engine') { if (liveWanted()) startLive(); else stopLive(); }
      render();
    });
  });
  $$('#panelTabs button[data-tab]').forEach((b) => b.addEventListener('click', () => {
    showTab(b.dataset.tab);
    S.settings.panelTab = b.dataset.tab;
    saveSettings();
  }));
  for (const q of FADE_BOXES) { const b = $(q); if (b) b.addEventListener('scroll', () => updateFades(b), { passive: true }); }
  new ResizeObserver(() => updateFades()).observe($('.side-a'));
  if (S.settings.panelTab === 'depth' || S.settings.panelTab === 'explorer') showTab(S.settings.panelTab);
  // the header's "⋯" menu closes when you click elsewhere
  document.addEventListener('click', (e) => { const m = $('#gameHead details.more[open]'); if (m && !m.contains(e.target)) m.open = false; });

  document.addEventListener('keydown', (e) => {
    if ($('#view-analysis').classList.contains('hidden') || !R.game) return;
    if (e.target.closest && e.target.closest('input, textarea, select, dialog')) return;
    const k = e.key;
    if (k === 'ArrowLeft') nav('prev');
    else if (k === 'ArrowRight') nav('next');
    else if (k === 'ArrowUp' || k === 'Home') nav('start');
    else if (k === 'ArrowDown' || k === 'End') nav('end');
    else if (k === 'f' || k === 'F') nav('flip');
    else if (k === ' ') playBestMove();
    else if (k === 'Escape') exitVariation();
    else if ((k === 'Delete' || k === 'Backspace') && R.node) deleteLine();
    else return;
    e.preventDefault();
  });

  on('job-progress', ({ id, p }) => {
    if (R.game && R.game.id === id) {
      const bar = $('#analyzeBox .progress i');
      if (bar) bar.style.width = (p * 100).toFixed(0) + '%';
      const t = $('#analyzeBox .ptext');
      if (t) t.textContent = `${jobKind(id) === 'human' ? 'Adding the human-aware review' : 'Analyzing'}… ${(p * 100).toFixed(0)}%`;
    }
  });
  on('job', () => { if (R.game && (!R.game.analysis || isQueued(R.game.id) || $('#analyzeBox').childElementCount)) renderAnalyzeBox(); });
  on('game-updated', (g) => {
    if (R.game && R.game.id === g.id) {
      R.game = g;
      graph.setData(g, g.analysis);
      R.variation && reEvalVariation();
      render();
      if (g.analysis) toast('Game review ready', 'ok');
    }
  });
  if (S.settings.coords === false) document.body.classList.add('no-coords');
}

// ---------------------------------------------------------------- open

export function openGame(game, { ply, retry } = {}) {
  stopAutoplay();
  const same = R.game && R.game.id === game.id;
  R.game = game;
  if (!same) { R.vars = new Map(); nodeById.clear(); R.evalCache.clear(); }
  R.node = null; R.variation = null;
  R.retry = null;
  const col = colorOf(game);
  board.setOrientation(col === 'b' ? 'b' : 'w');
  R.ply = Math.max(0, Math.min(game.moves.length, ply != null ? ply : same ? R.ply : 0));
  graph.setData(game, game.analysis);
  if (retry != null) startRetry(retry);
  render({ animate: false });
  if (!game.analysis && game.moves.length && S.settings.autoAnalyze && game.source !== 'board' && !isQueued(game.id) && S.games.has(game.id)) {
    enqueue([game.id], { depth: S.settings.depth, front: true });
  } else if (game.analysis && game.analysis.positions && !hasHuman(game.analysis) && !isQueued(game.id) && S.games.has(game.id)) {
    // reviews made before the human-aware review get its data now (Maia + a few searches; the engine pass is kept)
    enqueue([game.id], { front: true, kind: 'human' });
  }
}

/**
 * Open a game in the Analysis tab at a position (ply), optionally with a line played from there
 * (ucis) attached as a variation — used by the Practice modes.
 */
export function openWithLine(game, ply, ucis = [], idx = null) {
  // moves that simply follow the game are walked along the main line; only the rest becomes a variation
  ucis = [...ucis];
  while (ucis.length && game.moves[ply] && game.moves[ply].uci === ucis[0]) { ply++; ucis.shift(); }
  openGame(game, { ply });
  if (ucis.length) {
    const moves = movesFrom(mainFen(ply), ucis);
    if (moves.length) {
      addLine(null, ply, moves, Math.max(1, Math.min(idx ?? moves.length, moves.length)));
      render({ animate: false });
      reEvalVariation();
    }
  }
  location.hash = '#/analysis';
}

export function openBoard(fen) {
  const g = {
    id: 'board-' + Date.now(), source: 'board', pgn: '', headers: {}, white: 'White', black: 'Black',
    whiteElo: null, blackElo: null, result: '*', date: Date.now(), timeControl: '', timeClass: 'unknown', url: '',
    event: 'Analysis board', startFen: fen || new Chess().fen(), moves: [], analysis: null,
  };
  openGame(g);
}

export const currentGame = () => R.game;

// ---------------------------------------------------------------- navigation

function goto(ply, { animate = true } = {}) {
  if (!R.game) return;
  R.think.ask = null;
  R.node = null; R.variation = null;
  if (R.retry && R.retry.state !== 'solved') R.retry = null;
  R.ply = Math.max(0, Math.min(R.game.moves.length, ply));
  render({ animate });
  soundFor(current());
}

function soundFor(c) {
  if (!c.move) return;
  playMoveSound(c.move);
}

function nav(what) {
  if (!R.game) return;
  if (what === 'flip') { board.flip(); render({ animate: false }); return; }
  if (what === 'play') { if (R.autoplay) stopAutoplay(); else startAutoplay(); return; }
  if (what !== 'play') stopAutoplay();
  if (R.retry && R.retry.state !== 'solved' && ['prev', 'next', 'start', 'end'].includes(what)) {
    toast('Finish the puzzle, or press “Back to game” to leave it');
    return;
  }
  if (R.node) {
    // in a variation: ← to the parent, → along this line (its first child), ↑ back to where it left the game
    const n = R.node;
    if (what === 'prev') setAt(n.parent ? { node: n.parent } : { node: null, base: n.base });
    else if (what === 'next') { if (n.children[0]) setAt({ node: n.children[0] }); }
    else if (what === 'start') setAt({ node: null, base: n.base });
    else if (what === 'end') { let x = n; while (x.children[0]) x = x.children[0]; setAt({ node: x }); }
    R.retry = null;
    render();
    if (what !== 'prev' || R.node) soundFor(current());
    return;
  }
  if (R.think.ask != null) {
    if (what === 'next' || what === 'end') { toast('Make your guess on the board, or press Skip'); return; }
    R.think.ask = null;
  }
  if (what === 'prev') goto(R.ply - 1);
  else if (what === 'next') { if (!thinkStop(R.ply)) goto(R.ply + 1); }
  else if (what === 'start') goto(0);
  else if (what === 'end') goto(R.game.moves.length);
}

function startAutoplay() {
  $('#playBtn').classList.add('on');
  R.autoplay = setInterval(() => {
    const atEnd = R.node ? !R.node.children[0] : R.ply >= R.game.moves.length;
    if (atEnd) { stopAutoplay(); return; }
    if (R.node) { setAt({ node: R.node.children[0] }); render(); soundFor(current()); } else if (thinkStop(R.ply)) stopAutoplay(); else goto(R.ply + 1);
  }, 1100);
}

function stopAutoplay() {
  if (R.autoplay) clearInterval(R.autoplay);
  R.autoplay = null;
  $('#playBtn')?.classList.remove('on');
}

function exitVariation() {
  if (R.retry) { R.retry = null; }
  if (!R.node) { render(); return; }
  setAt({ node: null, base: R.node.base });
  render();
}

// ---------------------------------------------------------------- moves on the board

/** Space (as on chess.com): play the engine's best move from the position on the board */
function bestUciHere() {
  const c = current();
  if (R.live && R.live.fen === c.fen && R.live.lines[0] && R.live.lines[0].pv[0]) return R.live.lines[0].pv[0];
  if (c.pos && c.pos.lines && c.pos.lines[0] && c.pos.lines[0].pv[0]) return c.pos.lines[0].pv[0];
  const a = R.game.analysis;
  if (!c.inVar && !R.variation && a && a.moves[R.ply] && a.moves[R.ply].bestUci) return a.moves[R.ply].bestUci; // move after this position
  return null;
}
function playBestMove() {
  if (R.retry || R.think.ask != null) return; // no spoilers while you're solving
  const u = bestUciHere();
  if (!u) { if (!terminalEval(current().fen)) { toast('No engine move for this position yet: wait a moment for the engine'); startLive(); } return; }
  onBoardMove(u.slice(0, 2), u.slice(2, 4), u[4]);
}

async function onBoardMove(from, to, promotion) {
  if (threatQuestion()) {
    if (fenForPiece(from) !== current().fen) return answerThinkThreat(from, to, promotion);
    // your own piece: skip the threat question and answer the move question directly
    R.think.stage = 'move';
    R.think.threatResult = { skipped: true };
  }
  const c = current();
  const chess = new Chess(c.fen);
  let m;
  try { m = chess.move({ from, to, promotion: promotion || 'q' }); } catch { render(); return; }
  const mv = makeMove(c.fen, m);
  soundFor({ move: mv });

  if (R.retry && !c.inVar && R.retry.state !== 'solved') { await checkRetry(mv); return; }
  if (R.think.ask != null && !c.inVar) { await answerThink(mv); return; }

  // into the tree: follows the game or an existing branch if the move is already there, else starts a new branch
  const before = R.node;
  const at = extend(R.node, R.node ? R.node.base : R.ply, [mv]);
  if (!at.node) { goto(at.base); return; }
  const isNew = !at.node.rev && !at.node.pos;
  setAt(at);
  R.retry = null;
  render();
  if (isNew || before !== at.node) reEvalVariation();
}

/** cached single-position evaluation (priority over batch jobs) */
export function evalPosition(fen, rootFen, moves, depth, { multipv = 2 } = {}) {
  const key = multipv === 2 ? fen : `${fen}|${multipv}`;
  const hit = R.evalCache.get(key);
  if (hit && hit.depth >= depth) return hit.promise;
  const term = terminalEval(fen);
  const promise = term
    ? Promise.resolve({ eval: term, lines: [], depth: 0 })
    : S.pool.analyse({ fen: rootFen, moves, depth, multipv }, { priority: true }).then((res) => {
      const turn = fen.split(' ')[1];
      const lines = res.lines.map((l) => ({ eval: fromEngine(l, turn), pv: l.pv.slice(0, 12), depth: l.depth }));
      const value = { eval: lines[0] ? lines[0].eval : { cp: 0 }, lines, depth: lines[0] ? lines[0].depth : 0 };
      R.evalCache.set(key, { depth, promise: Promise.resolve(value), value });
      return value;
    });
  R.evalCache.set(key, { depth, promise });
  return promise;
}

/** evaluate and review the line on the board; results are stored on its nodes, so each move keeps its badge */
async function reEvalVariation() {
  syncLine();
  const v = R.variation;
  if (!v || !v.moves.length) return;
  const token = ++R.evalToken;
  const base = v.base, g = R.game, a = g.analysis;
  const nodes = v.nodes.slice();
  const rootFen = g.startFen, mainUcis = g.moves.slice(0, base).map((m) => m.uci);
  const depth = Math.min(S.settings.depth, 16);
  const fens = [mainFen(base), ...nodes.map((x) => x.mv.after)];
  if (nodes[0].mv.before !== fens[0]) { console.error('variation is not anchored at its base position'); return; }
  try {
    const positions = await Promise.all(fens.map((fen, i) => {
      if (i === 0 && a) return a.positions[base];
      return evalPosition(fen, rootFen, mainUcis.concat(nodes.slice(0, i).map((x) => x.mv.uci)), depth);
    }));
    const mini = { startFen: fens[0], moves: nodes.map((x) => x.mv), timeControl: '', userColor: colorOf(g), youColor: youColorOf(g) };
    const rev = buildReview(mini, positions, depth, { offset: base });
    nodes.forEach((x, i) => { x.rev = rev.moves[i]; x.pos = rev.positions[i + 1]; });
    if (token !== R.evalToken) { renderMoves(); return; } // a newer line is being evaluated: just refresh the badges
    render({ animate: false });
  } catch (e) {
    if (e.message !== 'cancelled') console.error(e);
  }
}

/** play a list of UCI moves from the current position as a variation */
function playLine(fromFen, ucis, { base } = {}) {
  const moves = movesFrom(fromFen, ucis);
  if (!moves.length) return;
  // a branch from the position on the board (or from main-line ply `base`), showing its first move
  if (base != null) addLine(null, base, moves, 1);
  else addLine(R.node, R.node ? R.node.base : R.ply, moves, 1);
  R.retry = null;
  render();
  reEvalVariation();
}

// ---------------------------------------------------------------- retry / practice

function startRetry(k) {
  R.node = null; R.variation = null;
  R.ply = k;
  R.retry = { ply: k, state: 'waiting', tries: 0, hint: false };
}

async function checkRetry(mv) {
  const rt = R.retry, g = R.game, k = rt.ply;
  const a = g.analysis;
  const P = a.positions[k], r = a.moves[k];
  const color = g.moves[k].color;
  rt.tries++;
  // show the attempted move on the board while checking
  board.setPosition(mv.after);
  board.setLastMove({ from: mv.from, to: mv.to });
  board.setCircles([]);
  if (mv.uci === g.moves[k].uci) { rt.state = 'wrong'; rt.msg = 'That is the move played in the game — look for something better.'; return afterWrong(); }
  let ok = mv.uci === r.bestUci;
  if (!ok) {
    rt.state = 'checking';
    renderCoach();
    const line = P.lines.find((l) => l.pv[0] === mv.uci);
    let ev = line ? line.eval : null;
    if (!ev) {
      const pos = await evalPosition(mv.after, g.startFen, g.moves.slice(0, k).map((m) => m.uci).concat(mv.uci), 14);
      ev = pos.eval;
    }
    if (R.retry !== rt) return;
    const loss = winFor(P.lines[0] ? P.lines[0].eval : P.eval, color) - winFor(ev, color);
    ok = loss < 3;
    if (!ok) rt.msg = `${mv.san} isn't it (${formatEval(ev)}). Try again!`;
  }
  if (ok) {
    rt.state = 'solved';
    rt.found = mv;
    addLine(null, k, [mv]);
    render();
    reEvalVariation();
  } else afterWrong();
}

function afterWrong() {
  const rt = R.retry;
  rt.state = 'wrong';
  renderCoach();
  setTimeout(() => { if (R.retry === rt) { rt.state = 'waiting'; render(); } }, 900);
}

// ---------------------------------------------------------------- live engine

let liveRaf = 0;
/** the Explorer tab always shows the engine's best moves, so the engine runs while it's open even with the toggle off */
const explorerOpen = () => !$('#tab-explorer').classList.contains('hidden');
const liveWanted = () => S.settings.toggles.engine || explorerOpen();
function startLive() {
  if (!liveWanted() || !R.game) return;
  const fen = current().fen;
  if (R.live && R.live.fen === fen) return;
  R.live = { fen, lines: [], depth: 0, running: true };
  const me = R.live;
  if (terminalEval(fen) || drawReason(fen)) { me.running = false; renderEngineLines(); return; }
  S.live.start(fen, {
    multipv: 3, depth: 24,
    onInfo: (lines, depth) => {
      if (R.live !== me) return;
      me.lines = lines; me.depth = depth;
      if (!liveRaf) liveRaf = requestAnimationFrame(() => { liveRaf = 0; renderEngineLines(); renderArrows(); renderEvalBar(); });
    },
  }).then(() => { if (R.live === me) { me.running = false; renderEngineLines(); } });
}

function stopLive() { R.live = null; S.live && S.live.stop(); renderEngineLines(); }

/** the engine's best lines: the strip pinned above the Moves list, and the same one in the Explorer tab */
function renderEngineLines() {
  for (const box of [$('#engineLines'), $('#explorerEngine')]) engineLinesInto(box);
}

function engineLinesInto(box) {
  const on = box.id === 'explorerEngine' ? liveWanted() : S.settings.toggles.engine;
  box.classList.toggle('hidden', !on);
  if (!on) return;
  const L = R.live;
  const fen = current().fen;
  if (!L || L.fen !== fen) { box.innerHTML = '<div class="el-head"><span>Stockfish 19</span><span>starting…</span></div>'; return; }
  const turn = fen.split(' ')[1];
  const rows = L.lines.map((l) => {
    const e = fromEngine(l, turn);
    const sans = sanLine(fen, l.pv, 10);
    const w = winW(e) >= 50;
    return `<div class="engine-line" data-pv="${esc(l.pv.slice(0, 8).join(' '))}">
      <span class="ev ${w ? 'white' : 'black'}">${formatEval(e)}</span><span class="pv">${esc(numberedLine(fen, sans))}</span></div>`;
  }).join('');
  const done = terminalEval(fen) || drawReason(fen);
  box.innerHTML = `<div class="el-head"><span>Stockfish 19 · local</span><span>${done ? 'game over' : `depth ${L.depth}${L.running ? '' : ' ✓'}`}</span></div>${rows}`;
  $$('.engine-line', box).forEach((el) => el.addEventListener('click', () => playLine(fen, el.dataset.pv.split(' '))));
}

// ---------------------------------------------------------------- rendering

export function render({ animate = true } = {}) {
  if (!R.game) return;
  syncLine();
  const c = current();
  board.setPosition(threatQuestion() ? R.think.threat.nf : c.fen, { animate });
  const lm = c.move ? { from: c.move.from, to: c.move.to, cls: c.rev ? c.rev.cls : null } : null;
  board.setLastMove(lm);
  board.setBadge(c.move && c.rev ? { sq: c.move.to, cls: c.rev.cls } : null);
  const chess = new Chess(c.fen);
  board.setCheck(chess.inCheck() ? sqName(parseFen(c.fen).sq.findIndex((p) => p && p.t === 'k' && p.c === chess.turn())) : null);
  renderArrows();
  renderEvalBar();
  renderPlayers();
  renderHead();
  renderAnalyzeBox();
  renderCoach();
  if (R.think.ask == null && !R.retry) { tablebaseNote(c); gameOverNote(c); }
  // fetch the tablebase result for this position, then redraw the eval with it
  if (inTablebase(c.fen) && cached(c.fen) === undefined) {
    const fen = c.fen;
    probe(fen).then((res) => { if (res && current().fen === fen) { renderEvalBar(); renderCoach(); tablebaseNote(current()); gameOverNote(current()); } });
  }
  renderMoves();
  renderSummary();
  renderDepth();
  // a different move: its explanation and breakdown start at the top (the Summary keeps its place)
  const key = `${R.game.id}:${R.node ? 'n' + R.node.id : R.ply}`;
  if (key !== R.shownKey) { R.shownKey = key; $('#tab-review').scrollTop = 0; $('#tab-depth').scrollTop = 0; }
  // a think-first question is asked in the Review tab
  if (R.think.ask != null && $('#tab-review').classList.contains('hidden')) showTab('review');
  updateFades();
  $('#graph').classList.toggle('hidden', !R.game.analysis);
  $('#graph').classList.toggle('spoiler', R.think.ask != null);
  graph.setPly(R.variation ? R.variation.base : R.ply);
  if (liveWanted()) startLive(); else renderEngineLines();
  renderExplorer(c);
}

/** opening explorer / tablebase box under the moves (hidden while a puzzle or think-first question is open) */
function renderExplorer(c) {
  const box = $('#explorerBox');
  // a dot on the Explorer tab when it has something for this position
  const tab = $('#panelTabs [data-tab="explorer"]');
  const has = inTablebase(c.fen) || !!explorerMoves(c.fen);
  tab.classList.toggle('has-data', has);
  if (!has && !inTablebase(c.fen)) loadExplorer().then(() => { if (current().fen === c.fen) tab.classList.toggle('has-data', !!explorerMoves(c.fen)); });
  if ($('#tab-explorer').classList.contains('hidden')) return; // only fetched while the tab is open
  let why = null;
  if ((R.think.ask != null && !c.inVar) || (R.retry && R.retry.state !== 'solved')) why = 'Hidden while you look for the move.';
  else if (drawReason(c.fen)) why = `The game is over: draw by ${drawReason(c.fen)}.`;
  else if (new Chess(c.fen).isCheckmate()) why = 'Checkmate — the game is over.';
  stretchNote(why ? '' : c.rev && c.rev.difficulty);
  if (why) { box.innerHTML = `<div class="ex-empty muted">${esc(why)}</div>`; return; }
  const v = R.variation;
  const next = v ? v.moves[v.idx] : R.game.moves[R.ply];
  renderExplorerBox(box, c.fen, {
    played: next ? next.uci : null,
    onPlay: (uci) => onBoardMove(uci.slice(0, 2), uci.slice(2, 4), uci[4]),
  });
}

/** "a stretch at this level" for the better move, next to the Explorer's best lines; nothing when there's nothing to say */
function stretchNote(text) {
  const el = $('#explorerStretch');
  el.textContent = text || '';
  el.classList.toggle('hidden', !text);
}

/** say so in the coach box when the position is a finished draw (or mate) — no more moves can be played */
function gameOverNote(c) {
  const box = $('#coach');
  if (!box || box.querySelector('.over-row')) return;
  const why = drawReason(c.fen);
  const ch = new Chess(c.fen);
  if (!why && !ch.isCheckmate()) return;
  const el = document.createElement('div');
  el.className = 'tb-row over-row tb-draw';
  el.innerHTML = why ? `<b>Draw</b> by ${esc(why)} — the game is over here.` : `<b>Checkmate</b> — ${ch.turn() === 'w' ? 'Black' : 'White'} wins.`;
  box.insertBefore(el, box.querySelector('.coach-actions') || null);
}

/** add the tablebase's verdict on a move to the coach box (positions with ≤ 7 pieces) */
function tablebaseNote(c) {
  const m = c.move;
  if (!m || !inTablebase(m.before) || drawReason(c.fen)) return;
  const fen = c.fen;
  probe(m.before).then((res) => {
    const j = judgeWithTablebase(res, m.uci, m.san);
    if (!j || current().fen !== fen) return;
    const box = $('#coach');
    if (!box || box.querySelector('.tb-note')) return;
    const el = document.createElement('div');
    el.className = `tb-row tb-note tb-${j.drop ? 'loss' : j.after === 'win' ? 'win' : 'draw'}`;
    el.textContent = j.text;
    const actions = box.querySelector('.coach-actions');
    box.insertBefore(el, actions || null);
  });
}

function renderArrows() {
  const c = current();
  if (R.think.ask != null && !c.inVar) { board.setArrows([]); board.setOverlay(null); board.setCircles([]); return; }
  const t = S.settings.toggles;
  const arrows = [];
  const fromUci = (u, color, extra = {}) => u && arrows.push({ from: u.slice(0, 2), to: u.slice(2, 4), color, ...extra });
  const ov = positionOverlays(c.fen);
  const turn = c.fen.split(' ')[1];

  if (R.retry && !c.inVar) {
    // no spoilers while solving; the hint circles the piece to move
    const best = R.game.analysis.moves[R.retry.ply].bestUci;
    board.setCircles(R.retry.hint ? [{ sq: best.slice(0, 2), color: '#3fae5b' }] : []);
    const played = R.game.moves[R.retry.ply];
    board.setArrows([{ from: played.from, to: played.to, color: 'rgba(240,96,90,1)', opacity: 0.55, width: 0.12, dash: true }]);
    board.setOverlay(null);
    return;
  }
  board.setCircles([]);
  if (c.rev && c.move) {
    const cls = c.rev.cls;
    if (t.best && c.rev.bestUci && c.rev.bestUci !== c.move.uci && !['book', 'forced', 'brilliant', 'great', 'best'].includes(cls)) {
      fromUci(c.rev.bestUci, 'rgba(105,180,70,1)', { width: 0.17 });
    }
    if (t.threat && BAD.has(cls) && c.pos && c.pos.lines[0]) fromUci(c.pos.lines[0].pv[0], 'rgba(226,73,59,1)', { opacity: 0.75, width: 0.14 });
  }
  if (false) { // engine arrow removed: the best lines show as text in the engine strip / Explorer
    const live = R.live && R.live.fen === c.fen && R.live.lines[0] ? R.live.lines[0].pv[0] : null;
    const best = live || (c.pos && c.pos.lines[0] ? c.pos.lines[0].pv[0] : null);
    if (best && !arrows.some((a) => a.from + a.to === best.slice(0, 4))) fromUci(best, 'rgba(59,143,226,1)', { opacity: 0.8, width: 0.14 });
  }
  if (t.threat) {
    for (const h of ov.hanging) {
      if (h.color !== turn || h.by == null) continue;
      const a = { from: sqName(h.by), to: sqName(h.sq) };
      if (!arrows.some((x) => x.from === a.from && x.to === a.to)) arrows.push({ ...a, color: 'rgba(226,73,59,1)', opacity: 0.45, width: 0.1 });
    }
  }
  board.setArrows(arrows);
  const named = (xs) => xs.map((h) => ({ ...h, sq: sqName(h.sq) }));
  board.setOverlay({
    loose: t.loose ? named(ov.loose) : [],
    hanging: t.hanging ? named(ov.hanging) : [],
    pins: t.pins ? ov.pins.map((p) => ({ ...p, pinned: sqName(p.pinned), pinner: sqName(p.pinner), target: sqName(p.target) })) : [],
    harassed: t.attacked ? named(ov.harassed.filter((h) => !ov.hanging.some((x) => x.sq === h.sq))) : [],
  });
}

function currentEval() {
  const c = current();
  const known = knownEval(c.fen);
  if (known) return known;
  if (R.live && R.live.fen === c.fen && R.live.lines[0] && S.settings.toggles.engine && (!c.pos || R.live.depth > (c.pos.depth || 0))) {
    return fromEngine(R.live.lines[0], c.fen.split(' ')[1]);
  }
  if (c.pos) return c.pos.eval;
  const t = terminalEval(c.fen);
  return t || null;
}

function renderEvalBar() {
  const bar = $('#evalBar');
  const e = R.think.ask != null && !current().inVar ? null : currentEval();
  const flipped = board.orientation === 'b';
  bar.classList.toggle('flipped', flipped);
  const w = e ? winW(e) : 50;
  // squash a little so a +1 still looks visible but never fills completely — except a forced mate or a
  // tablebase-decided result, which fill the bar all the way
  const decided = e && ((e.mate !== undefined && !(e.mate === 0 && !e.winner)) || e.decided);
  const pct = !e ? 50 : decided ? (w >= 50 ? 100 : 0) : 5 + w * 0.9;
  $('.evalbar-fill', bar).style.height = pct + '%';
  const lab = $('.evalbar-label', bar);
  lab.textContent = e ? formatEval(e, { short: true }).replace('+', '') : '';
  const whiteAhead = w >= 50;
  // label sits on the side that is ahead
  const atBottom = whiteAhead !== flipped;
  lab.className = 'evalbar-label ' + (atBottom ? 'bottom' : 'top');
  lab.style.color = whiteAhead ? '#333' : '#eee';
}

const START_COUNTS = { p: 8, n: 2, b: 2, r: 2, q: 1 };
function pieceCounts(fen) {
  const cnt = { w: { p: 0, n: 0, b: 0, r: 0, q: 0 }, b: { p: 0, n: 0, b: 0, r: 0, q: 0 } };
  for (const p of parseFen(fen).sq) if (p && p.t !== 'k') cnt[p.c][p.t]++;
  return cnt;
}

/** pieces captured since the game's start position (so set-up positions don't show everything as taken) */
export function capturedBy(fen, startFen) {
  const cnt = pieceCounts(fen);
  const start = startFen ? pieceCounts(startFen) : null;
  const out = { w: [], b: [] }, mat = { w: 0, b: 0 };
  const V = { p: 1, n: 3, b: 3, r: 5, q: 9 };
  for (const c of ['w', 'b']) for (const t of 'qrbnp') {
    mat[c] += cnt[c][t] * V[t];
    const missing = Math.max(0, (start ? start[c][t] : START_COUNTS[t]) - cnt[c][t]);
    for (let i = 0; i < missing; i++) out[c === 'w' ? 'b' : 'w'].push(c + t);
  }
  return { caps: out, diff: mat.w - mat.b };
}

function clockAt(color) {
  const g = R.game;
  const upto = R.variation ? R.variation.base : R.ply;
  for (let i = upto - 1; i >= 0; i--) if (g.moves[i].color === color && g.moves[i].clock != null) return g.moves[i].clock;
  const base = +((g.timeControl || '').split('+')[0]);
  return g.moves.some((m) => m.clock != null) && base ? base : null;
}

function renderPlayers() {
  const g = R.game, a = g.analysis;
  const c = current();
  const { caps, diff } = capturedBy(c.fen, R.game.startFen);
  const turn = c.fen.split(' ')[1];
  const bar = (color) => {
    const name = color === 'w' ? g.white : g.black;
    const elo = color === 'w' ? g.whiteElo : g.blackElo;
    const acc = a && a.summary[color].accuracy;
    const clk = clockAt(color);
    const d = color === 'w' ? diff : -diff;
    const main = colorOf(g) === color;
    return `<span class="pc ${color}"></span><span class="name ${main ? 'main' : 'other'}">${esc(name)}</span>${isMe(name) ? '<span class="you">(you)</span>' : ''}${elo ? `<span class="rating">(${elo})</span>` : ''}
      ${acc != null ? `<span class="acc-pill" style="color:${accColor(acc)}">${acc.toFixed(1)}%</span>` : ''}
      <span class="caps">${caps[color].map((p) => `<svg viewBox="0 0 40 40"><use href="assets/pieces.svg#${p}"></use></svg>`).join('')}${d > 0 ? `<span>+${d}</span>` : ''}</span>
      ${clk != null ? `<span class="clock ${turn === color && !c.inVar ? 'active' : ''}">${fmtClock(clk)}</span>` : ''}`;
  };
  const bottom = board.orientation;
  $('#bottomPlayer').innerHTML = bar(bottom);
  $('#topPlayer').innerHTML = bar(bottom === 'w' ? 'b' : 'w');
}

function renderHead() {
  const g = R.game;
  const head = $('#gameHead');
  const isBoard = g.source === 'board' || g.source === 'fen';
  const op = g.analysis && g.analysis.summary.opening ? g.analysis.summary.opening : identifyOpening([g.startFen, ...g.moves.map((m) => m.after)]);
  const me = colorOf(g);
  const res = g.result === '1-0' ? '1–0' : g.result === '0-1' ? '0–1' : g.result === '1/2-1/2' ? '½–½' : '';
  // two lines: players, result and the buttons; then the details
  head.innerHTML = `<div class="head-row">
    <div class="vs">${isBoard && !g.moves.length ? 'Analysis board' : `<span class="pc w"></span>${esc(g.white)}${g.whiteElo ? ` <span class="muted">(${g.whiteElo})</span>` : ''}
      <span class="muted">vs</span> <span class="pc b"></span>${esc(g.black)}${g.blackElo ? ` <span class="muted">(${g.blackElo})</span>` : ''}
      ${res ? `<span class="res ${me ? (g.result === '1/2-1/2' ? 'draw' : (g.result === '1-0') === (me === 'w') ? 'win' : 'loss') : 'draw'}">${res}</span>` : ''}`}</div>
    <div class="head-actions">
      ${g.analysis && colorOf(g) ? `<button class="btn ${R.think.on ? 'primary' : ''}" data-a="think" title="Pause at your key moments and guess the move before seeing the verdict">Think first: ${R.think.on ? 'on' : 'off'}</button>` : ''}
      ${R.variation && R.variation.moves.length ? '<button class="btn" data-a="savevar">Save line as new game</button>' : ''}
      <details class="more"><summary class="btn" title="Save, copy, re-analyze">⋯</summary><div class="menu">
        ${g.moves.length && S.games.has(g.id) ? `<button data-a="reanalyze">${g.analysis ? `Re-analyze deeper (depth ${Math.min(24, Math.max(S.settings.depth, (g.analysis.depth || 12) + 4))})` : 'Analyze'}</button>` : ''}
        ${g.moves.length ? '<button data-a="pgn">Save PGN file</button>' : ''}
        ${g.analysis ? '<button data-a="json">Save analysis file</button>' : ''}
        ${g.moves.length ? '<button data-a="copypgn">Copy PGN</button>' : ''}
        <button data-a="copyfen">Copy FEN of this position</button>
      </div></details>
    </div></div>
    <div class="meta">
      ${g.moves.length ? `<span>${fmtDate(g.date, true)}</span>` : ''}
      ${g.timeClass !== 'unknown' ? `<span class="tc">${TC_ICON[g.timeClass] || ''} ${esc(g.timeControl ? fmtTc(g.timeControl) : g.timeClass)}</span>` : ''}
      ${op ? `<span title="${esc(op.eco)}">${esc(op.name)}</span>` : ''}
      ${g.termination ? `<span>${esc(g.termination)}</span>` : ''}
      ${g.url ? `<a href="${esc(g.url)}" target="_blank" rel="noopener">View on ${g.source === 'lichess' ? 'lichess' : 'chess.com'} ↗</a>` : ''}
    </div>`;
  $$('[data-a]', head).forEach((b) => b.addEventListener('click', () => { const m = b.closest('details'); if (m) m.open = false; headAction(b.dataset.a); }));
}

async function headAction(a) {
  const g = R.game;
  if (a === 'think') {
    R.think.on = !R.think.on;
    R.think.ask = null;
    if (R.think.gameId !== g.id) { R.think.answers = new Map(); R.think.gameId = g.id; }
    if (R.think.on) {
      toast('Think first is on: step forward with → and the review will stop at your key moments');
      if (thinkMoments().length && R.ply > thinkMoments()[0]) goto(0);
    }
    render();
    return;
  }
  if (a === 'reanalyze') {
    const depth = g.analysis ? Math.min(24, Math.max(S.settings.depth, (g.analysis.depth || 12) + 4)) : S.settings.depth;
    enqueue([g.id], { depth, front: true });
    if (g.analysis) toast(`Re-analyzing at depth ${depth}…`);
    renderAnalyzeBox(true);
  } else if (a === 'pgn') {
    await saveFile(gameFileBase(g) + '.pgn', annotatedPgn(g), 'application/x-chess-pgn');
  } else if (a === 'json') {
    await saveFile(gameFileBase(g) + '.analysis.json', JSON.stringify({ format: 'chess-analyzer', version: 1, games: [g] }), 'application/json');
  } else if (a === 'copyfen') {
    await navigator.clipboard.writeText(current().fen); toast('FEN copied', 'ok');
  } else if (a === 'copypgn') {
    await navigator.clipboard.writeText(annotatedPgn(g)); toast('PGN copied', 'ok');
  } else if (a === 'savevar') {
    const v = R.variation;
    const chess = new Chess(g.startFen);
    const moves = g.moves.slice(0, v.base).concat(v.moves);
    for (const m of moves) chess.move(m.san);
    const { gameFromPgn } = await import('./games.js');
    chess.setHeader('Event', 'Analysis line');
    chess.setHeader('White', g.white); chess.setHeader('Black', g.black);
    const ng = gameFromPgn(chess.pgn(), { source: 'board', date: Date.now() });
    S.games.set(ng.id, ng);
    await Store.putGame(ng);
    emit('games-changed');
    toast('Saved to your library', 'ok');
    location.hash = '#/game/' + encodeURIComponent(ng.id);
  }
}

function renderAnalyzeBox(force) {
  const g = R.game, box = $('#analyzeBox');
  if (!g.moves.length || (g.analysis && !force && !isQueued(g.id))) { box.innerHTML = ''; return; }
  const js = jobState();
  if (isQueued(g.id) && jobKind(g.id) === 'human') {
    const p = js.running && js.running.id === g.id ? js.running.progress : 0;
    box.innerHTML = `<div class="analyze-cta slim"><div class="ptext muted small" title="Maia (a network trained on human games) checks which moves players at each side's rating would actually find, so engine-only lines stop counting as mistakes.">Adding the human-aware review… ${(p * 100).toFixed(0)}%</div>
      <div class="progress"><i style="width:${(p * 100).toFixed(0)}%"></i></div></div>`;
    return;
  }
  if (isQueued(g.id)) {
    const p = js.running && js.running.id === g.id ? js.running.progress : 0;
    const waiting = !(js.running && js.running.id === g.id);
    box.innerHTML = `<div class="analyze-cta"><div class="ptext muted small">${waiting ? 'Waiting for the engine…' : `Analyzing… ${(p * 100).toFixed(0)}%`}</div>
      <div class="progress"><i style="width:${(p * 100).toFixed(0)}%"></i></div></div>`;
    return;
  }
  if (!S.games.has(g.id)) { box.innerHTML = ''; return; }
  box.innerHTML = `<div class="analyze-cta">
      <button class="btn primary big" id="analyzeNow">Analyze game</button>
      <div class="muted small">Stockfish runs on your computer · depth ${S.settings.depth} · ${S.pool.size} threads</div></div>`;
  $('#analyzeNow').onclick = () => { enqueue([g.id], { depth: S.settings.depth, front: true }); renderAnalyzeBox(); };
}

function evChip(e) {
  if (!e) return '';
  return `<span class="ev ${winW(e) >= 50 ? 'white' : 'black'}">${formatEval(e)}</span>`;
}

function boldSan(text) {
  // bold anything that looks like a move or line so explanations scan easily
  return esc(text).replace(/(\d+\.(?:\.\.)?\s?)?\b([KQRBN]?[a-h]?[1-8]?x?[a-h][1-8](?:=[QRBN])?[+#]?|O-O(?:-O)?[+#]?)(?=[\s,.:;)!?—]|$)/g, (m) => `<b>${m}</b>`);
}

function renderCoach() {
  const box = $('#coach');
  const g = R.game, a = g.analysis;
  const c = current();
  const rt = R.retry;
  if (R.think.ask != null && !c.inVar) return renderThinkCard(box);

  if (rt && !c.inVar || (rt && rt.state === 'solved')) {
    const k = rt.ply, m = g.moves[k], r = a.moves[k];
    const side = m.color === 'w' ? 'White' : 'Black';
    let body = '';
    if (rt.state === 'solved') {
      const found = rt.found;
      body = `<div class="result-ok">✓ Correct — ${esc(found.san)}${found.uci === r.bestUci ? ' is the best move!' : ' works too!'}</div>
        <div class="coach-text" style="margin-top:6px">In the game, ${esc(m.san)} was ${CLASSES[r.cls].label.toLowerCase() === 'miss' ? 'a miss' : `a${/^[aeiou]/i.test(CLASSES[r.cls].label) ? 'n' : ''} ${CLASSES[r.cls].label.toLowerCase()}`}. ${renderComment(r.comment.replace(/^.*?\.\s/, ''), boldSan)}</div>`;
    } else if (rt.state === 'wrong') {
      body = `<div class="result-bad">✕ ${esc(rt.msg || 'Not quite — try again.')}</div>`;
    } else if (rt.state === 'checking') {
      body = '<div class="muted">Checking your move…</div>';
    } else {
      body = `<div class="coach-text">In the game, ${side} played <b>${esc(m.san)}</b> here ${badgeSvg(r.cls, 16)} — find a better move for ${side}.</div>`;
    }
    box.innerHTML = `<div class="coach-top">${badgeSvg('great', 22)}<span class="label">Find it yourself</span></div>${body}
      <div class="coach-actions">
        ${rt.state !== 'solved' ? `<button class="btn" data-c="hint">${rt.hint ? 'Hide hint' : 'Hint'}</button><button class="btn" data-c="solution">Show solution</button>` : ''}
        <button class="btn" data-c="exitretry">Back to game</button>
      </div>`;
    bindCoach(box);
    return;
  }

  if (c.inVar) {
    const r = c.rev;
    const m = c.move;
    box.innerHTML = `<div class="coach-top">${r ? badgeSvg(r.cls, 22) : ''}<span class="label" style="color:${r ? CLASSES[r.cls].color : 'inherit'}">${r ? clsPhrase(m.san, r.cls) : esc(m.san)}</span>${evChip(knownEval(c.fen) || (c.pos && c.pos.eval))}</div>
      <div class="coach-text">${r ? renderComment(r.comment, boldSan) : '<span class="muted">Evaluating your move…</span>'}</div>
      <div class="coach-actions"><button class="btn" data-c="exitvar">← Back to game</button><button class="btn ghost" data-c="delline" title="Delete this line (from where it branched) and go back to the line it came from — Delete / Backspace">✕ Delete line</button>${r && BAD.has(r.cls) && r.bestLine && r.bestLine.length ? '<button class="btn" data-c="varbest">See the better move</button>' : ''}</div>`;
    bindCoach(box);
    return;
  }

  if (!c.move) {
    if (a) {
      const s = a.summary;
      box.innerHTML = `<div class="coach-top">${badgeSvg('best', 22)}<span class="label">Game review</span></div>
        <div class="coach-text">${s.opening ? `${esc(s.opening.name)}. ` : ''}The summary of the game is below. Step through the moves with ← → (each move's explanation takes its place) or jump straight to the key moments.</div>
        <div class="coach-actions"><button class="btn primary" data-c="nextkey">First key moment ▶</button></div>`;
    } else if (!g.moves.length) {
      box.innerHTML = `<div class="coach-top"><span class="label">Analysis board</span></div>
        <div class="coach-text">Make moves on the board — each one gets evaluated and explained. Turn on <b>Engine</b> below the board for live lines.</div>`;
    } else {
      box.innerHTML = '<div class="coach-text muted">Start position. Analyze the game to get move-by-move feedback.</div>';
    }
    bindCoach(box);
    return;
  }

  const m = c.move, r = c.rev;
  const num = moveNumberLabel(R.ply - 1);
  if (!r) {
    box.innerHTML = `<div class="coach-top"><span class="label">${num} ${esc(m.san)}</span></div><div class="coach-text muted">No analysis yet.</div>`;
    return;
  }
  const label = clsPhrase(m.san, r.cls);
  const key = g.id + ':' + (R.ply - 1);
  const ai = R.ai.get(key);
  const canRetry = BAD.has(r.cls) && r.bestUci;
  box.innerHTML = `<div class="coach-top">${badgeSvg(r.cls, 24)}<span class="label" style="color:${CLASSES[r.cls].color}">${label}</span>${evChip(knownEval(c.fen) || (c.pos && c.pos.eval))}</div>
    <div class="coach-text">${renderComment(r.comment, boldSan)}</div>
    ${r.hard ? hardNote(r) : ''}
    ${linesBlock(r)}
    ${humanBox(R.ply - 1)}
    ${r.timeSpent != null ? `<div class="muted small" style="margin-top:4px">Time spent: ${fmtSpent(r.timeSpent)}</div>` : ''}
    ${(() => { const th = R.think.gameId === g.id ? R.think.answers.get(R.ply - 1) : null; return th ? `<div class="think-note">${badgeSvg(th.cls, 15)} Your think-first pick was <b>${esc(th.san)}</b> — ${CLASSES[th.cls].label.toLowerCase()}.</div>` : ''; })()}
    ${ai ? `<div class="ai"><div class="ai-h">AI coach · ${esc(S.settings.model)}</div>${esc(ai.text || '…')}</div>` : ''}
    <div class="coach-actions">
      ${r.bestLine && r.bestLine.length && r.bestUci !== m.uci ? `<button class="btn" data-c="best" title="Open the engine's better move and its follow-up on a mini board">${BAD.has(r.cls) ? 'See the better move' : 'See the best move'}</button>` : ''}
      ${BAD.has(r.cls) && c.pos && c.pos.lines[0] ? `<button class="btn" data-c="refute" title="How the opponent can punish ${esc(m.san)}">Why it's bad</button>` : ''}
      ${canRetry ? '<button class="btn" data-c="retry" title="Go back and try to find the better move yourself">Find it yourself</button>' : ''}
      <button class="btn" data-c="nextkey">Next key moment ▶</button>
      ${S.ollamaModels && S.ollamaModels.length && S.settings.model ? '<button class="btn" data-c="ai">Ask AI</button>' : ''}
    </div>`;
  bindCoach(box);
}

const ENGINE_ICON = '<svg class="eng-ico" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><rect x="3.5" y="3.5" width="9" height="9" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.4"/><rect x="6.3" y="6.3" width="3.4" height="3.4" rx=".6" fill="currentColor"/><path d="M6 1.5v2M10 1.5v2M6 12.5v2M10 12.5v2M1.5 6h2M1.5 10h2M12.5 6h2M12.5 10h2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>';

/** "the engine alone would call this a mistake" note */
function hardNote(r) {
  const e = CLASSES[r.hard.ecls];
  const why = r.hard.why === 'refutation' ? 'its refutation' : 'the better move';
  const std = r.hard.mode === 'relative'
    ? `${why} is something players at this level rarely find (Maia at the players' ratings), so it counts for less`
    : `${why} needs a move even ${REF_ELO}-rated players play less than 1 time in 100 (Maia), so that part doesn't count`;
  return `<div class="hard-note">${ENGINE_ICON}<span>A pure engine review calls this <b style="color:${e.color}">${e.label.toLowerCase() === 'miss' ? 'a miss' : `a${/^[aeiou]/i.test(e.label) ? 'n' : ''} ${e.label.toLowerCase()}`}</b>, but ${std}.</span></div>`;
}

const LINE_KIND = { best: 'k-best', reply: 'k-reply', threat: 'k-threat', likely: 'k-likely', alt: 'k-likely', engine: 'k-engine' };

/**
 * The engine lines behind an explanation. Each shows only as far as it matters (to where it wins its material or
 * mates) and opens on the mini board at that point; the rest of the engine line is still there to step through.
 */
function linesBlock(r) {
  if (!r.lines || !r.lines.length) return '';
  return `<div class="cl-lines">${r.lines.map((l) => {
    const n = l.show || Math.min(6, l.ucis.length);
    const sans = sanLine(l.fen, l.ucis, n);
    const text = numberedLine(l.fen, sans);
    return `<a class="cl-line line-link ${LINE_KIND[l.kind] || ''}" href="#" data-fen="${esc(l.fen)}" data-uci="${esc(l.ucis.join(' '))}" data-idx="${n}" data-title="${esc(l.label)}: ${esc(sans[0] || '')}" title="Play through this line on a mini board">
      <span class="cl-h"><span class="cl-k">${esc(l.label)}</span>${l.note ? `<span class="cl-note">${esc(l.note)}</span>` : ''}</span><span class="cl-pv">${esc(text)}</span></a>`;
  }).join('')}</div>`;
}

/** what players at the mover's rating play in the position before move k (Maia), with the game move and the best marked */
function humanBox(k) {
  const g = R.game, a = g.analysis;
  const P = a && a.positions[k];
  if (!P || !P.h || !P.h.p) return '';
  const m = g.moves[k], r = a.moves[k];
  const entries = Object.entries(P.h.p).sort((x, y) => y[1] - x[1]);
  const shown = entries.slice(0, 4);
  for (const u of [m.uci, r.bestUci]) if (u && !shown.some((e) => e[0] === u) && P.h.p[u] != null) shown.push([u, P.h.p[u]]);
  const rating = +(m.color === 'w' ? g.whiteElo : g.blackElo) || 0;
  const who = rating ? `Players around ${Math.round(rating / 50) * 50}` : 'Players at this level';
  const rows = shown.map(([u, p]) => {
    const tags = [u === m.uci ? 'played' : '', u === r.bestUci ? 'engine' : ''].filter(Boolean);
    return `<div class="hm-row ${tags.join(' ')}"><span class="hm-san">${esc(sanLine(m.before, [u], 1)[0] || u)}</span>
      <span class="hm-bar"><i style="width:${Math.max(1.5, p * 100).toFixed(1)}%"></i></span><span class="hm-p">${p < 0.01 ? '<1' : Math.round(p * 100)}%</span>
      <span class="hm-tag">${tags.map((t) => (t === 'played' ? 'played' : 'engine ★')).join(' · ')}</span></div>`;
  }).join('');
  // for comparison, how often strong players play the engine's move and the game move (when it was looked at)
  const ref = (P.h.x && P.h.x.ref && P.h.x.ref.p) || P.h.r;
  const rp = (u) => (ref && ref[u] != null ? ref[u] : null);
  const fmt = (p) => (p < 0.01 ? '<1%' : `${Math.round(p * 100)}%`);
  const strong = ref ? `<div class="hm-ref muted small">${REF_ELO}-rated players: ${r.bestUci && r.bestUci !== m.uci && rp(r.bestUci) != null ? `<b>${esc(sanLine(m.before, [r.bestUci], 1)[0] || '')}</b> ${fmt(rp(r.bestUci))} · ` : ''}<b>${esc(m.san)}</b> ${rp(m.uci) != null ? fmt(rp(m.uci)) : '<1%'}</div>` : '';
  const open = S.settings.humanBoxOpen !== false;
  return `<details class="hm-box" ${open ? 'open' : ''}><summary>${esc(who)} would play… <span class="muted">(Maia)</span></summary><div class="hm-grid">${rows}</div>${strong}</details>`;
}

function clsPhrase(san, cls) {
  const p = { brilliant: 'brilliant', great: 'a great move', best: 'best', excellent: 'excellent', good: 'good', book: 'a book move',
    inaccuracy: 'an inaccuracy', mistake: 'a mistake', miss: 'a miss', blunder: 'a blunder', forced: 'forced' }[cls];
  return `${esc(san)} is ${p}`;
}

// ---------------------------------------------------------------- think-first review

const THINK_CLS = new Set(['inaccuracy', 'mistake', 'blunder', 'miss', 'great', 'brilliant']);

/** indices of your moves worth stopping at */
function thinkMoments() {
  const g = R.game, a = g && g.analysis, me = g && colorOf(g);
  if (!a || !me) return [];
  return a.moves.map((r, i) => (g.moves[i].color === me && THINK_CLS.has(r.cls) ? i : -1)).filter((i) => i >= 0);
}

/** about to play move k: should we stop and ask? */
function thinkStop(k) {
  if (!R.think.on || R.think.gameId !== R.game.id || R.variation) return false;
  if (k >= R.game.moves.length || R.think.answers.has(k) || !thinkMoments().includes(k)) return false;
  R.think.ask = k;
  R.ply = k;
  // if the opponent's last move threatens something real, first ask what it is
  const P = R.game.analysis.positions[k], m = R.game.moves[k];
  const thr = P.h && P.h.x && P.h.x.thr;
  const t = thr && !new Chess(m.before).inCheck() ? threatSummary(m.before, thr, P.eval) : null;
  R.think.threat = t && t.significant ? t : null;
  R.think.stage = R.think.threat ? 'threat' : 'move';
  R.think.threatResult = null;
  render();
  return true;
}

const other = (c) => (c === 'w' ? 'Black' : 'White');
const flipFen = (fen) => { const p = fen.split(' '); p[1] = p[1] === 'w' ? 'b' : 'w'; p[3] = '-'; return p.join(' '); };

/** think first: you played the opponent's side to show their threat */
async function answerThinkThreat(from, to, promotion) {
  const t = R.think.threat, k = R.think.ask;
  let m;
  try { m = new Chess(t.nf).move({ from, to, promotion: promotion || 'q' }); } catch { render(); return; }
  soundFor({ move: makeMove(t.nf, m) });
  board.setPosition(m.after);
  board.setLastMove({ from: m.from, to: m.to });
  let ok = m.lan === t.uci;
  if (!ok) {
    const st = $('#coach .think-status');
    if (st) st.textContent = 'Checking…';
    const them = t.nf.split(' ')[1];
    try { const pos = await evalPosition(m.after, t.nf, [m.lan], 12); ok = winFor(pos.eval, them) >= winFor(t.eval, them) - 8; } catch { /* engine busy */ }
  }
  if (R.think.ask !== k) return;
  recordThreat(ok, m.san);
}

function recordThreat(ok, san) {
  R.think.threatResult = { ok, san };
  const sc = R.think.threatScore || (R.think.threatScore = { ok: 0, n: 0 });
  sc.n++;
  if (ok) sc.ok++;
  R.think.stage = 'move';
  render();
}

async function answerThink(mv) {
  const g = R.game, a = g.analysis, k = R.think.ask;
  const P = a.positions[k];
  board.setPosition(mv.after);
  board.setLastMove({ from: mv.from, to: mv.to });
  $('#coach .think-status').textContent = 'Checking your move…';
  let Q;
  if (mv.uci === g.moves[k].uci) Q = a.positions[k + 1];
  else Q = await evalPosition(mv.after, g.startFen, g.moves.slice(0, k).map((m) => m.uci).concat(mv.uci), Math.min(S.settings.depth, 16));
  if (R.think.ask !== k) return;
  const j = judgeMove(g.moves[k].before, mv.uci, P, Q, { userColor: colorOf(g) });
  const res = { k, san: mv.san, uci: mv.uci, from: mv.from, to: mv.to, after: mv.after, cls: j.cls, comment: j.comment, sameAsGame: mv.uci === g.moves[k].uci, isBest: mv.uci === a.moves[k].bestUci };
  R.think.answers.set(k, res);
  R.think.ask = null;
  R.think.show = k;
  // show your move on the board with its verdict, before continuing with the game
  render();
  board.setPosition(mv.after);
  board.setLastMove({ from: mv.from, to: mv.to, cls: j.cls });
  board.setBadge({ sq: mv.to, cls: j.cls });
  renderThinkCard($('#coach'), res, true);
}

const GOODISH = new Set(['brilliant', 'great', 'best', 'excellent', 'good', 'book', 'forced']);

function renderThinkCard(box, res, fresh) {
  const g = R.game, a = g.analysis;
  const answers = [...R.think.answers.values()];
  const score = `${answers.filter((x) => GOODISH.has(x.cls)).length} / ${answers.length} good`;
  const total = thinkMoments().length;
  const ts = R.think.threatScore;
  const tScore = ts && ts.n ? ` · threats ${ts.ok}/${ts.n}` : '';
  if (!res) {
    const k = R.think.ask;
    const side = g.moves[k].color === 'w' ? 'White' : 'Black', other = side === 'White' ? 'Black' : 'White';
    const prev = k > 0 ? g.moves[k - 1] : null;
    if (R.think.stage === 'threat') {
      box.innerHTML = `<div class="coach-top">${badgeSvg('great', 22)}<span class="label">First: what does ${other} threaten?</span><span class="ev muted small">${score}${tScore}</span></div>
        <div class="coach-text">${prev ? `${other} just played <b>${moveNumberLabel(k - 1)}${esc(prev.san)}</b>. ` : ''}Before you choose a move, show ${other}'s most dangerous threat — <b>move one of ${other}'s pieces</b> to play it. <span class="muted">(Or just play your own move to skip this.)</span></div>
        <div class="think-status muted small" style="margin-top:6px"></div>
        <div class="coach-actions"><button class="btn" data-t="nothreat">I don't see one</button><button class="btn ghost" data-t="skip">Skip ▶</button><button class="btn ghost" data-t="off">Turn off think first</button></div>`;
    } else {
      const tr = R.think.threatResult, t = R.think.threat;
      const told = tr && t ? `<div class="${tr.ok ? 'result-ok' : 'result-bad'}" style="margin-bottom:6px">${tr.ok ? '✓ Right' : tr.san ? `✕ Not ${esc(tr.san)}` : '✕ There was one'} — the threat is ${renderComment(t.ref, boldSan)} (${esc(t.what)}).</div>` : '';
      box.innerHTML = `<div class="coach-top">${badgeSvg('great', 22)}<span class="label">Your move — what would you play?</span><span class="ev muted small">${score}${tScore}${total ? ` · ${answers.length + 1} of ${total}` : ''}</span></div>
        ${told}<div class="coach-text">${t ? `Now play your move for <b>${side}</b> — one that deals with it.` : `This is one of the key moments of the game. Play the move you think is best for <b>${side}</b> on the board.`}</div>
        <div class="think-status muted small" style="margin-top:6px"></div>
        <div class="coach-actions"><button class="btn ghost" data-t="skip">Skip ▶</button><button class="btn ghost" data-t="off">Turn off think first</button></div>`;
    }
  } else {
    const k = res.k, gm = g.moves[k], r = a.moves[k];
    const verdict = res.sameAsGame ? 'You chose the same move as in the game.' : res.isBest ? 'That is the engine\'s top choice!' : GOODISH.has(res.cls) && !GOODISH.has(r.cls) ? 'Better than what you played in the game!' : '';
    box.innerHTML = `<div class="coach-top">${badgeSvg(res.cls, 24)}<span class="label" style="color:${CLASSES[res.cls].color}">Your pick: ${esc(res.san)} — ${CLASSES[res.cls].label}</span><span class="ev muted small">${score}</span></div>
      <div class="coach-text">${verdict ? `<b>${verdict}</b> ` : ''}${renderComment(res.comment.replace(/^.*?\.\s/, ''), boldSan)}</div>
      ${R.think.threat && R.think.threatResult && R.think.threatResult.skipped && R.think.threat.nf === flipFen(g.moves[k].before) ? `<div class="coach-text" style="margin-top:6px">${other(g.moves[k].color)}'s threat was ${renderComment(R.think.threat.ref, boldSan)} (${esc(R.think.threat.what)}).</div>` : ''}
      ${res.sameAsGame ? '' : `<div class="coach-text" style="margin-top:6px">In the game: <b>${esc(gm.san)}</b> ${badgeSvg(r.cls, 15)} ${CLASSES[r.cls].label}${r.bestSan && r.bestUci !== gm.uci && r.bestUci !== res.uci ? ` · engine's best: <b>${esc(r.bestSan)}</b>` : ''}</div>`}
      <div class="coach-actions">${fresh ? '<button class="btn primary" data-t="continue">Continue with the game ▶</button>' : ''}${r.bestLine && r.bestLine.length ? '<button class="btn" data-t="best">See the best move</button>' : ''}</div>`;
  }
  bindCoach(box);
  $$('[data-t]', box).forEach((b) => b.addEventListener('click', () => {
    const t = b.dataset.t;
    if (t === 'skip') { const k = R.think.ask; R.think.ask = null; R.think.stage = null; goto(k + 1); }
    else if (t === 'nothreat') recordThreat(false, null);
    else if (t === 'off') { R.think.on = false; R.think.ask = null; render(); }
    else if (t === 'continue') { R.think.show = null; goto(res.k + 1); }
    else if (t === 'best') openViewer({ fen: g.moves[res.k].before, ucis: a.positions[res.k].lines[0].pv, title: `Best: ${a.moves[res.k].bestSan}` });
  }));
}

function moveNumberLabel(i) {
  const g = R.game;
  const firstBlack = g.startFen.split(' ')[1] === 'b';
  const startN = +g.startFen.split(' ')[5] || 1;
  const idx = i + (firstBlack ? 1 : 0);
  const n = startN + Math.floor(idx / 2);
  return idx % 2 === 0 ? `${n}.` : `${n}...`;
}

function bindCoach(box) {
  $$('[data-c]', box).forEach((b) => b.addEventListener('click', () => coachAction(b.dataset.c)));
  bindLinks(box);
  const hb = $('.hm-box', box);
  if (hb) hb.addEventListener('toggle', () => { S.settings.humanBoxOpen = hb.open; saveSettings(); });
}

/** "Open on main board" from the line viewer: continue the line as a variation if it starts on the game's main line */
function sendToBoard(startFen, moves, idx) {
  const g = R.game;
  if (!g) return false;
  let base = -1;
  for (let k = 0; k <= g.moves.length; k++) if (mainFen(k) === startFen) { base = k; break; }
  if (base < 0) { toast('That line starts away from the game, so it stays in the mini board.'); return false; }
  stopAutoplay();
  R.retry = null;
  if (!moves.length) { goto(base); return true; }
  addLine(null, base, moves.map((m) => ({ ...m, piece: null, clock: null })), Math.max(1, idx));
  render();
  reEvalVariation();
  return true;
}

async function coachAction(a) {
  const g = R.game, an = g.analysis;
  const k = R.ply - 1;
  if (a === 'best') {
    const r = an.moves[k];
    openViewer({ fen: g.moves[k].before, ucis: an.positions[k].lines[0].pv, title: `Instead of ${g.moves[k].san}: ${r.bestSan}` });
  } else if (a === 'refute') {
    openViewer({ fen: g.moves[k].after, ucis: an.positions[k + 1].lines[0].pv, title: `Why ${g.moves[k].san} is bad` });
  } else if (a === 'retry') {
    startRetry(k); render();
  } else if (a === 'nextkey') {
    const me = colorOf(g);
    const from = R.ply;
    let idx = an.moves.findIndex((r, i) => i >= from && KEY.has(r.cls) && (!me || g.moves[i].color === me || r.cls === 'brilliant'));
    if (idx < 0) idx = an.moves.findIndex((r, i) => i >= from && KEY.has(r.cls));
    if (idx < 0) { toast('No more key moments'); return; }
    goto(idx + 1);
  } else if (a === 'summary') {
    showTab('review');
  } else if (a === 'depth') {
    openDepth('move');
  } else if (a === 'exitvar') {
    exitVariation();
  } else if (a === 'delline') {
    deleteLine();
  } else if (a === 'varbest') {
    const v = R.variation, i = v.idx - 1;
    const P = v.review.positions[i];
    if (P && P.lines[0]) openViewer({ fen: v.moves[i].before, ucis: P.lines[0].pv, title: `Instead of ${v.moves[i].san}: ${v.review.moves[i].bestSan}` });
  } else if (a === 'hint') {
    R.retry.hint = !R.retry.hint; render();
  } else if (a === 'solution') {
    const rt = R.retry;
    const mv = g.moves[rt.ply];
    const chess = new Chess(mv.before);
    const best = an.moves[rt.ply].bestUci;
    const m = chess.move({ from: best.slice(0, 2), to: best.slice(2, 4), promotion: best[4] });
    rt.state = 'solved'; rt.found = makeMove(mv.before, m);
    addLine(null, rt.ply, [rt.found]);
    render();
    reEvalVariation();
  } else if (a === 'exitretry') {
    const k2 = R.retry.ply;
    R.retry = null; R.node = null; R.variation = null;
    goto(k2 + 1);
  } else if (a === 'ai') {
    const key = g.id + ':' + k;
    const entry = { text: '' };
    R.ai.set(key, entry);
    renderCoach();
    try {
      await explainWithLLM(S.settings.model, factsForLLM(g, k, an), (t) => {
        entry.text = t;
        const el = $('#coach .ai');
        if (el && R.ply - 1 === k) el.lastChild.textContent = t;
      });
    } catch (e) {
      entry.text = 'Could not reach Ollama: ' + e.message;
      renderCoach();
    }
  }
}

/** "12." for a white move, "12…" for a black one, from the position before it */
function moveNo(fen) {
  const [, turn, , , , full] = fen.split(' ');
  return turn === 'w' ? `${full}.` : `${full}…`;
}

const QUIET = ['excellent', 'good', 'best', 'book', 'forced'];
const badgeFor = (r) => (!r ? '<span class="mv-b"></span>'
  : `<span class="mv-b">${badgeSvg(r.cls, QUIET.includes(r.cls) ? 11 : 15)}</span>`);
/** small ⚙ after a move the engine alone would call an error */
const hardMark = (r) => (r && r.hard ? `<span class="mv-hard" title="A pure engine review calls this ${esc(CLASSES[r.hard.ecls].label.toLowerCase())}, but the line behind it ${r.hard.mode === 'relative' ? 'is rarely found at this level' : `needs a move even ${REF_ELO}-rated players practically never play`}">${ENGINE_ICON}</span>` : '');
const evalText = (pos) => (pos && pos.eval ? `<span class="mv-ev">${esc(formatEval(pos.eval, { short: true }))}</span>` : '<span class="mv-ev"></span>');

/**
 * The move list as a tree, one half-move per row. Lines that branch off a move are nested under it like folders
 * in a file explorer; a branch can branch again, and several branches can leave the same move.
 */
function renderMoves() {
  const g = R.game, a = g.analysis;
  const box = $('#moveList');
  const total = g.moves.length;
  const hideFrom = R.think.ask != null ? R.think.ask : Infinity; // no spoilers while you think

  // one variation line: its nodes along the first children, with sub-branches nested after each node
  const lineHtml = (first) => {
    let html = '', x = first;
    while (x) {
      const r = x.rev;
      html += `<div class="mv-row var ${x === R.node ? 'cur' : ''} ${r ? 'c-' + r.cls : ''}" data-node="${x.id}">
        <span class="mv-n">${moveNo(x.mv.before)}</span>${badgeFor(r)}<span class="san">${esc(x.mv.san)}</span>${evalText(x.pos)}<button class="mv-x" data-del="${x.id}" title="Delete this move and everything after it">✕</button></div>`;
      if (x.children.length > 1) html += branches(x.children.slice(1));
      x = x.children[0];
    }
    return html;
  };
  const branches = (list) => (list && list.length
    ? `<div class="mv-branches">${list.map((n) => `<div class="mv-branch">${lineHtml(n)}</div>`).join('')}</div>`
    : '');

  let html = branches(R.vars.get(0));
  for (let i = 0; i < total; i++) {
    const m = g.moves[i], r = a && a.moves[i];
    const hide = i >= hideFrom;
    html += `<div class="mv-row main ${!R.node && R.ply === i + 1 ? 'cur' : ''} ${r ? 'c-' + r.cls : ''} ${hide ? 'spoiler' : ''}" data-ply="${i + 1}">
      <span class="mv-n">${moveNo(m.before)}</span>${badgeFor(r)}<span class="san">${esc(m.san)}</span>${hide ? '' : hardMark(r)}${hide ? '<span class="mv-ev"></span>' : evalText(a && a.positions[i + 1])}${r && r.timeSpent != null ? `<span class="t">${fmtSpent(r.timeSpent)}</span>` : ''}</div>`;
    if (!hide) html += branches(R.vars.get(i + 1));
  }
  if (g.result && g.result !== '*' && total) html += `<div class="result-row">${esc(g.result.replace('1/2-1/2', '½–½'))}${g.termination ? ` · ${esc(g.termination)}` : ''}</div>`;
  if (!total && !(R.vars.get(0) || []).length) html = '<div class="result-row muted" style="font-weight:400">No moves yet — play on the board.</div>';
  box.innerHTML = html;
  const title = $('#movesTitle');
  if (title) {
    title.innerHTML = `Moves${R.node ? '<button class="btn ghost small-btn" id="delLine" title="Delete the line you\'re on and go back to its parent line (Delete / Backspace)">✕ Delete line</button>' : ''}`;
    const b = $('#delLine'); if (b) b.onclick = deleteLine;
  }
  $$('.mv-row[data-ply]', box).forEach((el) => el.addEventListener('click', () => goto(+el.dataset.ply)));
  $$('.mv-row[data-node]', box).forEach((el) => el.addEventListener('click', () => {
    const n = nodeById.get(+el.dataset.node);
    if (!n) return;
    stopAutoplay(); R.retry = null; R.think.ask = null;
    setAt({ node: n }); render(); soundFor(current());
    if (!n.rev) reEvalVariation();
  }));
  $$('.mv-x', box).forEach((el) => el.addEventListener('click', (e) => {
    e.stopPropagation();
    const n = nodeById.get(+el.dataset.del);
    if (n) { deleteBranch(n); render(); }
  }));
  const cur = $('.mv-row.cur', box);
  if (cur) {
    const tb = $('#tab-moves');
    // (measured against the scroll box: rows inside a variation sit in a positioned branch, so offsetTop won't do)
    const top = cur.getBoundingClientRect().top - tb.getBoundingClientRect().top + tb.scrollTop;
    if (top < tb.scrollTop + 30 || top > tb.scrollTop + tb.clientHeight - 40) tb.scrollTop = top - tb.clientHeight / 2;
  }
}

/** show one of the review column's tabs: 'review', 'depth' or 'explorer' */
function showTab(tab) {
  $$('#panelTabs button[data-tab]').forEach((x) => x.classList.toggle('on', x.dataset.tab === tab));
  for (const t of ['review', 'depth', 'explorer']) $('#tab-' + t).classList.toggle('hidden', tab !== t);
  if (tab === 'explorer' && R.game) renderExplorer(current());
  if (R.game) { if (liveWanted()) startLive(); else if (R.live) stopLive(); }
  if (tab === 'depth' && R.game) renderDepth();
  updateFades();
}

/** fade the edges of the scrolling boxes while there's more to see that way */
const FADE_BOXES = ['#tab-review', '#tab-depth', '#tab-explorer'];
function updateFades(el) {
  for (const b of el ? [el] : FADE_BOXES.map((q) => $(q))) {
    if (!b) continue;
    const more = b.scrollHeight > b.clientHeight + 2;
    b.classList.toggle('fade-t', more && b.scrollTop > 2);
    b.classList.toggle('fade-b', more && b.scrollTop + b.clientHeight < b.scrollHeight - 2);
  }
}

/** open the "In depth" tab on this move ('move') or the whole game ('game') */
function openDepth(mode) {
  R.depthMode = mode;
  $('#panelTabs [data-tab="depth"]').click();
}

/** the "In depth" tab: the full breakdown of the move on the board, or the whole-game report */
function renderDepth() {
  const box = $('#tab-depth');
  if (!box || box.classList.contains('hidden')) return;
  const g = R.game, a = g.analysis, c = current();
  const msg = (t) => { box.innerHTML = `<div class="depth muted">${t}</div>`; };
  if (!a) return msg('Analyze the game to see the full breakdown.');
  if ((R.think.ask != null && !c.inVar) || (R.retry && R.retry.state !== 'solved')) return msg('Hidden while you look for the move.');
  if (c.inVar) return msg('The full breakdown covers the moves of the game — go back to the game (Esc) to see it. The Review tab explains the moves you try.');
  const k = R.ply - 1;
  const whole = k < 0 || R.depthMode === 'game';
  const sections = whole ? gameReport(g, a) : moveBreakdown(g, a, k, { style: S.settings.reviewStyle || 'human' });
  const head = whole ? '<div class="depth-head">The whole game</div>' : `<div class="depth-head">${badgeSvg(a.moves[k].cls, 18)} ${moveNumberLabel(k)}${esc(g.moves[k].san)} — in depth</div>`;
  const sw = `<div class="seg depth-switch"><button data-dm="move" class="${whole ? '' : 'on'}" ${k < 0 ? 'disabled title="Step to a move first"' : ''}>This move</button><button data-dm="game" class="${whole ? 'on' : ''}">Whole game</button></div>`;
  box.innerHTML = `<div class="depth">${sw}${head}${sections.map((sec) => `<section><h4>${esc(sec.title)}</h4><ul>${sec.items.map((it) => `<li>${renderComment(it, boldSan)}</li>`).join('')}</ul></section>`).join('')}</div>`;
  $$('[data-dm]', box).forEach((b) => b.addEventListener('click', () => { R.depthMode = b.dataset.dm; renderDepth(); }));
  bindLinks(box);
}

/** under a move's explanation: what the explanation doesn't already say, and the way to the full breakdown */
function renderMoreAboutMove(box, k) {
  const g = R.game, a = g.analysis;
  const facts = keyFacts(g, a, k, { besideCoach: true });
  box.innerHTML = `<div class="more-move">
    <div class="more-move-head"><span>More about ${moveNumberLabel(k)}${esc(g.moves[k].san)}</span><button class="link-btn" data-sum="move">Full breakdown ▸</button></div>
    ${facts.length ? `<ul class="sum-list">${facts.map((it) => `<li>${renderComment(it, boldSan)}</li>`).join('')}</ul>` : ''}
    <div class="muted small">The game summary is at the start position (⏮ or ↑).</div>
  </div>`;
  $$('[data-sum]', box).forEach((el) => el.addEventListener('click', () => openDepth(el.dataset.sum)));
  bindLinks(box);
}

function renderSummary() {
  const g = R.game, a = g.analysis;
  const box = $('#tab-summary');
  const cur = current();
  // under the explanation of a move: a few more facts about it; at the start: the summary of the whole game
  if (!a || cur.inVar || R.retry || R.think.ask != null) { box.innerHTML = ''; return; }
  if (R.ply > 0) { renderMoreAboutMove(box, R.ply - 1); return; }
  const s = a.summary;
  const card = (c) => {
    const x = s[c];
    const name = c === 'w' ? g.white : g.black;
    const cc = g.chesscomAccuracy && g.chesscomAccuracy[c];
    return `<div class="acc-card ${c}"><div class="who">${esc(name)}</div>
      <div class="big">${x.accuracy != null ? x.accuracy.toFixed(1) : '–'}</div><div class="sub">accuracy${cc ? ` · chess.com ${cc.toFixed(1)}` : ''}</div>
      <div class="elo" title="${esc(x.estBasis === 'own' ? 'Chesskit formula: your rating, adjusted by how your ACPL this game compares with the ACPL typical for that rating.' : x.estBasis === 'opponent' ? 'Chesskit formula, anchored on the opponent\'s rating (this player\'s rating is missing).' : 'Chesskit formula from ACPL alone (no ratings in this game): 3100 × e^(−ACPL/100).')}">${x.estElo ? `Est. Elo ≈ ${x.estElo}` : '&nbsp;'}</div><div class="sub">ACPL ${x.acpl}</div></div>`;
  };
  const rows = ORDER.map((k) => {
    const w = s.w.counts[k] || 0, b = s.b.counts[k] || 0;
    return `<tr class="${w + b ? '' : 'zero'}"><td class="c" style="color:${CLASSES[k].color}">${w}</td><td class="l">${badgeSvg(k, 18)} ${CLASSES[k].label}</td><td class="c" style="color:${CLASSES[k].color}">${b}</td></tr>`;
  }).join('');
  const phase = (p, label) => {
    const w = s.w.phases[p], b = s.b.phases[p];
    if (w == null && b == null) return '';
    return `<div class="phase-row"><b style="color:${accColor(w)}">${w != null ? w.toFixed(0) : '–'}</b><span class="muted">${label}</span><b style="color:${accColor(b)}">${b != null ? b.toFixed(0) : '–'}</b></div>`;
  };
  const km = a.moves.map((r, i) => ({ r, i })).filter(({ r }) => KEY.has(r.cls));
  const hidden = a.moves.map((r, i) => ({ r, i })).filter(({ r }) => r.hard);
  const human = a.positions && a.positions[0] && a.positions[0].hm;
  const rel = S.settings.reviewStyle === 'relative';
  const ul = (items) => `<ul class="sum-list">${items.map((it) => `<li>${renderComment(it, boldSan)}</li>`).join('')}</ul>`;
  const hl = gameHighlights(g, a);
  // the lessons of the game for the main player, with a drill of the positions behind them
  const me = colorOf(g);
  const lessons = me ? gameLessons(g, a, me) : [];
  const drill = lessons.flatMap((l) => l.plies);
  const lessonsHtml = lessons.length ? `<div class="lessons"><div class="section-title">Lessons from this game</div>
      ${lessons.map((l, n) => `<div class="lesson">
        <div class="lesson-head"><span class="lesson-n">${n + 1}</span><b>${esc(THEMES[l.tag] ? THEMES[l.tag].label : l.tag)}</b><span class="muted small">cost ${l.cost} point${l.cost === 1 ? '' : 's'} of winning chances</span></div>
        <div class="lesson-moves">${l.plies.map((i) => `<button class="lesson-move" data-ply="${i + 1}" title="Go to this move">${badgeSvg(a.moves[i].cls, 14)}${moveNumberLabel(i)}${esc(g.moves[i].san)}</button>`).join('')}</div>
        ${l.tip ? `<div class="lesson-tip">${esc(l.tip)}</div>` : ''}
      </div>`).join('')}
      <button class="btn primary" data-drill="1" title="Practise exactly these positions now, in the Practice tab">Drill these ${drill.length} position${drill.length === 1 ? '' : 's'} ▶</button>
    </div>` : '';
  box.innerHTML = `<div class="summary">
    <div class="acc-cards">${card('w')}${card('b')}</div>
    ${lessonsHtml}
    <table class="cls-table">${rows}</table>
    ${hl.flow.length ? `<div><div class="section-title">How the game went</div>${ul([...hl.flow, ...hl.end])}</div>` : ''}
    ${hl.turning.length ? `<div><div class="section-title">Turning points</div><div class="key-moments">${hl.turning.map(({ r, i, d, why }) => `<div class="km" data-ply="${i + 1}">${badgeSvg(r.cls, 18)}<b>${moveNumberLabel(i)}${esc(g.moves[i].san)}</b><span class="km-t"><span class="swing" title="Points of winning chances this move swung">±${Math.round(d)}</span> ${esc(why)}</span></div>`).join('')}</div></div>` : ''}
    ${hl.work.length ? `<div><div class="section-title">What to work on</div>${ul(hl.work)}</div>` : ''}
    <div><div class="section-title">Accuracy by phase</div>${phase('opening', 'Opening')}${phase('middlegame', 'Middlegame')}${phase('endgame', 'Endgame')}</div>
    ${hl.clock.length ? `<div><div class="section-title">The clock</div>${ul(hl.clock)}</div>` : ''}
    <div><div class="section-title">All key moments</div><div class="key-moments">${km.length ? km.map(({ r, i }) => `<div class="km" data-ply="${i + 1}">${badgeSvg(r.cls, 18)}<b>${moveNumberLabel(i)}${esc(g.moves[i].san)}</b><span class="km-t">${esc(plainComment(r.comment).replace(/^.*?\.\s/, ''))}</span></div>`).join('') : '<div class="muted small">A clean game — no big swings.</div>'}</div></div>
    ${hidden.length ? `<div><div class="section-title">${rel ? 'Hard-to-see moments' : 'Engine-only moments'}</div><div class="muted small" style="margin-bottom:6px">${rel ? 'A pure engine review would call these errors, but the better move or the refutation is something players at this level rarely find, so they count for less.' : `A pure engine review would call these errors, but the better move or the refutation needs a move even ${REF_ELO}-rated players play less than 1 time in 100, so they don't count.`} Worth a look, not worth worrying about.</div><div class="key-moments">${hidden.map(({ r, i }) => `<div class="km hidden-km" data-ply="${i + 1}">${badgeSvg(r.cls, 18)}<b>${moveNumberLabel(i)}${esc(g.moves[i].san)}</b><span class="km-t"><span class="eng-tag">${ENGINE_ICON}${esc(CLASSES[r.hard.ecls].label)}</span> ${r.hard.why === 'refutation' ? `${rel ? 'hard-to-find' : 'engine-only'} refutation` : `${rel ? 'hard-to-find' : 'engine-only'} better move${r.bestSan ? `: ${esc(r.bestSan)}` : ''}`}</span></div>`).join('')}</div></div>` : ''}
    <button class="btn" data-sum="game">Full game report ▸</button>
    <div class="muted small">${esc(a.engine)} · depth ${a.depth} · analyzed ${fmtDate(a.analyzedAt, true)}. ${!human || S.settings.reviewStyle === 'engine' ? '' : rel ? 'Moves are judged <b>relative to the players\' ratings</b>: an error counts less when the better move or the punishment is something players at that rating rarely find (Maia, a network trained on human games). ' : `Moves are judged <b>objectively</b>: the engine's verdict, except for lines that need a move even ${REF_ELO}-rated players play less than 1 time in 100 (Maia, a network trained on human games). `}Accuracy uses the lichess formula; estimated Elo uses Chesskit's open-source formula (ACPL relative to the player's rating).</div>
  </div>`;
  $$('[data-sum]', box).forEach((el) => el.addEventListener('click', () => openDepth(el.dataset.sum)));
  $$('.km, .lesson-move', box).forEach((el) => el.addEventListener('click', () => goto(+el.dataset.ply)));
  const db = $('[data-drill]', box);
  if (db) db.addEventListener('click', () => import('./practice.js').then((m) => m.jumpTo({ mode: 'lesson', lesson: { id: g.id, plies: drill } })));
  bindLinks(box);
}
