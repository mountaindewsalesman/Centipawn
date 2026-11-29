// Practice tab: puzzles built from your own analyzed games.
//  • "Fix my mistakes": positions where you played a mistake/blunder — find any good move instead (one move).
//  • "Punish their mistakes": your opponent erred and you let it slip — find the winning line, several moves deep,
//    while the opponent answers with the engine's best defence, until the advantage is converted.
//  • "Spot the threat": the opponent just moved — first show what they threaten (play their move), then meet it.
//  • Lessons: a drill of one game's lessons, started from its review (the positions behind them).
import { Chess } from '../vendor/chess.js';
import { S, $, $$, esc, toast, on, colorOf, isPlayer, mainPlayers, practiceGame, practiceSides, isMe, fmtDate, fmtTc, playSound, playMoveSound, saveSettings, TC_ICON, practice, loadPracticeResults, savePracticeResult, skipDone, currentAccount } from './state.js';
import { Board } from './board.js';
import { Store } from './storage.js';
import { filterGames } from './library.js';
import { evalPosition, openWithLine, capturedBy } from './review.js';
import { winW } from './evals.js';
import { winFor, formatEval } from './evals.js';
import { lineMaterial, materialWords, sanLine, numberedLine, lineRef, threatSummary, mateThreat } from './coach.js';
import { nullMoveFen } from './human.js';
import { parseFen, material, hangingPieces, moveMotifs, inCheck } from './tactics.js';
import { badgeSvg, CLASSES } from './classes.js';
import { renderComment, bindLinks, openViewer } from './lineviewer.js';
import { judgeMove } from './analyzer.js';
import { enqueue, isQueued } from './jobs.js';
import { THEMES } from './themes.js';
import { OpeningTrainer, drillList, drillKey } from './repertoire.js';
import { EndgameTrainer, PlayoutTrainer, endgameList, playoutList, LEVELS, levelKey, opponentMove } from './endgames.js';
import { maiaHistory } from './maia.js';
import { staticOk, judgePuzzle, loadVerdicts, verdictFor, saveVerdict, tooWon, MAX_USER_MOVES } from './puzzlefilter.js';

const SUBMODES = { openings: OpeningTrainer, endgames: EndgameTrainer, playout: PlayoutTrainer };
const sub = () => SUBMODES[S.settings.practice.mode] || null;

const DEPTH = 14;
const ACCEPT_LOSS = 5; // a move within 5% win-probability of the best counts as correct
const REPLY_DEPTH = 16; // the opponent's defence is searched fresh and a bit deeper, so it plays its best
const MAX_PUNISH_MOVES = MAX_USER_MOVES; // see puzzlefilter.js: puzzles are short

const P = {
  list: [],
  idx: 0,
  results: {}, // key -> { status: 'solved'|'failed', tries, at }
  cur: null,
  timers: [],
};
let board;

const key = (pz) => `${pz.type}:${pz.id}:${pz.ply}`;
const spotting = (c) => c.pz.type === 'threat' && c.stage === 'spot';
/** the position a piece on `sq` moves in: while spotting, the opponent's pieces move in the threat position */
function spotFenFor(c, sq) {
  if (!spotting(c)) return c.fen;
  const p = new Chess(c.startFen).get(sq);
  return p && p.color === c.me ? c.startFen : c.nf;
}
const mainFen = (g, k) => (k === 0 ? g.startFen : g.moves[k - 1].after);

// ---------------------------------------------------------------- puzzle list

function puzzlesFor(f) {
  const games = filterGames({ tc: f.tc, period: f.period, result: 'all', color: 'all', has: 'any', q: '' }, { sort: false })
    .filter((g) => g.analysis && practiceGame(g, f));
  const list = [];
  for (const g of games) list.push(...gameCandidates(g, f.mode, practiceSides(g, f)));
  // puzzles that failed the deeper quality check (puzzlefilter.js) are never shown again
  return list.filter((pz) => !skipDone(key(pz), f.skip) && !(verdictFor(key(pz)) && verdictFor(key(pz)).ok === false));
}

// a game's candidates only change when its analysis does, so they're worked out once (opening the Practice tab
// counts every mode for every game, which was slow)
const CAND = new Map();
function gameCandidates(g, mode, sides) {
  const ck = `${mode}|${g.id}|${sides.join('')}`;
  const hit = CAND.get(ck);
  if (hit && hit.a === g.analysis) return hit.list;
  let list;
  if (mode === 'defend' || mode === 'attack') list = criticalPositions(g, mode, sides);
  else if (mode === 'threat') list = threatPositions(g, sides);
  else list = mistakePositions(g, mode, sides);
  CAND.set(ck, { a: g.analysis, list });
  return list;
}

/**
 * Work out every game's candidates in the background, a little at a time while the browser is idle, so opening the
 * Practice tab doesn't have to.
 */
let warming = false;
export function warmPractice() {
  if (warming) return;
  warming = true;
  loadVerdicts();
  const f = S.settings.practice || {};
  const jobs = [];
  for (const g of S.games.values()) {
    if (!g.analysis || !g.moves.length) continue;
    const sides = practiceSides(g, { ...f, includeOpp: f.includeOpp });
    if (!sides.length) continue;
    for (const mode of MIX_TYPES) jobs.push(() => gameCandidates(g, mode, sides));
  }
  const idle = window.requestIdleCallback || ((fn) => setTimeout(() => fn({ timeRemaining: () => 8 }), 30));
  const step = (dl) => {
    while (jobs.length && dl.timeRemaining() > 2) jobs.pop()();
    if (jobs.length) idle(step); else warming = false;
  };
  idle(step);
}

/** "Fix mistakes" / "Missed wins" candidates */
function mistakePositions(g, mode, sides) {
  const a = g.analysis, list = [];
  g.moves.forEach((m, i) => {
    if (!sides.includes(m.color)) return;
    const me = m.color;
    const r = a.moves[i];
    const prev = i > 0 ? a.moves[i - 1] : null;
    if (!r || !r.bestUci || !a.positions[i].lines[0]) return;
    if (!staticOk(a.positions[i], me)) return; // already decided, or no clearly-best move
    if (mode === 'fix') {
      if (r.cls === 'mistake' || r.cls === 'blunder') list.push({ type: 'fix', id: g.id, ply: i, date: g.date, me, tags: r.tags || [] });
    } else {
      const oppErred = prev && ['mistake', 'blunder', 'miss'].includes(prev.cls);
      const slipped = r.cls === 'miss' || (oppErred && ['inaccuracy', 'mistake', 'blunder'].includes(r.cls));
      if (slipped && r.bestWin >= 70) list.push({ type: 'punish', id: g.id, ply: i, date: g.date, me, tags: r.tags || [] });
    }
  });
  return list;
}

/**
 * "Only move" (defend) and "Find the win" (attack) candidates, from any position in the game, either side to move.
 * They are not built from blunders: the position must not come straight from a mistake (the mover's own last move
 * for defend, the opponent's last move for attack). Candidates are re-checked with a deeper 3-line search when shown.
 */
function criticalPositions(g, mode, sides = ['w', 'b']) {
  const a = g.analysis, out = [];
  for (let i = 0; i < g.moves.length && out.length < 6; i++) {
    const P = a.positions[i], r = a.moves[i];
    if (!P || P.lines.length < 2 || !r || r.cls === 'book' || (r.legalCount || 0) < 4) continue;
    const mover = g.moves[i].color;
    if (!sides.includes(mover)) continue;
    const w0 = winFor(P.lines[0].eval, mover), w1 = winFor(P.lines[1].eval, mover);
    const best = P.lines[0].pv[0];
    const prev = g.moves[i - 1];
    if (prev && prev.captured && best && best.slice(2, 4) === prev.to) continue; // plain recapture
    if (mode === 'defend') {
      // holding (not already winning), and the second-best move is clearly losing
      if (w0 < 25 || w0 > 70 || w1 > w0 - 20 || w1 > 35) continue;
    } else {
      // clearly better/winning with the best move, and the alternatives throw most of it away
      if (w0 < 75 || tooWon(P.lines[0].eval, w0, mover) || w1 > 62 || w0 - w1 < 15) continue;
      if (i >= 1 && a.moves[i - 1].cls === 'blunder') continue; // a gift from a one-move blunder → "Missed wins"
    }
    const mt = best ? moveMotifs(g.moves[i].before, best) : null;
    if (mt && mt.captured && mt.captureNet >= 2) continue; // grabbing a free piece isn't a puzzle
    // "just move your attacked piece away" isn't the idea either — unless the move also does something
    const hang = hangingPieces(parseFen(g.moves[i].before).sq, mover).filter((h) => h.loss >= 3);
    const plain = mt && !mt.captured && !mt.check && !mt.fork && !mt.pinsCreated && !mt.skewer && !mt.discovered && !mt.newThreats.length;
    if (hang.length && plain && hang.some((h) => h.sq === mt.from)) continue;
    out.push({ type: mode, id: g.id, ply: i, date: g.date, me: mover, tags: [] });
  }
  return out;
}

/**
 * "Spot the threat" candidates: the player is to move and the opponent's last move threatens something real. Taken
 * from the review's threat search where there is one (moves the engine flagged); otherwise from the board — a piece
 * the last move left en prise, or a mate in one — and checked by the engine when the puzzle is shown.
 */
function threatPositions(g, sides) {
  const a = g.analysis, out = [];
  for (let i = 1; i < g.moves.length && out.length < 5; i++) {
    const m = g.moves[i], r = a.moves[i];
    if (!sides.includes(m.color) || !r || r.cls === 'book' || r.cls === 'forced' || !a.positions[i].lines[0]) continue;
    const board = parseFen(m.before).sq;
    if (inCheck(board, m.color)) continue;
    const base = { type: 'threat', id: g.id, ply: i, date: g.date, me: m.color, tags: ['threat'] };
    const thr = a.positions[i].h && a.positions[i].h.x && a.positions[i].h.x.thr;
    if (thr) {
      const t = threatSummary(m.before, thr, a.positions[i].eval);
      if (t && t.significant) out.push(base);
      continue;
    }
    const was = new Set(hangingPieces(parseFen(g.moves[i - 1].before).sq, m.color).map((h) => h.sq));
    const now = hangingPieces(board, m.color).filter((h) => h.loss >= 2 && !was.has(h.sq));
    if (now.length || mateThreat(m.before)) out.push({ ...base, verify: true });
  }
  return out;
}

/** a game's lessons as puzzles: spot-the-threat where a threat was missed, otherwise find the better move */
function lessonList(ls) {
  const g = ls && S.games.get(ls.id);
  if (!g || !g.analysis) return [];
  const a = g.analysis, out = [];
  for (const i of ls.plies || []) {
    const m = g.moves[i], r = a.moves[i];
    if (!m || !r || !a.positions[i].lines[0]) continue;
    const base = { id: g.id, ply: i, date: g.date, me: m.color, tags: r.tags || [] };
    const thr = a.positions[i].h && a.positions[i].h.x && a.positions[i].h.x.thr;
    const t = thr && !new Chess(m.before).inCheck() ? threatSummary(m.before, thr, a.positions[i].eval) : null;
    if (t && t.significant) out.push({ ...base, type: 'threat' });
    else out.push({ ...base, type: r.cls === 'miss' && r.bestWin >= 70 ? 'punish' : 'fix' });
  }
  return out;
}

// ---------------------------------------------------------------- smart mix
// Every puzzle belongs to a category: its type, or for mistake puzzles its theme. First-try solves count as
// successes; the next puzzle is drawn at random, weighted toward the weakest categories.
const MIX_TYPES = ['fix', 'punish', 'threat', 'defend', 'attack'];
const TYPE_LABEL = { fix: 'Fix mistakes', punish: 'Missed wins', threat: 'Spot the threat', defend: 'Only move', attack: 'Find the win' };

function categoryOf(pz) {
  if (pz.type === 'fix' || pz.type === 'punish') {
    const t = (pz.tags || []).find((x) => x !== 'time-trouble' && THEMES[x]);
    if (t && t !== 'positional') return t;
  }
  return 'type:' + pz.type;
}
const categoryLabel = (cat) => (cat.startsWith('type:') ? TYPE_LABEL[cat.slice(5)] : THEMES[cat] ? THEMES[cat].short : cat);

function mixCandidates(f) {
  const out = [];
  for (const t of MIX_TYPES) out.push(...puzzlesFor({ ...f, mode: t }));
  return out;
}

/** success rate per category (smoothed so a single attempt doesn't dominate) */
function categoryStats(list) {
  const st = {};
  for (const pz of list) {
    const cat = categoryOf(pz);
    const s0 = st[cat] || (st[cat] = { cat, n: 0, tried: 0, ok: 0 });
    s0.n++;
    const r = practice.results[key(pz)];
    if (r) { s0.tried++; if (r.status === 'solved' && !r.tries) s0.ok++; }
  }
  for (const s0 of Object.values(st)) s0.rate = (s0.ok + 1) / (s0.tried + 2);
  return st;
}

/** pick the next mix puzzle: weak categories first, failed puzzles come back, clean solves are rarer */
function pickMix() {
  const pool = P.list.map((pz, i) => ({ pz, i })).filter(({ pz }) => !P.seen.has(key(pz)));
  if (!pool.length) return -1;
  const st = categoryStats(P.statList || P.list);
  const weightOf = ({ pz }) => {
    const s0 = st[categoryOf(pz)];
    let w = Math.pow(1 - s0.rate, 1.5) + 0.12; // weakness, plus a little variety
    const r = practice.results[key(pz)];
    if (r && r.status === 'failed') w *= 1.6; // failed before: bring it back
    else if (r && r.status === 'solved' && !r.tries) w *= 0.25; // already solved cleanly
    return w;
  };
  const ws = pool.map(weightOf);
  let x = Math.random() * ws.reduce((a, b) => a + b, 0);
  for (let j = 0; j < pool.length; j++) { x -= ws[j]; if (x <= 0) return pool[j].i; }
  return pool[pool.length - 1].i;
}

function weakest(st, n = 3) {
  return Object.values(st).filter((s0) => s0.tried >= 1).sort((a, b) => a.rate - b.rate).slice(0, n);
}

function buildList() {
  const f = S.settings.practice;
  if (f.mode === 'lesson') {
    P.list = lessonList(f.lesson);
    P.listAll = P.list.length;
    P.themeCounts = {};
    P.idx = 0;
    return;
  }
  if (f.mode === 'mix') {
    P.list = mixCandidates(f);
    P.statList = mixCandidates({ ...f, skip: 'all' });
    P.listAll = P.list.length;
    P.themeCounts = {};
    P.seen = new Set();
    P.mixCount = 0;
    P.idx = 0;
    return;
  }
  const all = puzzlesFor(f);
  P.themeCounts = {};
  for (const pz of all) for (const t of pz.tags) P.themeCounts[t] = (P.themeCounts[t] || 0) + 1;
  P.listAll = all.length;
  const list = f.theme && f.theme !== 'all' ? all.filter((pz) => pz.tags.includes(f.theme)) : all;
  // new puzzles first (newest games first), then ones you failed, then solved ones
  const rank = (pz) => { const r = practice.results[key(pz)]; return !r ? 0 : r.status === 'failed' ? 1 : 2; };
  list.sort((x, y) => rank(x) - rank(y) || y.date - x.date || x.ply - y.ply);
  P.list = list;
  P.idx = 0;
}

// ---------------------------------------------------------------- init / render shell

export function initPractice() {
  if (!S.settings.practice) S.settings.practice = { mode: 'fix', tc: 'all', period: '0' };
  if (!S.settings.practice.skip) S.settings.practice.skip = 'solved';
  board = new Board($('#pzBoard'), {
    onMove: (...a) => {
      if (!sub()) return onUserMove(...a);
      // stepped back with ←: playing a move there takes back to that point (Endgames / Play it out)
      if (H.view != null) { if (!(sub().rewindTo && sub().rewindTo(viewFen()))) return; }
      return sub().onMove(...a);
    },
    legalDests: (sq) => {
      if (sub()) return H.view != null ? (sub().canRewind ? sub().legalDests(sq, viewFen()) : []) : sub().legalDests(sq);
      const c = P.cur;
      if (!c || c.state !== 'waiting') return [];
      try { return new Chess(spotFenFor(c, sq)).moves({ square: sq, verbose: true }).map((m) => m.to); } catch { return []; }
    },
    // while you're asked to show the opponent's threat, either side can move: your own move skips that step
    turnColor: () => (sub() ? sub().turnColor() : P.cur ? (spotting(P.cur) ? 'wb' : P.cur.fen.split(' ')[1]) : 'w'),
  });
  trackHistory(board);
  for (const m of Object.values(SUBMODES)) m.init({ board, body: () => $('#pzBody'), turn: () => $('#pzTurn'), resetHistory, setEvalVisible, openAnalysis, playersHeader, setPlayers });
  $$('.pz-nav [data-h]').forEach((b) => b.addEventListener('click', () => navHist(b.dataset.h)));
  document.addEventListener('keydown', (e) => {
    if ($('#view-practice').classList.contains('hidden')) return;
    if (e.target.closest && e.target.closest('input, textarea, select, dialog')) return;
    const map = { ArrowLeft: 'prev', ArrowRight: 'next', ArrowUp: 'start', ArrowDown: 'end' };
    if (!map[e.key]) return;
    e.preventDefault();
    navHist(map[e.key]);
  });
  const root = $('#view-practice');
  // home screen filters
  $$('.seg[data-pkey]', root).forEach((seg) => seg.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    S.settings.practice[seg.dataset.pkey] = b.dataset.v;
    saveSettings();
    renderHome();
  }));
  // players box: tick any number of accounts; optionally include their opponents' side
  $('#pzPlayers').addEventListener('change', (e) => {
    if (!e.target.matches('input[data-player]')) return;
    const f = S.settings.practice;
    const set = new Set((f.players || []).map((x) => x.toLowerCase()));
    const n = e.target.dataset.player;
    if (e.target.checked) set.add(n.toLowerCase()); else set.delete(n.toLowerCase());
    f.players = mainPlayers([...S.games.values()].filter((g) => g.analysis)).map((p) => p.name).filter((x) => set.has(x.toLowerCase()));
    f.theme = 'all';
    saveSettings();
    renderHome();
  });
  $('#pzAll').addEventListener('click', () => { S.settings.practice.players = mainPlayers([...S.games.values()].filter((g) => g.analysis)).map((p) => p.name); saveSettings(); renderHome(); });
  $('#pzNone').addEventListener('click', () => { S.settings.practice.players = []; saveSettings(); renderHome(); });
  $('#pzOpp').addEventListener('change', (e) => { S.settings.practice.includeOpp = e.target.checked; saveSettings(); renderHome(); });
  $('#pzCards').addEventListener('click', (e) => {
    if (e.target.id === 'pzAnalyzeMore') {
      const f = S.settings.practice;
      const ids = [...S.games.values()].filter((g) => !g.analysis && g.moves.length && practiceGame(g, f)).sort((a, b) => b.date - a.date).map((g) => g.id);
      enqueue(ids);
      toast(`Analyzing ${ids.length} game${ids.length === 1 ? '' : 's'} in the background`);
      renderHome();
      return;
    }
    const card = e.target.closest('[data-mode]');
    if (card && !card.classList.contains('empty')) startMode(card.dataset.mode);
  });
  $('#pzBack').addEventListener('click', goHome);
  $('#pzTheme').addEventListener('change', (e) => {
    if (S.settings.practice.mode === 'playout') S.settings.practice.playout = e.target.value;
    else S.settings.practice.theme = e.target.value;
    saveSettings();
    refresh();
  });
  // another account picked at the top: its games' puzzles (the home screen updates; a session in progress is left alone)
  on('account-changed', () => { if (!root.classList.contains('hidden') && P.view === 'home') renderHome(); });
  on('game-updated', () => {
    if (root.classList.contains('hidden')) return;
    if (P.view === 'home') { clearTimeout(P.homeT); P.homeT = setTimeout(renderHome, 600); } else if (!P.cur && !sub()) { buildList(); startPuzzle(); }
  });
}

// ---------------------------------------------------------------- move history (← →) and eval bar
// The board records every position it shows; going back to an earlier position (e.g. a wrong move being
// undone) trims the history, so it always holds the path from the puzzle start to the latest position.

const H = { list: [], view: null, browsing: false, evalOn: false, raw: null };

function trackHistory(b) {
  const setPos0 = b.setPosition.bind(b), setLM = b.setLastMove.bind(b);
  const setPos = (fen, opts) => { updateMaterial(fen); return setPos0(fen, opts); };
  H.raw = { setPos, setLM };
  b.setPosition = (fen, opts) => {
    if (!H.browsing) {
      const j = H.list.findIndex((x) => x.fen === fen);
      if (j >= 0) H.list = H.list.slice(0, j + 1); else H.list.push({ fen, lm: null });
      if (H.view != null) { H.view = null; b.setInteractive(true); }
      renderNav();
    }
    return setPos(fen, opts);
  };
  b.setLastMove = (lm) => {
    if (!H.browsing && H.list.length) H.list[H.list.length - 1].lm = lm;
    return setLM(lm);
  };
}

function resetHistory() { H.list = []; H.view = null; board.setInteractive(true); setEvalVisible(false); renderNav(); }

const viewFen = () => (H.list.length ? H.list[H.view ?? H.list.length - 1].fen : null);

function navHist(what) {
  if (!H.list.length) return;
  const last = H.list.length - 1;
  let v = H.view ?? last;
  if (what === 'prev') v = Math.max(0, v - 1);
  else if (what === 'next') v = Math.min(last, v + 1);
  else if (what === 'start') v = 0;
  else if (what === 'end') v = last;
  H.view = v === last ? null : v;
  const x = H.list[v];
  H.browsing = true;
  H.raw.setPos(x.fen);
  H.raw.setLM(x.lm);
  H.browsing = false;
  // you can only move from the latest position — or, in the play-on modes, from any earlier turn of yours
  board.setInteractive(H.view == null || !!(sub() && sub().canRewind && sub().canRewind(x.fen)));
  if (H.view != null) { board.setBadge(null); board.setArrows([]); board.setCircles([]); }
  if (what === 'next' || what === 'end') playSound('move');
  renderNav();
}

function renderNav() {
  const info = $('#pzNavInfo');
  if (!info) return;
  const n = H.list.length;
  const rewind = H.view != null && sub() && sub().canRewind && sub().canRewind(viewFen());
  info.textContent = H.view != null ? (rewind ? `Viewing ${H.view + 1} of ${n} — play a move here to try again from this point, or press → to come back` : `Viewing ${H.view + 1} of ${n} — press → to come back`) : n > 1 ? '← → to step through the moves' : '';
  updateEval();
}

/** show the engine's evaluation (bar + text) for whatever position is on the board */
function setEvalVisible(on) {
  H.evalOn = on;
  $('#pzEval').classList.toggle('hidden', !on);
  updateEval();
}

function updateEval() {
  const txt = $('#pzEvalText');
  if (!H.evalOn) { txt.innerHTML = ''; return; }
  const fen = viewFen();
  if (!fen) return;
  txt.innerHTML = '<span class="muted">evaluating…</span>';
  evalPosition(fen, fen, [], DEPTH).then((pos) => {
    if (viewFen() !== fen || !H.evalOn) return;
    const e = pos.eval;
    const w = winW(e);
    const bar = $('#pzEval');
    const flipped = board.orientation === 'b';
    bar.classList.toggle('flipped', flipped);
    $('.evalbar-fill', bar).style.height = 5 + w * 0.9 + '%';
    const lab = $('.evalbar-label', bar);
    lab.textContent = formatEval(e, { short: true }).replace('+', '');
    lab.className = 'evalbar-label ' + ((w >= 50) !== flipped ? 'bottom' : 'top');
    lab.style.color = w >= 50 ? '#333' : '#eee';
    const best = pos.lines[0] ? sanLine(fen, pos.lines[0].pv, 4) : [];
    txt.innerHTML = `Engine <b>${formatEval(e)}</b>${best.length ? ` · best <b>${esc(numberedLine(fen, best))}</b>` : ''}`;
  }).catch(() => {});
}

/** open a game in the Analysis tab at a position, with a line attached as a variation */
function openAnalysis(game, ply, ucis = []) { openWithLine(game, ply, ucis); }

function syncControls() {
  const f = S.settings.practice;
  // players box: whose games the puzzles come from (sorted by number of games; your own names marked)
  const players = mainPlayers([...S.games.values()].filter((g) => g.analysis));
  if (!Array.isArray(f.players)) {
    // first run (or older settings): your own accounts if present, else the account with the most games
    const acct = currentAccount();
    const mine = players.filter((p) => isMe(p.name)).map((p) => p.name);
    f.players = acct ? [acct] : mine.length ? mine : f.player ? [f.player] : players.slice(0, 1).map((p) => p.name);
  }
  const chosen = new Set(f.players.map((x) => x.toLowerCase()));
  $('#pzPlayers').innerHTML = players.length ? players.map((p) => `<label class="pz-pb-item ${chosen.has(p.name.toLowerCase()) ? 'on' : ''}">
      <input type="checkbox" data-player="${esc(p.name)}" ${chosen.has(p.name.toLowerCase()) ? 'checked' : ''}>
      <span>${esc(p.name)}${isMe(p.name) ? ' <span class="you">(you)</span>' : ''}</span><span class="muted small">${p.n}</span></label>`).join('')
    : '<span class="muted small">No analyzed games yet.</span>';
  $('#pzOpp').checked = !!f.includeOpp;
  $$('#view-practice .seg[data-pkey]').forEach((seg) => {
    $$('button', seg).forEach((b) => b.classList.toggle('on', b.dataset.v === String(f[seg.dataset.pkey])));
  });
}

/** (re)start whatever the current mode is */
function refresh() {
  const f = S.settings.practice;
  P.sig = JSON.stringify(f);
  syncControls();
  for (const m of Object.values(SUBMODES)) if (m !== sub()) m.stop();
  clearTimers();
  board.setCircles([]);
  renderSessionHead();
  if (sub()) {
    P.cur = null;
    const sel = $('#pzTheme');
    if (f.mode === 'playout') {
      // play it out: convert advantages, hold bad positions, or both
      const counts = { both: 0, convert: 0, defend: 0 };
      for (const it of playoutList({ ...f, playout: 'both' })) { counts.both++; counts[it.goal === 'win' ? 'convert' : 'defend']++; }
      const v = f.playout || 'both';
      sel.innerHTML = [['both', 'Convert + defend'], ['convert', 'Convert advantages'], ['defend', 'Hold worse positions']]
        .map(([k, l]) => `<option value="${k}" ${v === k ? 'selected' : ''}>${l} (${counts[k]})</option>`).join('');
      sel.classList.remove('hidden');
    } else sel.classList.add('hidden');
    sub().start(f);
    return;
  }
  buildList();
  renderThemes();
  if (f.mode === 'mix') return nextMix();
  startPuzzle(0);
}

function renderThemes() {
  const f = S.settings.practice;
  const counts = P.themeCounts || {};
  const keys = Object.keys(THEMES).filter((t) => counts[t]).sort((a, b) => counts[b] - counts[a]);
  const sel = $('#pzTheme');
  sel.classList.toggle('hidden', !keys.length || !['fix', 'punish'].includes(f.mode));
  const total = Object.values(P.themeCounts || {}).length ? P.listAll : 0;
  sel.innerHTML = `<option value="all">All themes${total ? ` (${total})` : ''}</option>` +
    keys.map((t) => `<option value="${t}" ${f.theme === t ? 'selected' : ''}>${THEMES[t].short} (${counts[t]})</option>`).join('');
}

// ---------------------------------------------------------------- home screen: pick a mode

const MODES = [
  { key: 'fix', name: 'Fix mistakes', desc: 'Positions where the player went wrong. Find a better move — the puzzle explains why the game move was bad.',
    icon: '<path d="M5 12l4 4 10-10" />' },
  { key: 'punish', name: 'Missed wins', desc: 'The opponent erred and the chance slipped by. Find the whole winning line while the engine defends.',
    icon: '<path d="M4 18l6-6 4 4 6-8" /><path d="M15 8h5v5" />' },
  { key: 'threat', name: 'Spot the threat', desc: 'Your opponent just moved. Before you move, show what they threaten — then find a move that deals with it. Missed threats are behind most club-level blunders.',
    icon: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" />' },
  { key: 'defend', name: 'Only move', desc: 'A tough position where exactly one move holds and every other move loses.',
    icon: '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z" />' },
  { key: 'attack', name: 'Find the win', desc: 'Only one or two moves win here — often quiet and well hidden.',
    icon: '<circle cx="12" cy="12" r="8" /><circle cx="12" cy="12" r="3" />' },
  { key: 'openings', name: 'Openings', desc: 'Replays the player\'s openings up to where they left theory, then asks for a sound book move.',
    icon: '<path d="M4 5h7v14H4zM13 5h7v14h-7z" />' },
  { key: 'playout', name: 'Play it out', desc: 'Positions you were winning but didn\'t win, or worse in and lost. Play them out against Maia (a human-like AI at the rating you pick) or Stockfish — convert the advantage or hold on.',
    icon: '<path d="M6 4l12 8-12 8z" />' },
  { key: 'endgames', name: 'Endgames', desc: 'Play the endgames from these games against Maia or Stockfish — convert the wins, hold the rest.',
    icon: '<path d="M8 21h8M9 17h6l1-5H8zM12 3v5M10 5h4" />' },
];

const modeName = (k) => (k === 'mix' ? 'Smart mix' : k === 'lesson' ? 'Lessons from a game' : (MODES.find((m) => m.key === k) || {}).name || '');

/** how many items each mode has for the current player/filters, and how many you've done */
function modeStats(key, over = {}) {
  const f = { ...S.settings.practice, mode: key, ...over };
  let items = [];
  if (key === 'mix') items = mixCandidates(f);
  else if (key === 'lesson') items = lessonList(f.lesson);
  else if (key === 'openings') items = drillList(f);
  else if (key === 'endgames') items = endgameList(f);
  else if (key === 'playout') items = playoutList({ ...f, playout: 'both' });
  else items = puzzlesFor(f);
  let solved = 0, failed = 0;
  for (const it of items) {
    const k = key === 'endgames' ? `endgame:${it.id}:${it.ply}` : key === 'playout' ? `playout:${it.id}:${it.ply}` : key === 'openings' ? drillKey(it) : `${it.type}:${it.id}:${it.ply}`;
    const r = k && practice.results[k];
    if (r && r.status === 'solved') solved++; else if (r) failed++;
  }
  return { n: items.length, solved, failed };
}

function renderHome() {
  P.view = 'home';
  syncControls();
  $('#pzHome').classList.remove('hidden');
  $('#pzSession').classList.add('hidden');
  const f = S.settings.practice;
  const analyzed = [...S.games.values()].some((g) => g.analysis && colorOf(g));
  if (!analyzed) {
    $('#pzCards').innerHTML = `<div class="pz-empty-home"><h2>Nothing to practise yet</h2><p class="muted">Practice is built from analyzed games. Fetch a player's games on the Games tab and analyze them, then come back.</p></div>`;
    return;
  }
  // more analyzed games = more puzzles: offer to analyze the selected players' remaining games
  const pending = [...S.games.values()].filter((g) => !g.analysis && g.moves.length && practiceGame(g, f) && !isQueued(g.id));
  const queued = [...S.games.values()].filter((g) => !g.analysis && practiceGame(g, f) && isQueued(g.id)).length;
  const banner = pending.length
    ? `<div class="pz-more"><span><b>${pending.length}</b> game${pending.length === 1 ? '' : 's'} by these players ${pending.length === 1 ? "isn't" : "aren't"} analyzed yet — puzzles only come from analyzed games, so analyzing them gives you more of every kind (especially <i>Only move</i> and <i>Find the win</i>, which are rarer).</span><button class="btn primary" id="pzAnalyzeMore">Analyze them</button></div>`
    : queued ? `<div class="pz-more"><span>Analyzing ${queued} more game${queued === 1 ? '' : 's'} in the background — the counts below grow as they finish.</span></div>` : '';
  $('#pzCards').innerHTML = banner + mixCard() + MODES.map((m) => {
    const st = modeStats(m.key);
    const unit = m.key === 'openings' ? 'drill' : m.key === 'endgames' ? 'endgame' : m.key === 'playout' ? 'position' : 'puzzle';
    const done = st.solved + st.failed;
    const approx = m.key === 'defend' || m.key === 'attack' ? 'up to ' : '';
    return `<button class="pz-card ${st.n ? '' : 'empty'}" data-mode="${m.key}">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="square">${m.icon}</svg>
      <div class="pz-card-t">${m.name}</div>
      <div class="pz-card-d">${m.desc}</div>
      <div class="pz-card-s">${st.n ? `<b>${approx}${st.n}</b> ${unit}${st.n === 1 ? '' : 's'}${done ? ` · ${st.solved} solved${st.failed ? ` · ${st.failed} to retry` : ''}` : ''}` : `<span class="muted">${!(f.players || []).length ? 'Tick at least one player above' : f.skip !== 'all' && modeStats(m.key, { skip: 'all' }).n ? 'All done — choose “Everything” above to redo them' : 'None with these players and filters'}</span>`}</div>
    </button>`;
  }).join('');
}

function mixCard() {
  const items = mixCandidates(S.settings.practice);
  // weak spots are judged on everything you've tried, including puzzles hidden by the skip filter
  const st = categoryStats(mixCandidates({ ...S.settings.practice, skip: 'all' }));
  const w = weakest(st);
  const tried = Object.values(st).reduce((a, s0) => a + s0.tried, 0);
  const types = MIX_TYPES.filter((t) => items.some((pz) => pz.type === t)).map((t) => TYPE_LABEL[t]);
  return `<button class="pz-card pz-mix ${items.length ? '' : 'empty'}" data-mode="mix">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="square"><path d="M4 7h4l8 10h4M4 17h4l2-2.5M14 9.5L16 7h4M18 4l3 3-3 3M18 14l3 3-3 3"/></svg>
    <div class="pz-card-t">Smart mix</div>
    <div class="pz-card-d">All puzzle types mixed (${types.join(', ') || 'none yet'}), with more of the kinds you get wrong. Failed puzzles come back.</div>
    <div class="pz-card-s">${items.length ? `<b>${items.length}</b> puzzle${items.length === 1 ? '' : 's'} to draw from${tried ? '' : ' · it learns what to give you more of'}` : `<span class="muted">${S.settings.practice.skip !== 'all' ? 'All done here — choose “Everything” above to redo puzzles' : 'No puzzles with these players and filters'}</span>`}
      ${w.length ? `<div class="pz-weak">Weakest right now: ${w.map((x) => `<span>${esc(categoryLabel(x.cat))} <b>${Math.round(x.rate * 100)}%</b></span>`).join('')}</div>` : ''}</div>
  </button>`;
}

function startMode(key, { keepTheme = false } = {}) {
  S.settings.practice.mode = key;
  if (!keepTheme) S.settings.practice.theme = 'all';
  saveSettings();
  P.view = 'session';
  $('#pzHome').classList.add('hidden');
  $('#pzSession').classList.remove('hidden');
  refresh();
}

function goHome() {
  clearTimers();
  for (const m of Object.values(SUBMODES)) m.stop();
  P.cur = null;
  renderHome();
}

function renderSessionHead(extra) {
  const f = S.settings.practice;
  $('#pzModeName').textContent = modeName(f.mode);
  if (f.mode === 'lesson') {
    const g = f.lesson && S.games.get(f.lesson.id);
    $('#pzModeSub').innerHTML = `${g ? `${esc(g.white)} vs ${esc(g.black)} · ${fmtDate(g.date)}` : ''}${extra ? ` · ${extra}` : ''}`;
    return;
  }
  const tcTxt = f.tc && f.tc !== 'all' ? f.tc : 'all time controls';
  const perTxt = { 30: 'last 30 days', 90: 'last 90 days', 365: 'last year' }[f.period] || 'all time';
  const ps = f.players || [];
  const who = ps.length > 2 ? `${esc(ps.slice(0, 2).join(', '))} +${ps.length - 2}` : esc(ps.join(', ') || 'no players');
  $('#pzModeSub').innerHTML = `${who}${f.includeOpp ? ' + opponents' : ''} · ${tcTxt} · ${perTxt}${extra ? ` · ${extra}` : ''}`;
}

/** called when the tab is shown */
export async function showPractice() {
  await loadPracticeResults();
  await loadVerdicts();
  syncControls();
  // filters changed elsewhere (Insights → "Practice →", Games tab): go straight into that session
  const sig = JSON.stringify(S.settings.practice);
  if (P.view === 'session' && sig === P.sig && (sub() ? sub().started() : P.cur)) { if (!sub()) renderPanel(); return; }
  if (P.jump) { P.jump = false; return startMode(S.settings.practice.mode, { keepTheme: true }); }
  renderHome();
}

/** open the Practice tab directly in a mode (used by Insights) */
export function jumpTo(settings) {
  S.settings.practice = { ...S.settings.practice, ...settings };
  saveSettings();
  P.jump = true;
  location.hash = '#/practice';
}

function clearTimers() { P.timers.forEach(clearTimeout); P.timers = []; }
const later = (ms, fn) => P.timers.push(setTimeout(fn, ms));

// ---------------------------------------------------------------- puzzle lifecycle

function startPuzzle(i = P.idx) {
  clearTimers();
  P.idx = i;
  const pz = P.list[i];
  if (!pz) { P.cur = null; setPlayers(null); board.setPosition('8/8/8/8/8/8/8/8 w - - 0 1', { animate: false }); board.setArrows([]); board.setLastMove(null); board.setBadge(null); renderPanel(); return; }
  const g = S.games.get(pz.id), a = g.analysis, k = pz.ply;
  const me = pz.me || colorOf(g);
  const startFen = mainFen(g, k);
  const P0 = a.positions[k];
  const c = P.cur = {
    pz, g, k, me, startFen, fen: startFen,
    played: [], // puzzle moves so far (yours and the engine's replies), as {san, uci, from, to, after}
    userMoves: 0,
    target: 1,
    state: 'intro',
    tries: 0,
    helped: false,
    hint: false,
    msg: '',
    evals: new Map([[startFen, Promise.resolve(P0)]]),
  };
  if (pz.type === 'punish') c.target = targetMoves(startFen, P0.lines[0].pv, me, P0.lines[0].eval);
  if (pz.type === 'threat') {
    // first show the opponent's threat (on the same position with them to move), then meet it
    c.stage = 'spot';
    c.nf = nullMoveFen(startFen);
    const thr = P0.h && P0.h.x && P0.h.x.thr;
    c.threat = thr ? threatSummary(startFen, thr, P0.eval) : null;
  }
  // why the move played in the game was bad — shown up front, without giving away the better move
  if (pz.type === 'fix') try {
    const j = judgeMove(startFen, g.moves[k].uci, P0, a.positions[k + 1], { userColor: me, noSpoiler: true });
    c.gameWhy = j.comment.replace(/^.*?\.\s/, '').replace(/\s*There is (a|an) [^.]*\.?\s*(—[^.]*\.)?\s*/g, ' ').trim();
  } catch { c.gameWhy = ''; }

  board.setOrientation(me);
  setPlayers(g, me);
  resetHistory();
  board.setBadge(null);
  board.setCircles([]);
  board.setArrows([]);
  // replay the opponent's previous move so you see how the position arose
  const prev = k > 0 ? g.moves[k - 1] : null;
  if (prev) {
    board.setPosition(prev.before, { animate: false });
    board.setLastMove(null);
    later(450, () => {
      board.setPosition(startFen);
      board.setLastMove({ from: prev.from, to: prev.to, cls: a.moves[k - 1].cls });
      board.setBadge(['mistake', 'blunder', 'miss'].includes(a.moves[k - 1].cls) ? { sq: prev.to, cls: a.moves[k - 1].cls } : null);
      playMoveSound(prev);
      later(350, showGameMove);
    });
  } else {
    board.setPosition(startFen, { animate: false });
    showGameMove();
  }
  renderPanel();
}

function showGameMove() {
  const c = P.cur;
  if (!c) return;
  if (c.pz.type === 'threat') {
    if (c.stage === 'spot' && !(c.threat && c.threat.significant)) return verifyThreat(c);
    if (c.stage === 'spot') c.fen = c.nf;
    c.state = 'waiting';
    renderPanel();
    return;
  }
  if (c.pz.type === 'defend' || c.pz.type === 'attack') {
    if (c.deep) { c.state = 'waiting'; renderPanel(); return; } // already verified (e.g. after a wrong try)
    return verifyCritical(c);
  }
  if ((c.pz.type === 'fix' || c.pz.type === 'punish') && !c.verified) return verifyPuzzle(c);
  const gm = c.g.moves[c.k];
  // what you actually played, as a dashed red arrow
  board.setArrows([{ from: gm.from, to: gm.to, color: 'rgba(240,96,90,1)', opacity: 0.6, width: 0.12, dash: true }]);
  c.state = 'waiting';
  renderPanel();
}

/**
 * Re-check an "Only move" / "Find the win" candidate with a deeper 3-line search before showing it, so the
 * claim "only this move holds/wins" is real. Positions that don't hold up are skipped.
 */
async function verifyCritical(c) {
  c.state = 'verifying';
  renderPanel();
  let pos;
  try {
    pos = await evalPosition(c.startFen, c.g.startFen, c.g.moves.slice(0, c.k).map((m) => m.uci), 16, { multipv: 3 });
  } catch { return; }
  if (P.cur !== c) return;
  const win = (l) => winFor(l.eval, c.me);
  const lines = pos.lines;
  let sols = [], ok = false;
  // (attack puzzles are additionally judged for a short decisive line below)
  if (lines.length >= 2) {
    const w0 = win(lines[0]);
    if (c.pz.type === 'defend') {
      sols = lines.filter((l) => win(l) >= w0 - 10);
      ok = w0 >= 25 && w0 <= 65 && sols.length === 1 && lines.slice(1).every((l) => win(l) <= w0 - 20);
    } else {
      sols = lines.filter((l) => win(l) >= 80);
      ok = sols.length >= 1 && sols.length <= 2 && lines.filter((l) => !sols.includes(l)).every((l) => win(l) <= 65);
    }
  }
  if (ok && c.pz.type === 'attack') ok = judgePuzzle('attack', c.startFen, lines, c.me).ok; // short, decisive line
  if (!ok) { saveVerdict(key(c.pz), { ok: false }); return dropCurrent(); } // not a real "only move" position at a deeper look
  c.deep = pos;
  c.solutions = sols.map((l) => l.pv[0]);
  c.holdWin = c.pz.type === 'defend' ? win(lines[0]) - 10 : 80;
  c.evals.set(c.startFen, Promise.resolve(pos));
  c.state = 'waiting';
  renderPanel();
}

/**
 * Re-validate a "Fix my mistakes" / "Punish" candidate with a deeper 3-line search (cached per puzzle): the best move
 * must be clearly best, the line short and decisive, and the opponent's replies forced; otherwise it's dropped, or
 * (several moves where the defence has choices) cut to the move that already cashes in.
 */
async function verifyPuzzle(c) {
  const k = key(c.pz), cached = verdictFor(k);
  if (cached && cached.ok) { c.verified = true; if (c.pz.type === 'punish') c.target = Math.min(c.target, cached.n || 1); return showGameMove(); }
  c.state = 'verifying';
  renderPanel();
  const ucis = c.g.moves.slice(0, c.k).map((m) => m.uci);
  let r;
  try {
    const pos = await evalPosition(c.startFen, c.g.startFen, ucis, 16, { multipv: 3 });
    if (P.cur !== c) return;
    r = judgePuzzle(c.pz.type, c.startFen, pos.lines, c.me);
    if (r.ok && r.n > 1) {
      const first = pos.lines[0].pv[0];
      const after = new Chess(c.startFen).move({ from: first.slice(0, 2), to: first.slice(2, 4), promotion: first[4] });
      const rp = await evalPosition(after.after, c.g.startFen, ucis.concat(first), 14, { multipv: 2 });
      if (P.cur !== c) return;
      r = judgePuzzle(c.pz.type, c.startFen, pos.lines, c.me, rp.lines);
    }
    if (r.ok) c.evals.set(c.startFen, Promise.resolve(pos));
  } catch { return; }
  if (P.cur !== c) return;
  saveVerdict(k, r);
  if (!r.ok) return dropCurrent();
  c.verified = true;
  if (c.pz.type === 'punish') c.target = Math.min(c.target, r.n);
  if (c.pz.type === 'fix') c.target = 1;
  showGameMove();
}

/** a candidate that doesn't hold up at a deeper look: drop it and move on */
function dropCurrent() {
  P.list.splice(P.idx, 1);
  if (S.settings.practice.mode === 'mix') { P.seen = new Set([...P.seen].filter((k) => P.list.some((pz) => key(pz) === k))); return nextMix(); }
  return startPuzzle(Math.min(P.idx, P.list.length - 1));
}

/** a "spot the threat" position found on the board: is there really a threat? (engine search with the move passed) */
async function verifyThreat(c) {
  c.state = 'verifying';
  renderPanel();
  if (!c.nf) return dropCurrent();
  let pos;
  try { pos = await evalPosition(c.nf, c.nf, [], 14); } catch { return; }
  if (P.cur !== c) return;
  const l = pos.lines[0];
  const t = l ? threatSummary(c.startFen, { pv: l.pv, eval: l.eval }, c.g.analysis.positions[c.k].eval) : null;
  if (!t || !t.significant) return dropCurrent();
  c.threat = t;
  c.fen = c.nf;
  c.state = 'waiting';
  renderPanel();
}

/** you played the opponent's side: is that their threat (or just as strong)? */
async function checkThreat(c, mv) {
  c.state = 'checking';
  renderPanel();
  const them = c.me === 'w' ? 'b' : 'w';
  let ok = mv.uci === c.threat.uci;
  if (!ok) {
    try {
      const pos = await evalPosition(mv.after, c.nf, [mv.uci], 12);
      if (P.cur !== c) return;
      ok = winFor(pos.eval, them) >= winFor(c.threat.eval, them) - 8;
    } catch { ok = false; }
  }
  if (P.cur !== c) return;
  if (!ok) {
    const prev = c.k > 0 ? c.g.moves[c.k - 1] : null;
    return wrong(mv, `${mv.san} isn't the threat.${prev ? ` Look at what ${prev.san} changed: which of your pieces does it attack, or which line does it open?` : ''}`, null);
  }
  c.spotted = { san: mv.san, exact: mv.uci === c.threat.uci };
  c.state = 'spotted';
  renderPanel();
  later(1300, () => meetStage(c));
}

/** back to the real position: now find a move that deals with the threat */
function meetStage(c) {
  if (P.cur !== c) return;
  c.stage = 'meet';
  c.fen = c.startFen;
  board.setPosition(c.startFen);
  const prev = c.k > 0 ? c.g.moves[c.k - 1] : null;
  board.setLastMove(prev ? { from: prev.from, to: prev.to } : null);
  board.setBadge(null);
  board.setArrows([]);
  board.setCircles([]);
  c.state = 'waiting';
  renderPanel();
}

/** how many of your moves the winning line needs before the advantage is "cashed in" */
function targetMoves(fen, pv, me, ev) {
  if (ev && ev.mate !== undefined && ev.mate !== 0 && (ev.mate > 0) === (me === 'w') && Math.abs(ev.mate) <= 5) return Math.abs(ev.mate);
  for (let n = 1; n <= 4; n++) {
    if (pv.length < 2 * n - 1) break;
    if (lineMaterial(fen, pv.slice(0, 2 * n), me, 2 * n).delta >= 2) return n;
  }
  return Math.max(1, Math.min(2, Math.ceil(pv.length / 2)));
}

/** engine eval of a puzzle position reached by `played` (defaults to the moves made so far) */
function evalAt(fen, played = P.cur.played) {
  const c = P.cur;
  if (!c.evals.has(fen)) {
    const moves = c.g.moves.slice(0, c.k).map((m) => m.uci).concat(played.map((m) => m.uci));
    c.evals.set(fen, evalPosition(fen, c.g.startFen, moves, DEPTH));
  }
  return c.evals.get(fen);
}
const evalOf = (fen) => evalAt(fen);

async function onUserMove(from, to, promotion) {
  const c = P.cur;
  if (!c || c.state !== 'waiting') return;
  if (spotting(c) && spotFenFor(c, from) === c.startFen) {
    // you went straight to your own move: skip showing the threat (it's shown with the result)
    c.stage = 'meet';
    c.fen = c.startFen;
    c.spotted = { shown: true, skipped: true };
  }
  let m;
  try { m = new Chess(c.fen).move({ from, to, promotion: promotion || 'q' }); } catch { return; }
  const mv = { san: m.san, uci: m.lan, from: m.from, to: m.to, captured: m.captured || null, before: c.fen, after: m.after };
  playMoveSound(mv);
  c.wrongWhy = null;
  board.setArrows([]);
  board.setCircles([]);
  board.setBadge(null);
  board.setPosition(mv.after);
  board.setLastMove({ from: mv.from, to: mv.to });

  if ((c.pz.type === 'defend' || c.pz.type === 'attack') && c.played.length === 0) return checkCritical(c, mv);
  if (c.pz.type === 'threat' && c.stage === 'spot') return checkThreat(c, mv);
  // the game move only counts as wrong if it was wrong (a threat puzzle can come from a move that was fine)
  if (c.played.length === 0 && mv.uci === c.g.moves[c.k].uci && (c.pz.type !== 'threat' || ['inaccuracy', 'mistake', 'blunder', 'miss'].includes(c.g.analysis.moves[c.k].cls))) {
    const a = c.g.analysis;
    const j = judgeMove(c.startFen, mv.uci, a.positions[c.k], a.positions[c.k + 1], { userColor: c.me, noSpoiler: true });
    return wrong(mv, 'That is the move you played in the game.', j);
  }

  c.state = 'checking';
  renderPanel();
  const before = await evalOf(c.fen);
  if (P.cur !== c) return;
  const best = before.lines[0];
  const bestWin = winFor(best ? best.eval : before.eval, c.me);
  const line = before.lines.find((l) => l.pv[0] === mv.uci);
  const isCheckmate = new Chess(mv.after).isCheckmate();
  let afterEval = isCheckmate ? { mate: 0, winner: c.me } : line ? line.eval : null;
  let afterPos = null;
  const playedThen = c.played.concat(mv);
  if (!afterEval) { afterPos = await evalAt(mv.after, playedThen); if (P.cur !== c) return; afterEval = afterPos.eval; }
  const win = winFor(afterEval, c.me);
  const oneMove = c.pz.type === 'fix' || c.pz.type === 'threat';
  const ok = mv.uci === (best && best.pv[0]) || (bestWin - win < ACCEPT_LOSS && (oneMove || win >= 60));
  if (!ok) {
    // explain why it fails (without giving away the answer)
    let j = null;
    if (!isCheckmate) {
      const Q = afterPos || await evalAt(mv.after, playedThen);
      if (P.cur !== c) return;
      j = judgeMove(c.fen, mv.uci, before, Q, { userColor: c.me, noSpoiler: true });
    }
    const why = j && !['best', 'excellent', 'good', 'great', 'brilliant'].includes(j.cls) ? '' : c.pz.type === 'punish' ? ' It is playable, but it lets most of your advantage slip.' : '';
    return wrong(mv, `${mv.san} isn't it (${formatEval(afterEval)}).${why}`, j);
  }

  c.played.push(mv);
  c.fen = mv.after;
  c.userMoves++;
  c.lastGood = { mv, isBest: mv.uci === (best && best.pv[0]), bestSan: best ? sanLine(mv.before, [best.pv[0]], 1)[0] : null };
  if (oneMove || isCheckmate) return solved();
  // punish: the move count is only a minimum — keep going until the win is clear and nothing of yours hangs
  const clear = clearlyWon(c, afterEval);
  if ((c.userMoves >= c.target && (clear || c.verified)) || (c.userMoves >= MAX_PUNISH_MOVES && winFor(afterEval, c.me) >= 75)) return solved();
  if (c.userMoves >= c.target && !clear) c.extra = true;

  // the opponent defends with the engine's best reply
  c.state = 'opponent';
  renderPanel();
  // fresh, deeper search of the actual position for the opponent's reply (later moves of an earlier engine line
  // get far less search effort and can be weak)
  let replyUci = null;
  try {
    const moves = c.g.moves.slice(0, c.k).map((m) => m.uci).concat(playedThen.map((m) => m.uci));
    const key = levelKey(S.settings.practice.pzLevel, 'max');
    if (key !== 'max') {
      // a human-like defender (Maia at that rating)
      const replies = playedThen.filter((m) => m.reply);
      replyUci = await opponentMove(mv.after, key, { history: maiaHistory(c.g.startFen, moves), rootFen: c.g.startFen, ucis: moves, lastOwn: replies[replies.length - 1], lastYours: mv });
    }
    if (!replyUci) {
      const deep = await evalPosition(mv.after, c.g.startFen, moves, REPLY_DEPTH);
      replyUci = deep.lines[0]?.pv[0] || null;
    }
  } catch { /* engine busy */ }
  if (!replyUci) replyUci = (afterPos || await evalAt(mv.after, playedThen)).lines[0]?.pv[0];
  if (P.cur !== c) return;
  if (!replyUci) return solved();
  later(500, () => {
    const r = new Chess(c.fen).move({ from: replyUci.slice(0, 2), to: replyUci.slice(2, 4), promotion: replyUci[4] });
    const rm = { san: r.san, uci: r.lan, from: r.from, to: r.to, captured: r.captured || null, before: c.fen, after: r.after, reply: true };
    c.played.push(rm);
    c.fen = rm.after;
    board.setPosition(rm.after);
    board.setLastMove({ from: rm.from, to: rm.to });
    playMoveSound(rm);
    c.state = 'waiting';
    evalOf(c.fen); // warm up the engine for your next move
    renderPanel();
  });
}

/** the extra material is in the bag and the position is clearly winning */
async function checkCritical(c, mv) {
  c.state = 'checking';
  renderPanel();
  let ok = c.solutions.includes(mv.uci);
  let Q = null;
  if (!ok) {
    Q = await evalAt(mv.after, [mv]);
    if (P.cur !== c) return;
    ok = winFor(Q.eval, c.me) >= c.holdWin; // an equally good move the 3-line search didn't list
  }
  if (ok) {
    c.played.push(mv);
    c.fen = mv.after;
    c.userMoves = 1;
    c.lastGood = { mv, isBest: mv.uci === c.solutions[0] };
    return solved();
  }
  const j = judgeMove(c.startFen, mv.uci, c.deep, Q, { userColor: c.me, noSpoiler: true });
  const msg = c.pz.type === 'defend' ? `${mv.san} loses (${formatEval(Q.eval)}).` : `${mv.san} doesn't win (${formatEval(Q.eval)}).`;
  return wrong(mv, msg, j);
}

/**
 * Is the win clear yet? A forced mate, or: material actually won (≥ 2 points since the puzzle started),
 * a clearly winning evaluation (about +3 or more) and nothing of yours left hanging for the opponent to take back.
 */
function clearlyWon(c, ev) {
  if (ev && ev.mate !== undefined && ev.mate !== 0 && (ev.mate > 0) === (c.me === 'w')) return true;
  const b0 = parseFen(c.startFen).sq, b1 = parseFen(c.fen).sq;
  const m0 = material(b0), m1 = material(b1);
  const opp = c.me === 'w' ? 'b' : 'w';
  const gain = (m1[c.me] - m1[opp]) - (m0[c.me] - m0[opp]);
  const quiet = hangingPieces(b1, c.me).length === 0;
  return gain >= 2 && winFor(ev, c.me) >= 88 && quiet;
}

function wrong(mv, msg, judged) {
  const c = P.cur;
  c.tries++;
  c.state = 'wrong';
  c.msg = msg;
  // keep the explanation on screen until the next attempt
  c.wrongWhy = judged ? { san: mv.san, cls: judged.cls, comment: judged.comment } : null;
  if (judged) board.setBadge({ sq: mv.to, cls: judged.cls });
  renderPanel();
  later(1400, () => {
    if (P.cur !== c) return;
    board.setPosition(c.fen);
    const last = c.played[c.played.length - 1];
    board.setLastMove(last ? { from: last.from, to: last.to } : { from: c.g.moves[c.k - 1]?.from, to: c.g.moves[c.k - 1]?.to });
    c.state = 'waiting';
    if (c.played.length === 0) showGameMove(); else renderPanel();
  });
}

async function record(status) {
  const c = P.cur;
  await savePracticeResult(key(c.pz), { status, tries: c.tries, at: Date.now() });
}

function solved() {
  const c = P.cur;
  c.state = 'solved';
  setEvalVisible(true);
  board.setBadge({ sq: c.played[c.played.length - 1].to, cls: c.tries || c.helped ? 'good' : 'best' });
  record(c.helped ? 'failed' : 'solved');
  renderPanel();
}

async function showSolution() {
  const c = P.cur;
  if (!c || (c.state !== 'waiting' && c.state !== 'wrong')) return;
  c.helped = true;
  if (c.pz.type === 'threat' && c.stage === 'spot') {
    // play the threat out, then go back to meet it
    c.state = 'revealing';
    c.spotted = { shown: true };
    renderPanel();
    board.setArrows([]);
    board.setCircles([]);
    let fen = c.nf;
    board.setPosition(fen);
    const pv = c.threat.pv.slice(0, Math.max(1, c.threat.n));
    pv.forEach((u, j) => later(700 * (j + 1), () => {
      if (P.cur !== c) return;
      const r = new Chess(fen).move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
      fen = r.after;
      board.setPosition(fen);
      board.setLastMove({ from: r.from, to: r.to });
      playMoveSound(r);
    }));
    later(700 * (pv.length + 1) + 700, () => meetStage(c));
    return;
  }
  c.state = 'revealing';
  renderPanel();
  const pos = await evalOf(c.fen);
  if (P.cur !== c) return;
  const remaining = c.pz.type === 'fix' ? 1 : Math.max(3, (c.target - c.userMoves) * 2 - 1);
  const pv = pos.lines[0].pv.slice(0, Math.max(1, remaining));
  board.setArrows([]);
  board.setCircles([]);
  let fen = c.fen;
  pv.forEach((u, j) => later(700 * (j + 1), () => {
    if (P.cur !== c) return;
    const r = new Chess(fen).move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
    const mv = { san: r.san, uci: r.lan, from: r.from, to: r.to, captured: r.captured || null, before: fen, after: r.after, reply: j % 2 === 1, shown: true };
    fen = r.after;
    c.played.push(mv);
    c.fen = fen;
    board.setPosition(fen);
    board.setLastMove({ from: mv.from, to: mv.to });
    playMoveSound(mv);
    if (j === pv.length - 1) { c.state = 'failed'; record('failed'); setEvalVisible(true); renderPanel(); } else renderPanel();
  }));
}

function hint() {
  const c = P.cur;
  if (!c || c.state !== 'waiting') return;
  c.helped = true;
  if (c.pz.type === 'threat' && c.stage === 'spot') {
    // the piece that carries the threat
    c.hint = true;
    board.setCircles([{ sq: c.threat.uci.slice(0, 2), color: '#e2493b' }]);
    renderPanel();
    return;
  }
  evalOf(c.fen).then((pos) => {
    if (P.cur !== c || !pos.lines[0]) return;
    c.hint = true;
    board.setCircles([{ sq: pos.lines[0].pv[0].slice(0, 2), color: '#3fae5b' }]);
    renderPanel();
  });
}

function next() {
  const mode = S.settings.practice.mode;
  if (mode === 'mix') return nextMix();
  if (mode === 'lesson' && P.idx + 1 >= P.list.length) {
    toast('Lesson drill done!', 'ok');
    return goHome();
  }
  if (P.idx + 1 >= P.list.length) { toast('That was the last one — nice work!', 'ok'); buildList(); return startPuzzle(0); }
  startPuzzle(P.idx + 1);
}

// ---------------------------------------------------------------- panel

function renderPanel() {
  const body = $('#pzBody');
  const f = S.settings.practice;
  const counts = { new: 0, solved: 0, failed: 0 };
  for (const pz of P.list) { const r = practice.results[key(pz)]; counts[!r ? 'new' : r.status]++; }
  if (f.mode === 'mix') {
    const w = weakest(categoryStats(P.list), 2);
    renderSessionHead(`puzzle <b>${P.mixCount || 1}</b> · ${TYPE_LABEL[P.cur ? P.cur.pz.type : 'fix'] || ''}${w.length ? ` · focusing on ${w.map((x) => esc(categoryLabel(x.cat))).join(', ')}` : ''}`);
  } else renderSessionHead(P.list.length ? `puzzle <b>${P.idx + 1}</b> of ${P.list.length} (${counts.new} new)` : '');
  const summary = '';
  const c = P.cur;
  if (!c) {
    const analyzed = [...S.games.values()].filter((g) => g.analysis && colorOf(g)).length;
    body.innerHTML = summary + `<div class="pz-empty"><h3>No puzzles here yet</h3><p class="muted">${analyzed
      ? ({ fix: 'No mistakes or blunders in the games matching these filters. 🎉', punish: 'No missed chances found in the games matching these filters.',
          defend: 'No positions with a single saving move found in these games.', attack: 'No positions with a single hidden win found in these games.' }[f.mode] || 'Nothing here.')
      : 'Puzzles come from analyzed games. Fetch a player\'s games on the Games tab and analyze them first.'}</p></div>`;
    $('#pzTurn').textContent = '';
    return;
  }
  const g = c.g, a = g.analysis, gm = g.moves[c.k], r = a.moves[c.k];
  const prev = c.k > 0 ? g.moves[c.k - 1] : null, prevR = c.k > 0 ? a.moves[c.k - 1] : null;
  const side = c.me === 'w' ? 'White' : 'Black';
  const name = esc(c.me === 'w' ? g.white : g.black), oppName = esc(c.me === 'w' ? g.black : g.white);
  const num = (i) => { const n = (+g.startFen.split(' ')[5] || 1) + Math.floor((i + (g.startFen.split(' ')[1] === 'b' ? 1 : 0)) / 2); return g.moves[i].color === 'w' ? `${n}.` : `${n}...`; };
  const oppSide = c.me === 'w' ? 'Black' : 'White';
  const spottingNow = spotting(c);
  $('#pzTurn').innerHTML = `<span class="pc ${c.me}"></span><span>You're playing <b>${name}</b>${isMe(c.me === 'w' ? g.white : g.black) ? ' <span class="you">(you)</span>' : ''} (${side})${c.pz.type === 'punish' ? ` · find <b>${c.target}</b> move${c.target > 1 ? 's' : ''}` : ''}${spottingNow ? ` · first show <b>${oppSide}'s</b> threat (or play your move)` : ''}</span>`;
  const clsName = { inaccuracy: 'an inaccuracy', mistake: 'a mistake', blunder: 'a blunder', miss: 'a miss' };

  let prompt;
  if (c.pz.type === 'fix') {
    prompt = `In the game ${name} played <b>${num(c.k)}${esc(gm.san)}</b> ${badgeSvg(r.cls, 16)} here <span class="muted">(the dashed red arrow)</span>, which was ${clsName[r.cls] || 'not the best'}. <b>Find a better move.</b> Any good move counts.`;
    if (c.gameWhy && !['solved', 'failed'].includes(c.state)) prompt += `<div class="pz-why wrong-why" style="margin-top:10px"><div class="section-title">Why ${esc(gm.san)} was ${clsName[r.cls] || 'not the best'}</div><div class="coach-text">${renderComment(c.gameWhy, esc)}</div></div>`;
  } else if (c.pz.type === 'threat') {
    const lead = prev ? `${oppName} just played <b>${num(c.k - 1)}${esc(prev.san)}</b>.` : '';
    if (c.stage === 'spot') prompt = `${lead} Before you choose a move: <b>what does ${oppName} threaten?</b> Show it — move one of ${oppSide}'s pieces to play their most dangerous move. <span class="muted">(Or just play your own move to skip this step.)</span>`;
    else prompt = `<div class="result-ok">✓ ${c.spotted && c.spotted.shown ? 'The threat is' : c.spotted && !c.spotted.exact ? `${esc(c.spotted.san)} works too — the main threat is` : 'Right — the threat is'} ${renderComment(c.threat.ref, esc)} (${esc(c.threat.what)}).</div><b>Now find a move that deals with it.</b> Any good move counts.`;
  } else if (c.pz.type === 'defend') {
    prompt = `<b>${name} is in a tough spot.</b> Only one move holds here — every other move loses. <b>Find it.</b>`;
  } else if (c.pz.type === 'attack') {
    const n = c.solutions ? c.solutions.length : 1;
    prompt = `<b>${name} has a winning move here</b> — ${n === 2 ? 'only two moves win' : 'only one move wins'}, and it may be well hidden. <b>Find it.</b>`;
  } else {
    prompt = `${prev ? `${oppName} just played <b>${num(c.k - 1)}${esc(prev.san)}</b> ${prevR && CLASSES[prevR.cls] ? badgeSvg(prevR.cls, 16) : ''}` : `${name} has a winning chance here`} — and ${name} answered <b>${esc(gm.san)}</b> <span class="muted">(dashed red arrow)</span>, letting it slip. <b>Find the winning line</b> — at least ${c.target} move${c.target > 1 ? 's' : ''}; the opponent defends with its best moves, and the puzzle ends once the win is clear.`;
  }

  const nDots = Math.max(c.target, c.userMoves + (['solved', 'failed'].includes(c.state) ? 0 : 1));
  const lvKey = levelKey(S.settings.practice.pzLevel, 'max');
  const over = ['solved', 'failed'].includes(c.state);
  const moveNo = Math.min(c.userMoves + (over ? 0 : 1), nDots);
  const steps = c.pz.type === 'punish' ? `<div class="pz-progress">
      <span class="pz-moveno">${over ? `${c.userMoves} move${c.userMoves === 1 ? '' : 's'} played` : `Move <b>${moveNo}</b> of ${nDots}${c.extra ? '+' : ''}`}</span>
      <div class="pz-steps">${Array.from({ length: nDots }, (_, i) => `<span class="${i < c.userMoves ? 'done' : i === c.userMoves && !over ? 'now' : ''}"></span>`).join('')}</div>
      <label class="small muted pz-level" title="How the opponent defends. Stockfish at full strength finds the best defence every time; Maia defends like a human at that rating and can overlook your tactics.">Opponent <select data-pzlv>${Object.entries(LEVELS).map(([k, v]) => `<option value="${k}" ${k === lvKey ? 'selected' : ''}>${v.label}</option>`).join('')}</select></label>
    </div>` : '';
  const playedLine = c.played.length ? `<div class="var-line">${esc(numberedLine(c.startFen, c.played.map((m) => m.san)))}</div>` : '';

  let status = '';
  if (c.state === 'checking') status = '<div class="muted">Checking your move…</div>';
  else if (c.state === 'verifying' || c.state === 'intro' && (c.pz.type === 'defend' || c.pz.type === 'attack')) status = `<div class="muted">${c.pz.type === 'threat' ? 'Checking what the opponent threatens…' : 'Double-checking this position with a deeper search…'}</div>`;
  else if (c.state === 'spotted') status = '';
  else if (c.state === 'opponent') status = `<div class="result-ok">✓ ${esc(c.lastGood.mv.san)} — good! ${oppName} is thinking…</div>`;
  else if (c.state === 'waiting' && c.userMoves > 0) status = `<div class="result-ok">✓ ${esc(c.played[c.played.length - 2]?.san || '')} is right. ${oppName} replied <b>${esc(c.played[c.played.length - 1].san)}</b> — ${c.extra ? 'keep going: the win isn\'t fully clear yet (win the material cleanly / make your pieces safe).' : 'keep going!'}</div>`;
  else if (c.state === 'wrong' && !c.wrongWhy) status = `<div class="result-bad">✕ ${esc(c.msg)}</div>`;
  else if (c.state === 'revealing') status = '<div class="muted">Showing the solution…</div>';
  else if (c.state === 'solved' || c.state === 'failed') {
    let head;
    if (c.state === 'failed') head = '<div class="result-bad">Here is the solution — this one goes back in the queue.</div>';
    else {
      const lg = c.lastGood;
      head = `<div class="result-ok">✓ Solved${c.tries || c.helped ? '' : ' on the first try'}!${c.pz.type === 'fix' && lg && !lg.isBest && lg.bestSan ? ` ${esc(lg.mv.san)} works; the engine's top choice was <b>${esc(lg.bestSan)}</b>.` : ''}</div>`;
      if (c.pz.type === 'punish') {
        const mat = lineMaterial(c.startFen, c.played.map((m) => m.uci), c.me, 20);
        if (mat.delta >= 1) head += `<div class="coach-text">You won ${materialWords(mat.gained, mat.lost, mat.delta)}.</div>`;
      }
    }
    if (c.pz.type === 'defend' || c.pz.type === 'attack') { status = head + criticalExplanation(c); }
    const gameBad = !!clsName[r.cls];
    let why = c.pz.type === 'defend' || c.pz.type === 'attack' || (c.pz.type === 'threat' && !gameBad) ? '' : r.comment ? `<div class="coach-text pz-why"><div class="section-title">Why ${esc(gm.san)} was ${clsName[r.cls] || 'not best'}</div>${renderComment(r.comment.replace(/^.*?\.\s/, ''), esc)}</div>` : '';
    if (c.pz.type === 'threat') why = `<div class="coach-text pz-why">In the game ${name} played <b>${esc(gm.san)}</b> ${badgeSvg(r.cls, 15)} — ${gameBad ? 'and the threat cost the game something:' : 'which dealt with it.'}</div>` + why;
    if (c.pz.type !== 'defend' && c.pz.type !== 'attack') status = head + why;
  }

  if ((c.state === 'wrong' || c.state === 'waiting') && c.wrongWhy) {
    const w = c.wrongWhy;
    status = `<div class="result-bad">✕ ${esc(c.msg)}</div><div class="pz-why wrong-why"><div class="lv-cls">${badgeSvg(w.cls, 18)}<b style="color:${CLASSES[w.cls].color}">Why ${esc(w.san)} doesn't work</b></div><div class="coach-text">${renderComment(w.comment.replace(/^.*?\.\s/, ''), esc)}</div></div>`;
  }
  const working = ['waiting', 'wrong'].includes(c.state);
  const done = ['solved', 'failed'].includes(c.state);
  const tc = g.timeControl ? fmtTc(g.timeControl) : g.timeClass;
  body.innerHTML = `${summary}
    ${playersHeader(g, c.me)}
    <div class="pz-prompt">${prompt}</div>
    ${steps}${playedLine}
    <div class="pz-status">${status}</div>
    <div class="pz-actions">
      ${working ? `<button class="btn" data-p="hint">Hint</button><button class="btn" data-p="solution">Show solution</button><button class="btn ghost" data-p="skip">Skip ▶</button>` : ''}
      ${done ? `<button class="btn primary" data-p="next">Next puzzle ▶</button><button class="btn" data-p="again">Try again</button>${c.played.length ? '<button class="btn ghost" data-p="viewer">Replay</button>' : ''}` : ''}
      <span class="spacer"></span>
      <button class="btn ghost" data-p="analyze" title="Open the whole game in the Analysis tab at this position${c.played.length ? ', with your moves as a variation' : ''}">Open in Analysis ↗</button>
    </div>`;
  $$('[data-p]', body).forEach((b) => b.addEventListener('click', () => action(b.dataset.p)));
  $$('[data-pzlv]', body).forEach((sel) => sel.addEventListener('change', () => { S.settings.practice.pzLevel = sel.value; saveSettings(); }));
  bindLinks(body);
}

/**
 * Name bars above and below the practice board: each side's username, rating and colour, "(you)" for your own
 * accounts, and the side being played in bold with a "playing" tag. The bottom bar is the board's bottom side.
 */
// captured pieces and material count on the name bars, like the Analysis board
const MAT = { g: null, fen: null };
function updateMaterial(fen) {
  MAT.fen = fen || MAT.fen;
  if (!MAT.g || !MAT.fen) return;
  const { caps, diff } = capturedBy(MAT.fen, MAT.g.startFen);
  for (const col of ['w', 'b']) {
    const el = $(`#view-practice .caps[data-caps="${col}"]`);
    if (!el) continue;
    const d = col === 'w' ? diff : -diff;
    el.innerHTML = caps[col].map((p) => `<svg viewBox="0 0 40 40"><use href="assets/pieces.svg#${p}"></use></svg>`).join('') + (d > 0 ? `<span>+${d}</span>` : '');
  }
}

export function setPlayers(g, me) {
  MAT.g = g;
  const bar = (col) => {
    if (!g) return '';
    const n = col === 'w' ? g.white : g.black, e = col === 'w' ? g.whiteElo : g.blackElo;
    return `<span class="pc ${col}"></span><span class="pz-bar-name ${col === me ? 'me' : ''}">${esc(n)}</span>${isMe(n) ? '<span class="you">(you)</span>' : ''}
      ${e ? `<span class="muted">${e}</span>` : ''}<span class="muted small">${col === 'w' ? 'White' : 'Black'}</span>
      ${col === me ? '<span class="pz-bar-tag">playing</span>' : ''}<span class="caps" data-caps="${col}"></span>`;
  };
  const bottom = board.orientation;
  $('#pzBottom').innerHTML = bar(bottom);
  $('#pzTop').innerHTML = bar(bottom === 'w' ? 'b' : 'w');
  updateMaterial();
}

/** who played: both players with ratings, result, date, time control and opening; the side being played is highlighted */
export function playersHeader(g, me) {
  const p = (col) => {
    const n = col === 'w' ? g.white : g.black, e = col === 'w' ? g.whiteElo : g.blackElo;
    return `<span class="pz-pl ${col === me ? 'me' : ''}"><span class="pc ${col}"></span>${esc(n)}${isMe(n) ? ' <span class="you">(you)</span>' : ''}${e ? ` <span class="muted">${e}</span>` : ''}</span>`;
  };
  const res = { '1-0': '1–0', '0-1': '0–1', '1/2-1/2': '½–½' }[g.result] || '';
  const op = g.analysis && g.analysis.summary && g.analysis.summary.opening ? g.analysis.summary.opening.name : '';
  const tc = g.timeControl ? fmtTc(g.timeControl) : g.timeClass;
  return `<div class="pz-players"><div class="pz-pls">${p('w')}<span class="muted">vs</span>${p('b')}${res ? `<span class="res draw">${res}</span>` : ''}</div>
    <div class="muted small">${fmtDate(g.date)} · ${TC_ICON[g.timeClass] || ''} ${esc(tc)}${op ? ` · ${esc(op)}` : ''}</div></div>`;
}

/** after an "Only move" / "Find the win" puzzle: why the move works and what the alternatives run into */
function criticalExplanation(c) {
  const lines = c.deep ? c.deep.lines : [];
  const best = lines[0];
  let html = '';
  try {
    const mv = c.played[0];
    const j = judgeMove(c.startFen, best.pv[0], c.deep, { eval: best.eval, lines: [{ eval: best.eval, pv: best.pv.slice(1) }] }, { userColor: c.me });
    const sanBest = sanLine(c.startFen, [best.pv[0]], 1)[0];
    html += `<div class="coach-text pz-why"><div class="section-title">Why ${esc(sanBest)} ${c.pz.type === 'defend' ? 'holds' : 'wins'}</div>${renderComment(j.comment.replace(/^.*?\.\s/, ''), esc) || ''}
      <div>Engine: <b>${formatEval(best.eval)}</b> after ${renderComment(lineRef(c.startFen, best.pv.slice(0, 8), numberedLine(c.startFen, sanLine(c.startFen, best.pv, 6))), esc)}</div></div>`;
    void mv;
  } catch { /* nothing to add */ }
  const others = lines.filter((l) => !c.solutions.includes(l.pv[0])).slice(0, 2);
  if (others.length) {
    html += `<div class="coach-text pz-why"><div class="section-title">${c.pz.type === 'defend' ? 'Other moves lose' : 'Other moves don\'t win'}</div>${others.map((l) => {
      const san = sanLine(c.startFen, [l.pv[0]], 1)[0];
      return `<div>${renderComment(lineRef(c.startFen, l.pv.slice(0, 8), san), esc)} → <b>${formatEval(l.eval)}</b></div>`;
    }).join('')}</div>`;
  }
  return html;
}

function nextMix() {
  let i = pickMix();
  if (i < 0) { P.seen.clear(); i = pickMix(); } // went through everything: start another round
  if (i < 0) return startPuzzle(-1);
  P.mixCount = (P.mixCount || 0) + 1;
  P.seen.add(key(P.list[i]));
  startPuzzle(i);
}

function action(a) {
  const c = P.cur;
  if (a === 'hint') hint();
  else if (a === 'solution') showSolution();
  else if (a === 'skip' || a === 'next') next();
  else if (a === 'again') startPuzzle(P.idx);
  else if (a === 'analyze') openAnalysis(c.g, c.k, c.played.map((m) => m.uci));
  else if (a === 'viewer') openViewer({ fen: c.startFen, ucis: c.played.map((m) => m.uci), title: 'Your solution', idx: c.played.length });
}

/** jump straight to the Practice tab with the given filters */
export function practiceWith({ tc, period }) {
  S.settings.practice = { ...(S.settings.practice || { mode: 'fix' }), tc, period };
  saveSettings();
  P.cur = null;
  location.hash = '#/practice';
}


/** current puzzle (read-only; handy for debugging from the console) */
export const currentPuzzle = () => P.cur;
