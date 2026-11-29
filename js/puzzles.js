// Puzzles tab: Lichess puzzles (bundled subset, data/puzzles.json) with a local rating and streak, plus the
// Board Vision and Drills modes from vision.js (they share this tab's board).
import { Chess } from '../vendor/chess.js';
import { $, $$, esc, toast, playMoveSound } from './state.js';
import { Store } from './storage.js';
import { Board } from './board.js';
import { initVision, showVision, leaveVision } from './vision.js';

const KEY = 'puzzleProgress';
const BANDS = [['auto', 'Around my rating'], ['600-900', '600 – 900'], ['900-1200', '900 – 1200'], ['1200-1500', '1200 – 1500'],
  ['1500-1800', '1500 – 1800'], ['1800-2100', '1800 – 2100'], ['2100-2400', '2100 – 2400'], ['2400-3000', '2400+']];
const DEF = { rating: 1200, rd: 300, n: 0, solved: 0, failed: 0, streak: 0, best: 0, done: {}, order: [], band: 'auto', theme: '', mode: 'puzzles' };

let board = null, data = null, loading = null, prog = null, ctx = null;
let P = null; // the current puzzle
let timer = 0;

export const humanTheme = (t) => t.replace(/([a-z])([A-Z0-9])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase());

/** the bundled puzzle subset: {themes:[…], puzzles:[[id, fen4, moves, rating, [themeIdx…]]…]} */
export function loadPuzzleData() {
  if (data) return Promise.resolve(data);
  if (!loading) loading = fetch('data/puzzles.json').then((r) => { if (!r.ok) throw new Error('puzzles.json ' + r.status); return r.json(); }).then((d) => (data = d));
  return loading;
}

async function loadProgress() {
  if (prog) return prog;
  let s = null;
  try { s = await Store.get(KEY); } catch { /* no storage */ }
  prog = { ...structuredClone(DEF), ...(s || {}) };
  return prog;
}
const save = () => Store.set(KEY, prog).catch(() => {});

// ---------------------------------------------------------------- init / routing

export function initPuzzles() {
  const root = $('#view-puzzles');
  board = new Board($('#pzlBoard'), {
    onMove: (f, t, p) => (prog.mode === 'puzzles' ? onUserMove(f, t, p) : ctx.hooks.onMove?.(f, t, p)),
    turnColor: () => (prog.mode !== 'puzzles' ? 'wb' : P ? P.user : 'w'),
    legalDests: (sq) => {
      if (prog.mode !== 'puzzles') return ctx.hooks.legalDests ? ctx.hooks.legalDests(sq) : [];
      if (!P || P.state !== 'play' || P.busy || P.chess.turn() !== P.user) return [];
      try { return P.chess.moves({ square: sq, verbose: true }).map((m) => m.to); } catch { return []; }
    },
  });
  board.canDraw = () => prog.mode === 'puzzles'; // arrows help while solving, but not in Board Vision / Drills
  ctx = { hooks: {}, board, body: $('#pzlBody'), turn: $('#pzlTurn'), palette: $('#pzlPalette'), loadPuzzleData, progress: loadProgress, save, humanTheme };
  initVision(ctx);
  $('#pzlModes').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-m]');
    if (b) setMode(b.dataset.m);
  });
  $('#pzlFlip').addEventListener('click', () => board.flip());
  root.addEventListener('click', (e) => {
    const b = e.target.closest('[data-pa]');
    if (b) action(b.dataset.pa);
  });
  root.addEventListener('change', (e) => {
    if (e.target.id === 'pzlBand') { prog.band = e.target.value; save(); nextPuzzle(); }
    if (e.target.id === 'pzlThemeSel') { prog.theme = e.target.value; save(); nextPuzzle(); }
  });
}

export async function showPuzzles() {
  await loadProgress();
  setMode(prog.mode || 'puzzles');
}

function setMode(m) {
  clearTimeout(timer);
  prog.mode = m; save();
  $$('#pzlModes button').forEach((b) => b.classList.toggle('on', b.dataset.m === m));
  const isPz = m === 'puzzles';
  $('#view-puzzles').classList.toggle('no-board', m === 'drills');
  if (!isPz) { board.setInteractive(false); board.clearUserDrawings(); }
  if (m === 'puzzles') { ctx.palette.classList.add('hidden'); leaveVision(); board.setInteractive(true); board.setCircles([]); board.setArrows([]); board.setLastMove(null); startOrResume(); }
  else showVision(m);
}

// ---------------------------------------------------------------- picking

async function nextPuzzle() {
  try { await loadPuzzleData(); } catch (e) { ctx.body.innerHTML = `<div class="pz-empty muted">Could not load the puzzle set (${esc(e.message)}).</div>`; return; }
  let lo = 0, hi = 4000;
  if (prog.band === 'auto') { lo = prog.rating - 150; hi = prog.rating + 150; }
  else [lo, hi] = prog.band.split('-').map(Number);
  const tIdx = prog.theme ? data.themes.indexOf(prog.theme) : -1;
  let pool = data.puzzles.filter((p) => p[3] >= lo && p[3] < hi && (tIdx < 0 || p[4].includes(tIdx)));
  if (prog.band === 'auto' && pool.length < 15) { // thin around the edges of the set: widen
    const sorted = data.puzzles.filter((p) => tIdx < 0 || p[4].includes(tIdx)).sort((a, b) => Math.abs(a[3] - prog.rating) - Math.abs(b[3] - prog.rating));
    pool = sorted.slice(0, 40);
  }
  if (!pool.length) { toast('No puzzles for that filter'); return; }
  const fresh = pool.filter((p) => !(p[0] in prog.done));
  const src = fresh.length ? fresh : pool;
  startPuzzle(src[Math.floor(Math.random() * src.length)]);
}

function startOrResume() {
  if (P && P.state === 'play') {
    board.setOrientation(P.user); board.setPosition(P.chess.fen(), { animate: false }); board.setLastMove(null);
    render(); return;
  }
  nextPuzzle();
}

// ---------------------------------------------------------------- playing

function startPuzzle(p) {
  clearTimeout(timer);
  const chess = new Chess(p[1] + ' 0 1');
  const moves = p[2].split(' ');
  const user = chess.turn() === 'w' ? 'b' : 'w'; // the first move is the opponent's
  P = { p, chess, moves, idx: 0, user, state: 'play', busy: true, failed: false, hints: 0, startFen: chess.fen(), recorded: false };
  board.setOrientation(user);
  board.setInteractive(true);
  board.setCircles([]); board.setArrows([]); board.setLastMove(null); board.setCheck(null);
  board.setPosition(P.startFen, { animate: false });
  render();
  timer = setTimeout(() => { playUci(moves[0]); P.idx = 1; P.busy = false; render(); }, 650);
}

function playUci(u) {
  const m = P.chess.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
  board.setPosition(P.chess.fen());
  board.setLastMove({ from: m.from, to: m.to });
  board.setCheck(P.chess.inCheck() ? kingSq(P.chess) : null);
  playMoveSound(m);
  return m;
}

function kingSq(c) {
  const t = c.turn();
  for (const row of c.board()) for (const x of row) if (x && x.type === 'k' && x.color === t) return x.square;
  return null;
}

function onUserMove(from, to, promo) {
  if (!P || P.state !== 'play' || P.busy) return false;
  const uci = from + to + (promo || '');
  const expect = P.moves[P.idx];
  let probe = null;
  try { probe = new Chess(P.chess.fen()); } catch { return false; }
  let m = null;
  try { m = probe.move({ from, to, promotion: promo }); } catch { m = null; }
  if (!m) { // not a legal move at all: just snap back
    P.failed = true;
    board.setPosition(P.chess.fen(), { animate: false });
    flash('bad', 'Not the move. Try again, or ask for a hint.');
    render();
    return false;
  }
  let ok = uci === expect || (expect.length === 5 && !promo && uci + 'q' === expect);
  if (!ok) ok = probe.isCheckmate(); // any other mating move is just as good
  if (!ok) { showWrongMove(m, probe); return false; }
  try { const m = P.chess.move({ from, to, promotion: promo || (expect.length === 5 ? expect[4] : undefined) }); board.setPosition(P.chess.fen(), { animate: false }); board.setLastMove({ from: m.from, to: m.to }); board.setCheck(P.chess.inCheck() ? kingSq(P.chess) : null); playMoveSound(m); } catch { return false; }
  board.setCircles([]); board.setArrows([]);
  P.msg = null;
  P.idx++;
  if (P.idx >= P.moves.length || P.chess.isCheckmate()) { solved(); return true; }
  P.busy = true;
  render();
  timer = setTimeout(() => { playUci(P.moves[P.idx]); P.idx++; P.busy = false; render(); }, 450);
  return true;
}

/** a legal wrong move is played on the board, marked, then taken back after a moment so the user can retry */
function showWrongMove(m, after) {
  P.failed = true;
  P.busy = true;
  clearTimeout(timer);
  board.setInteractive(false);
  const prevLast = board.lastMove;
  board.setPosition(after.fen());
  board.setLastMove({ from: m.from, to: m.to });
  board.setCheck(after.inCheck() ? kingSq(after) : null);
  board.setBadge({ sq: m.to, cls: 'miss' });
  playMoveSound(m);
  flash('bad', 'Not the move: try again');
  render();
  timer = setTimeout(() => {
    board.setBadge(null);
    board.setPosition(P.chess.fen());
    board.setLastMove(prevLast);
    board.setCheck(P.chess.inCheck() ? kingSq(P.chess) : null);
    board.setInteractive(true);
    P.busy = false;
    render();
  }, 800);
}

function flash(kind, text) { P.msg = { kind, text }; }

function solved() {
  P.state = 'solved'; P.busy = false;
  record(P.failed ? 0 : P.hints ? 0.5 : 1);
  flash('ok', P.failed ? 'Solved, after a miss.' : P.hints ? 'Solved with a hint.' : 'Solved!');
  render();
}

/** Glicko-lite: the rating moves by K·(score − expected), K shrinking as the deviation does */
function record(score) {
  if (P.recorded) return;
  P.recorded = true;
  const exp = 1 / (1 + 10 ** ((P.p[3] - prog.rating) / 400));
  const K = 10 + prog.rd / 6;
  const before = prog.rating;
  prog.rating = Math.max(100, Math.round(prog.rating + K * (score - exp)));
  prog.rd = Math.max(60, prog.rd * 0.97);
  prog.n++;
  if (score >= 1) { prog.solved++; prog.streak++; prog.best = Math.max(prog.best, prog.streak); } else { if (score > 0) prog.solved++; else prog.failed++; prog.streak = 0; }
  prog.done[P.p[0]] = score >= 1 ? 1 : 0;
  prog.order.push(P.p[0]);
  if (prog.order.length > 6000) delete prog.done[prog.order.shift()];
  P.delta = prog.rating - before;
  save();
}

function action(a) {
  if (prog.mode !== 'puzzles' || !P) return;
  if (a === 'next') { nextPuzzle(); return; }
  if (a === 'retry') { startPuzzle(P.p); return; }
  if (P.state !== 'play' || P.busy) return;
  if (a === 'hint') {
    const u = P.moves[P.idx];
    P.hints = Math.max(P.hints, 1);
    P.hintLevel = (P.hintLevel || 0) + 1;
    if (P.hintLevel === 1) board.setCircles([{ sq: u.slice(0, 2), color: '#3fae5b' }]);
    else board.setArrows([{ from: u.slice(0, 2), to: u.slice(2, 4), color: '#3fae5b' }]);
    flash('info', P.hintLevel === 1 ? 'Move the highlighted piece.' : 'That is the move.');
    render();
  } else if (a === 'solution') {
    P.failed = true; record(0); P.state = 'shown'; P.busy = true;
    board.setCircles([]); board.setArrows([]);
    flash('bad', 'Solution:');
    render();
    const step = () => {
      if (P.idx >= P.moves.length) { P.busy = false; render(); return; }
      playUci(P.moves[P.idx]); P.idx++; render();
      timer = setTimeout(step, 800);
    };
    timer = setTimeout(step, 400);
  }
}

// ---------------------------------------------------------------- panel

function render() {
  if (prog.mode !== 'puzzles' || !P) return;
  const side = P.user === 'w' ? 'White' : 'Black';
  ctx.turn.innerHTML = P.state === 'play' ? `<b>${side} to move</b> <span class="muted small">find the best move</span>` : '';
  const themes = data ? data.themes : [];
  const counts = new Map();
  if (data) for (const p of data.puzzles) for (const t of p[4]) counts.set(t, (counts.get(t) || 0) + 1);
  const themeOpts = themes.map((t, i) => [t, counts.get(i) || 0]).filter((x) => x[1] >= 20).sort((a, b) => humanTheme(a[0]).localeCompare(humanTheme(b[0])));
  const pct = prog.n ? Math.round((prog.solved / prog.n) * 100) : 0;
  const over = P.state !== 'play';
  const msg = P.msg ? `<div class="pzl-msg ${P.msg.kind}">${esc(P.msg.text)}${P.delta != null && over && P.state === 'solved' ? ` <span class="muted">rating ${P.delta >= 0 ? '+' : ''}${P.delta}</span>` : ''}</div>` : '';
  const sol = P.state === 'shown' || P.state === 'solved' ? '' : '';
  ctx.body.innerHTML = `
    <div class="pzl-stats">
      <div><span class="pzl-big">${prog.rating}</span><span class="muted small">your rating</span></div>
      <div><span class="pzl-big">${prog.streak}</span><span class="muted small">streak (best ${prog.best})</span></div>
      <div><span class="pzl-big">${prog.solved}/${prog.n}</span><span class="muted small">solved${prog.n ? ` · ${pct}%` : ''}</span></div>
    </div>
    <div class="pzl-filters">
      <label>Rating <select id="pzlBand">${BANDS.map(([v, l]) => `<option value="${v}" ${prog.band === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <label>Theme <select id="pzlThemeSel"><option value="">Any</option>${themeOpts.map(([t, n]) => `<option value="${esc(t)}" ${prog.theme === t ? 'selected' : ''}>${esc(humanTheme(t))} (${n})</option>`).join('')}</select></label>
    </div>
    <div class="pzl-card">
      <div class="pzl-line"><b>Puzzle ${esc(P.p[0])}</b> <span class="muted">${over ? 'rated ' + P.p[3] : 'rating hidden until solved'}</span></div>
      ${msg}
      ${over ? `<div class="pzl-tags">${P.p[4].map((i) => `<span>${esc(humanTheme(data.themes[i]))}</span>`).join('')}</div>
      <a class="small" target="_blank" rel="noopener" href="https://lichess.org/training/${esc(P.p[0])}">Open on Lichess</a>` : ''}
      ${P.state === 'shown' ? `<div class="pzl-sol mono">${esc(solutionSan())}</div>` : ''}
    </div>
    <div class="pzl-actions">
      ${over ? '' : `<button class="btn" data-pa="hint" ${P.busy ? 'disabled' : ''}>Hint</button><button class="btn" data-pa="solution" ${P.busy ? 'disabled' : ''}>Show solution</button>`}
      <button class="btn" data-pa="retry">Retry</button>
      <button class="btn primary" data-pa="next">Next puzzle</button>
    </div>
    <div class="muted small">Puzzles from the <a href="https://database.lichess.org/#puzzles" target="_blank" rel="noopener">Lichess open puzzle database</a> (CC0). Rating counts only the first attempt; a hint scores half.</div>${sol}`;
}

function solutionSan() {
  const c = new Chess(P.startFen);
  const out = [];
  for (const u of P.moves) { try { out.push(c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] }).san); } catch { break; } }
  return out.join(' ');
}
