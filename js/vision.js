// Board Vision (calculate a move sequence in your head, then rebuild the position) and square drills.
// Shares the board of the Puzzles tab (see puzzles.js, which passes `ctx`).
import { Chess } from '../vendor/chess.js';
import { S, esc } from './state.js';

const FILES = 'abcdefgh';
const PIECES = ['wk', 'wq', 'wr', 'wb', 'wn', 'wp', 'bk', 'bq', 'br', 'bb', 'bn', 'bp'];
const NAMES = { k: 'king', q: 'queen', r: 'rook', b: 'bishop', n: 'knight', p: 'pawn' };
const pname = (c) => (c[0] === 'w' ? 'white ' : 'black ') + NAMES[c[1]];
const SQUARES = [...FILES].flatMap((f) => [1, 2, 3, 4, 5, 6, 7, 8].map((r) => f + r));
const EMPTY = '8/8/8/8/8/8/8/8 w - - 0 1';
const VDEF = { plies: 8, source: 'both', variant: 'rebuild', caps: true, start: 'start', reveal: 'all', hide: false, rounds: 0, accSum: 0, perfect: 0 };
const piece = (c) => `<svg viewBox="0 0 40 40"><use href="assets/pieces.svg#${c}"></use></svg>`;
const rnd = (n) => Math.floor(Math.random() * n);
const pick = (a) => a[rnd(a.length)];
const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = rnd(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };

let ctx = null, board = null, V = null, R = null, D = null, mode = 'vision', tool = null;

// ---------------------------------------------------------------- helpers

function parsePlacement(fen) {
  const map = new Map();
  fen.split(' ')[0].split('/').forEach((row, r) => {
    let f = 0;
    for (const ch of row) {
      if (/\d/.test(ch)) f += +ch;
      else { map.set(FILES[f] + (8 - r), (ch === ch.toUpperCase() ? 'w' : 'b') + ch.toLowerCase()); f++; }
    }
  });
  return map;
}

function toFen(map) {
  const rows = [];
  for (let r = 8; r >= 1; r--) {
    let s = '', e = 0;
    for (const f of FILES) {
      const c = map.get(f + r);
      if (!c) { e++; continue; }
      if (e) { s += e; e = 0; }
      s += c[0] === 'w' ? c[1].toUpperCase() : c[1];
    }
    rows.push(s + (e || ''));
  }
  return rows.join('/') + ' w - - 0 1';
}

function numbered(fen, sans) {
  const [, turn, , , , full] = fen.split(' ');
  let n = +full || 1, white = turn === 'w';
  return sans.map((s, i) => {
    const t = white ? `${n}.` : i === 0 ? `${n}...` : '';
    if (!white) n++;
    white = !white;
    return { n: t, san: s };
  });
}

// ---------------------------------------------------------------- init / mode switching

const INIT_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const LEVELS = [[4, 'Easy', '4 plies'], [8, 'Medium', '8 plies'], [12, 'Hard', '12 plies'], [16, 'Expert', '16+ plies']];
const STEPS = ['Memorize', 'Calculate', 'Answer', 'Result'];
let layer = null, optsOpen = false;

export function initVision(c) {
  ctx = c; board = c.board;
  c.hooks.legalDests = () => { const a = []; a.includes = () => true; return a; }; // free placement: drop anywhere
  c.hooks.onMove = onEditMove;
  const root = board.root;
  layer = document.createElement('div');
  layer.className = 'vz-layer';
  root.appendChild(layer);
  new MutationObserver(() => drawMarks()).observe(root, { attributes: true, attributeFilter: ['data-orientation'] });
  root.addEventListener('click', onBoardClick);
  // right-click clears a square while rebuilding (the board would otherwise draw a circle)
  root.addEventListener('pointerup', (e) => {
    if (e.button !== 2 || !rebuilding()) return;
    board.userCircles = []; board.userArrows = []; board.renderOverlays();
    const sq = board._sqAt(e.clientX, e.clientY);
    if (sq && R.cur.delete(sq)) syncEdit();
  });
  root.addEventListener('dragover', (e) => { if (rebuilding()) e.preventDefault(); });
  root.addEventListener('drop', (e) => {
    const code = e.dataTransfer.getData('text/plain');
    const sq = board._sqAt(e.clientX, e.clientY);
    if (!sq || !PIECES.includes(code) || !rebuilding()) return;
    e.preventDefault();
    R.cur.set(sq, code); syncEdit();
  });
  const row = (side) => PIECES.filter((p) => p[0] === side).map((p) => `<button class="vz-pc" draggable="true" data-pc="${p}" title="${pname(p)}">${piece(p)}</button>`).join('');
  c.palette.innerHTML = row('w') + row('b') + '<button class="vz-pc vz-erase" data-pc="x" title="Eraser: click a square to clear it"><svg viewBox="0 0 24 24"><path d="M16.2 3.6l4.2 4.2a1.6 1.6 0 010 2.3L11 19.5H6.5L3.6 16.6a1.6 1.6 0 010-2.3L13.9 3.6a1.6 1.6 0 012.3 0zM8.2 19.5h12" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg><span>Erase</span></button>';
  c.palette.addEventListener('dragstart', (e) => { const b = e.target.closest('[data-pc]'); if (b && b.dataset.pc !== 'x') e.dataTransfer.setData('text/plain', b.dataset.pc); });
  c.palette.addEventListener('click', (e) => {
    const b = e.target.closest('[data-pc]');
    if (b) setTool(tool === b.dataset.pc ? null : b.dataset.pc);
  });
  c.body.addEventListener('click', onBodyClick);
  // Esc leaves a Board Vision round (back to the setup), when this view is showing
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !R || e.defaultPrevented || document.querySelector('dialog[open]')) return;
    if (!c.body.offsetParent || !c.body.querySelector('.vz-quit')) return;
    R = null; setTool(null, true); renderVision();
  });
  c.body.addEventListener('change', onBodyChange);
  c.body.addEventListener('toggle', (e) => { if (e.target.classList.contains('vz-opts')) optsOpen = e.target.open; }, true);
}

async function ensure() {
  const p = await ctx.progress();
  if (!p.vis) p.vis = {};
  V = Object.assign({}, VDEF, p.vis);
  p.vis = V;
  return p;
}

const viewEl = () => board.root.closest('#view-puzzles');

export async function showVision(m) {
  await ensure();
  mode = m;
  if (m === 'drills') { leaveBoard(); drillHome(); return; }
  viewEl()?.classList.add('vz-mode');
  board.setInteractive(false);
  renderVision();
}

export function leaveVision() { leaveBoard(); }
function leaveBoard() {
  viewEl()?.classList.remove('vz-mode');
  ctx.palette.classList.add('hidden'); setTool(null, true);
  board.setCircles([]); board.setArrows([]); board.setLastMove(null); board.setCheck(null);
  marks = []; drawMarks();
}

const persist = () => ctx.save();
const rebuilding = () => !!R && R.phase === 'answer' && V.variant === 'rebuild';

// overlay marks drawn on top of the board: {sq, k: 'miss'|'bad'|'good'|'target', ghost?: piece code}
let marks = [];
function drawMarks() {
  if (!layer) return;
  layer.innerHTML = marks.map((m) => {
    const [x, y] = board._xy(m.sq);
    return `<div class="vz-m ${m.k}" style="left:${x * 12.5}%;top:${y * 12.5}%">${m.ghost ? piece(m.ghost) : ''}</div>`;
  }).join('');
}

// ---------------------------------------------------------------- sequence sources

const weight = (m, lastCap) => (m.captured ? 6 + (lastCap && m.to === lastCap ? 4 : 0) : m.san.includes('+') ? 2 : m.promotion ? 3 : 1);

/** play `chess` forward with capture-weighted random legal moves until `target` plies are in `sans` */
function extend(chess, ucis, sans, target) {
  let lastCap = null;
  while (ucis.length < target) {
    const ms = chess.moves({ verbose: true });
    if (!ms.length) break;
    const w = ms.map((m) => weight(m, lastCap));
    let x = Math.random() * w.reduce((a, b) => a + b, 0), m = ms[0];
    for (let i = 0; i < ms.length; i++) { x -= w[i]; if (x <= 0) { m = ms[i]; break; } }
    chess.move(m);
    ucis.push(m.from + m.to + (m.promotion || '')); sans.push(m.san);
    lastCap = m.captured ? m.to : null;
  }
}

function captureScore(startFen, ucis) {
  const c = new Chess(startFen);
  let caps = 0, last = null, exch = 0;
  for (const u of ucis) {
    const m = c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
    if (m.captured) { caps++; if (last === m.to) exch++; last = m.to; } else last = null;
  }
  return caps + exch * 2;
}

function fromPuzzle(data, target) {
  const p = pick(data.puzzles);
  const startFen = p[1] + ' 0 1';
  const c = new Chess(startFen);
  const ucis = [], sans = [];
  for (const u of p[2].split(' ').slice(0, target)) {
    const m = c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
    ucis.push(u); sans.push(m.san);
  }
  const own = ucis.length;
  extend(c, ucis, sans, target);
  return { startFen, ucis, sans, label: `Lichess puzzle ${p[0]}` + (ucis.length > own ? ` (+${ucis.length - own} plies of play-on)` : '') };
}

function fromGame(target) {
  const gs = [...S.games.values()].filter((g) => g.moves && g.moves.length >= target + 10 && (!g.startFen || g.startFen.split(' ')[0] === 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR'));
  if (!gs.length) return null;
  const g = pick(gs);
  const start = 4 + rnd(g.moves.length - target - 4);
  const c = new Chess();
  for (let i = 0; i < start; i++) c.move(g.moves[i].san || { from: g.moves[i].uci.slice(0, 2), to: g.moves[i].uci.slice(2, 4), promotion: g.moves[i].uci[4] });
  const startFen = c.fen();
  const ucis = g.moves.slice(start, start + target).map((m) => m.uci);
  const sans = [];
  for (const u of ucis) sans.push(c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] }).san);
  const h = g.headers || {};
  return { startFen, ucis, sans, label: `Your game ${h.White || '?'} – ${h.Black || '?'}, from move ${Math.floor(start / 2) + 1}` };
}

async function makeSequence() {
  const data = await ctx.loadPuzzleData();
  const target = V.plies >= 16 ? 16 + 2 * rnd(5) : V.plies;
  let best = null, bestScore = -1;
  for (let i = 0; i < (V.caps ? 40 : 1); i++) {
    let s = null;
    try {
      if (V.source !== 'puzzles' && (V.source === 'games' || Math.random() < 0.5)) s = fromGame(target);
      if (!s) s = fromPuzzle(data, target);
    } catch { continue; }
    if (s.ucis.length < Math.min(target, 4)) continue;
    const sc = V.caps ? captureScore(s.startFen, s.ucis) : 0;
    if (sc > bestScore) { best = s; bestScore = sc; }
    if (V.caps && sc >= Math.max(3, target / 3)) break;
  }
  best.caps = bestScore < 0 ? 0 : captureScore(best.startFen, best.ucis);
  return best;
}

// ---------------------------------------------------------------- the round

async function newRound() {
  ctx.body.innerHTML = frame({ main: '<div class="vz-center muted">Preparing a position…</div>' });
  setTool(null, true);
  let s;
  try { s = await makeSequence(); } catch (e) { R = null; renderVision(`Could not build a sequence: ${e.message}`); return; }
  const c = new Chess(s.startFen);
  const fens = [s.startFen], lms = [null];
  for (const u of s.ucis) { c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] }); fens.push(c.fen()); lms.push({ from: u.slice(0, 2), to: u.slice(2, 4) }); }
  R = {
    ...s, phase: 'memorize', shown: 1, fens, lms, view: 'mine', ri: 0,
    startMap: parsePlacement(s.startFen), final: parsePlacement(c.fen()), finalFen: c.fen(), cur: null, result: null, q: null,
  };
  R.pairs = movePairs(s.startFen, s.sans);
  R.tokens = numbered(s.startFen, s.sans);
  if (mode === 'vision') renderVision();
}

function movePairs(fen, sans) {
  const [, turn, , , , full] = fen.split(' ');
  let n = +full || 1, white = turn === 'w';
  const rows = [];
  sans.forEach((san, i) => {
    if (white || !rows.length) rows.push({ n, w: null, b: null });
    rows[rows.length - 1][white ? 'w' : 'b'] = { i: i + 1, san };
    if (!white) n++;
    white = !white;
  });
  return rows;
}

function beginAnswer() {
  if (V.variant === 'questions') { R.phase = 'questions'; R.q = makeQuestions(); R.qi = 0; R.right = 0; }
  else { R.phase = 'answer'; R.cur = new Map(V.start === 'start' ? R.startMap : []); }
  renderVision();
}

function syncEdit() {
  board.setPosition(toFen(R.cur), { animate: false });
  const n = ctx.body.querySelector('#vzCount');
  if (n) n.textContent = `${R.cur.size} piece${R.cur.size === 1 ? '' : 's'} on the board`;
}

function onEditMove(from, to, promo) {
  if (!rebuilding() || from === to) return false;
  const code = R.cur.get(from);
  if (!code) return false;
  R.cur.delete(from);
  R.cur.set(to, promo ? code[0] + promo : code);
  syncEdit();
  return true;
}

function setTool(t, silent) {
  tool = t;
  for (const b of ctx.palette.querySelectorAll('[data-pc]')) b.classList.toggle('on', b.dataset.pc === t);
  if (!silent && rebuilding()) board.setInteractive(!t);
  const l = ctx.body.querySelector('#vzTool');
  if (l) l.innerHTML = toolLabel();
}
const toolLabel = () => (tool === 'x' ? 'Eraser: click squares to clear them' : tool ? `Placing the <b>${pname(tool)}</b>: click squares` : 'Pick a piece below the board');

function onBoardClick(e) {
  if (!R) return;
  const sq = board._sqAt(e.clientX, e.clientY);
  if (!sq) return;
  if (rebuilding() && tool) {
    if (tool === 'x') R.cur.delete(sq); else R.cur.set(sq, tool);
    syncEdit();
  } else if (R.phase === 'questions' && R.q[R.qi].kind === 'where' && !R.q[R.qi].done) answerQ(sq);
}

// ---------------------------------------------------------------- scoring (rebuild)

function diff(user, actual) {
  const ok = [], missing = [], extra = [], wrong = [];
  for (const sq of SQUARES) {
    const u = user.get(sq), a = actual.get(sq);
    if (u && a) (u === a ? ok : wrong).push({ sq, u, a });
    else if (a) missing.push({ sq, a });
    else if (u) extra.push({ sq, u });
  }
  return { ok, missing, extra, wrong };
}

function finish(result) {
  setTool(null, true);
  R.result = result; R.phase = 'result'; R.view = result.d && !result.gave ? 'mine' : 'actual'; R.ri = R.sans.length;
  V.rounds++; V.accSum += result.acc; if (result.acc >= 0.999) V.perfect++;
  persist();
  renderVision();
}

function check() {
  const d = diff(R.cur, R.final);
  const total = d.ok.length + d.missing.length + d.extra.length + d.wrong.length;
  finish({ d, total, acc: total ? d.ok.length / total : 1 });
}


function makeQuestions() {
  const qs = [];
  const byType = new Map();
  for (const [sq, c] of R.final) byType.set(c, [...(byType.get(c) || []), sq]);
  const unique = [...byType].filter(([c, l]) => l.length === 1 && c[1] !== 'p');
  const heavy = [...R.final].filter(([, c]) => c[1] !== 'p' && c[1] !== 'k');
  shuffle(unique).slice(0, 2).forEach(([c, l]) => qs.push({ kind: 'where', text: `Where is the ${pname(c)} now?`, code: c, sq: l[0] }));
  shuffle(heavy).slice(0, 2).forEach(([sq, c]) => qs.push({ kind: 'what', text: `Which piece is on ${sq}?`, sq, code: c }));
  const occ = [...R.final.keys()], emp = SQUARES.filter((s) => !R.final.has(s));
  for (const want of [true, false, Math.random() < 0.5]) {
    const sq = pick(want ? occ : emp);
    qs.push({ kind: 'occ', text: `Is there a piece on ${sq}?`, sq, yes: R.final.has(sq) });
  }
  return shuffle(qs).slice(0, 6);
}

function answerQ(a) {
  const q = R.q[R.qi];
  if (q.done) return;
  q.done = true;
  q.given = a;
  q.right = q.kind === 'where' ? a === q.sq : q.kind === 'what' ? a === q.code : a === q.yes;
  if (q.right) R.right++;
  renderVision();
}

function nextQ() {
  if (R.qi + 1 >= R.q.length) finish({ acc: R.right / R.q.length, qs: true });
  else { R.qi++; renderVision(); }
}

// ---------------------------------------------------------------- panel

function onBodyChange(e) {
  const k = e.target.dataset.vk;
  if (!k || mode !== 'vision') return;
  const v = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
  V[k] = k === 'reveal' ? (v ? 'step' : 'all') : k === 'start' ? (v ? 'empty' : 'start') : v;
  persist(); renderVision();
}

function onBodyClick(e) {
  const t = e.target.closest('[data-vk],[data-va],[data-dr],[data-dk]');
  if (!t || t.disabled) return;
  if (t.dataset.dk) { drillStart(t.dataset.dk); return; }
  if (t.dataset.dr !== undefined) { drillAnswer(t.dataset.dr); return; }
  if (t.dataset.vk && t.tagName === 'BUTTON') { // option segments
    V[t.dataset.vk] = t.dataset.v === String(+t.dataset.v) ? +t.dataset.v : t.dataset.v;
    persist(); renderVision(); return;
  }
  const a = t.dataset.va;
  if (a === 'start' || a === 'new') { newRound(); return; }
  if (a === 'setup') { R = null; setTool(null, true); renderVision(); return; }
  if (!R) return;
  if (a === 'reveal') { R.phase = 'calculate'; R.shown = 1; renderVision(); }
  else if (a === 'step') { R.shown = Math.min(R.sans.length, R.shown + 1); renderVision(); }
  else if (a === 'ready') beginAnswer();
  else if (a === 'check') check();
  else if (a === 'reset') { R.cur = new Map(R.startMap); syncEdit(); }
  else if (a === 'clear') { R.cur = new Map(); syncEdit(); }
  else if (a === 'giveup') finish({ acc: 0, gave: true, d: diff(R.cur || new Map(), R.final), total: R.final.size });
  else if (a === 'view') { R.view = t.dataset.v; if (R.view === 'replay' && R.ri === R.sans.length) R.ri = 0; renderVision(); }
  else if (a === 'goto') { R.view = 'replay'; R.ri = +t.dataset.i; renderVision(); }
  else if (a === 'rstep') { R.view = 'replay'; R.ri = Math.max(0, Math.min(R.sans.length, R.ri + +t.dataset.d)); renderVision(true); }
  else if (a === 'yes' || a === 'no') answerQ(a === 'yes');
  else if (a === 'pick') answerQ(t.dataset.p);
  else if (a === 'qnext') nextQ();
}

const seg = (key, opts, cls = '') => `<div class="seg vz-seg ${cls}" role="group">${opts.map(([v, l, sub]) => `<button type="button" data-vk="${key}" data-v="${v}" class="${String(V[key]) === String(v) ? 'on' : ''}"><b>${l}</b>${sub ? `<small>${sub}</small>` : ''}</button>`).join('')}</div>`;
const vseg = (opts, cur) => `<div class="seg vz-seg vz-view" role="group">${opts.map(([v, l]) => `<button type="button" data-va="view" data-v="${v}" class="${cur === v ? 'on' : ''}"><b>${l}</b></button>`).join('')}</div>`;

function frame({ head = '', main = '', foot = '', cls = '' }) {
  return `<div class="vz ${cls}">${head}<div class="vz-main">${main}</div><div class="vz-foot">${foot}</div></div>`;
}

function stepsHead() {
  const cur = R.phase === 'memorize' ? 0 : R.phase === 'calculate' ? 1 : R.phase === 'result' ? 3 : 2;
  return `<div class="vz-head"><ol class="vz-steps">${STEPS.map((s, i) => `<li class="${i < cur ? 'done' : i === cur ? 'cur' : ''}"><i>${i < cur ? '✓' : i + 1}</i><span>${s}</span></li>`).join('')}</ol><button class="btn ghost small-btn vz-quit" data-va="setup" title="Leave this round and go back to the setup (Esc)">✕ Quit</button></div>`;
}

const statsLine = () => (V.rounds ? `<div class="vz-stats">${V.rounds} round${V.rounds === 1 ? '' : 's'} · ${V.perfect} perfect · avg ${Math.round((V.accSum / V.rounds) * 100)}%</div>` : '<div class="vz-stats">No rounds yet</div>');
const sideOf = () => (R.startFen.split(' ')[1] === 'b' ? 'Black' : 'White');
const turnHtml = (sub) => `<span class="vz-dot ${sideOf()[0].toLowerCase()}"></span><b>${sideOf()} to move</b><span class="muted small">${sub}</span>`;
const movesGrid = (cur, clickable) => {
  const cell = (m, lead) => (!m ? (lead ? '<span class="vz-mv empty">…</span>' : '<span></span>')
    : clickable ? `<button class="vz-mv ${cur === m.i ? 'on' : ''}" data-va="goto" data-i="${m.i}">${esc(m.san)}</button>` : `<span class="vz-mv">${esc(m.san)}</span>`);
  return `<div class="vz-moves">${R.pairs.map((r) => `<span class="vz-n">${r.n}.</span>${cell(r.w, true)}${cell(r.b)}`).join('')}</div>`;
};

function renderVision(arg) {
  if (mode !== 'vision') return;
  if (!R) { renderSetup(typeof arg === 'string' ? arg : ''); return; }
  const animate = arg === true;
  let boardFen = R.startFen, last = null, pos = '';
  marks = [];
  let html;
  if (R.phase === 'memorize') {
    pos = turnHtml('Memorize the position');
    html = frame({
      head: stepsHead(),
      main: `<div class="vz-intro"><h2>Memorize the position</h2>
        <p>Study where every piece stands. Next you will see ${R.sans.length} moves to play in your head.</p>
        <div class="vz-side"><span class="vz-dot ${sideOf()[0].toLowerCase()}"></span>${sideOf()} to move</div>
        <div class="vz-chips"><span>${R.startMap.size} pieces</span><span>${R.sans.length} plies</span></div>
        <p class="muted small">${esc(R.label.replace(/ \(\+.*\)$/, ''))}</p></div>`,
      foot: '<button class="btn primary big" data-va="reveal">Show the moves</button>',
    });
  } else if (R.phase === 'calculate') {
    if (V.hide) boardFen = EMPTY;
    pos = turnHtml(V.hide ? 'Board hidden: calculate blind' : 'Board is frozen: calculate in your head');
    let main, foot;
    if (V.reveal === 'step') {
      const t = R.tokens[R.shown - 1], n = R.sans.length;
      main = `<div class="vz-step"><div class="vz-count">Move ${R.shown} / ${n}</div>
        <div class="vz-ply">${t.n ? `<i>${t.n}</i>` : '<i></i>'}<b>${esc(t.san)}</b></div>
        <div class="vz-prog">${R.sans.map((_, i) => `<span class="${i < R.shown ? 'on' : ''}"></span>`).join('')}</div></div>`;
      foot = R.shown < n ? '<button class="btn primary big" data-va="step">Next move</button>' : '<button class="btn primary big" data-va="ready">I\'ve got it</button>';
    } else {
      main = `<div class="vz-calc"><h2>Play these ${R.sans.length} plies in your head</h2>${movesGrid(0, false)}</div>`;
      foot = '<button class="btn primary big" data-va="ready">I\'ve got it</button>';
    }
    html = frame({ head: stepsHead(), main, foot });
  } else if (R.phase === 'answer') {
    boardFen = toFen(R.cur);
    pos = '<b>Rebuild the final position</b><span class="muted small">after all the moves</span>';
    html = frame({
      head: stepsHead(),
      main: `<div class="vz-intro"><h2>Where did everything end up?</h2>
        <p>Pick a piece under the board, then click squares to place it. Right-click a square to clear it, or drag pieces to move them.</p>
        <div class="vz-tool" id="vzTool">${toolLabel()}</div><div class="vz-count" id="vzCount">${R.cur.size} piece${R.cur.size === 1 ? '' : 's'} on the board</div>
        <div class="vz-row"><button class="btn" data-va="reset">Reset to start position</button><button class="btn" data-va="clear">Clear board</button></div></div>`,
      foot: '<button class="btn primary big" data-va="check">Check</button><button class="btn ghost" data-va="giveup">Give up</button>',
    });
  } else if (R.phase === 'questions') {
    const q = R.q[R.qi];
    boardFen = q.done ? R.finalFen : EMPTY;
    pos = '<b>Questions</b><span class="muted small">about the final position</span>';
    if (q.done) marks = q.kind === 'where' ? [{ sq: q.sq, k: 'good' }, ...(q.right ? [] : [{ sq: q.given, k: 'bad' }])] : [{ sq: q.sq, k: q.right ? 'good' : 'bad' }];
    else if (q.kind !== 'where') marks = [{ sq: q.sq, k: 'target' }];
    const sqw = esc(q.text).replace(/\b([a-h][1-8])\b/, '<em>$1</em>');
    let ans;
    if (q.kind === 'where') ans = `<div class="vz-hint">${q.done ? `You clicked ${esc(q.given)}` : 'Click the square on the board'}</div>`;
    else if (q.kind === 'occ') ans = `<div class="vz-answers">${[['yes', 'Yes'], ['no', 'No']].map(([k, l]) => `<button class="vz-ans ${q.done ? ((k === 'yes') === q.yes ? 'ok' : (k === 'yes') === q.given ? 'bad' : '') : ''}" data-va="${k}" ${q.done ? 'disabled' : ''}>${l}</button>`).join('')}</div>`;
    else ans = `<div class="vz-answers pieces">${PIECES.map((p) => `<button class="vz-ans ${q.done ? (p === q.code ? 'ok' : p === q.given ? 'bad' : '') : ''}" data-va="pick" data-p="${p}" title="${pname(p)}" ${q.done ? 'disabled' : ''}>${piece(p)}</button>`).join('')}</div>`;
    const why = q.kind === 'where' ? `It is on ${q.sq}.` : q.kind === 'what' ? `It is the ${pname(q.code)}.` : q.yes ? 'There is a piece there.' : 'The square is empty.';
    html = frame({
      head: stepsHead(),
      main: `<div class="vz-qwrap"><div class="vz-prog q">${R.q.map((x, i) => `<span class="${i < R.qi || (i === R.qi && x.done) ? (x.right ? 'on ok' : x.done ? 'on bad' : 'on') : i === R.qi ? 'cur' : ''}"></span>`).join('')}</div>
        <div class="vz-count">Question ${R.qi + 1} / ${R.q.length}</div>
        <div class="vz-q">${sqw}</div>${ans}
        <div class="vz-fb ${q.done ? (q.right ? 'ok' : 'bad') : ''}">${q.done ? (q.right ? 'Correct!' : 'Not quite. ' + why) : ''}</div></div>`,
      foot: `<button class="btn primary big" data-va="qnext" ${q.done ? '' : 'disabled'}>${R.qi + 1 >= R.q.length ? 'Finish' : 'Next question'}</button>`,
    });
  } else {
    const r = R.result, n = R.sans.length;
    const views = r.d ? [['mine', 'Your board'], ['actual', 'Actual position'], ['replay', 'Replay']] : [['actual', 'Actual position'], ['replay', 'Replay']];
    if (R.view === 'replay') { boardFen = R.fens[R.ri]; last = R.lms[R.ri]; pos = `<b>Replay</b><span class="muted small">${R.ri ? `move ${R.ri} / ${n}` : 'start position'}</span>`; }
    else if (R.view === 'mine') {
      boardFen = toFen(R.cur); pos = '<b>Your board</b><span class="muted small">compared with the real position</span>';
      marks = [...r.d.missing.map((x) => ({ sq: x.sq, k: 'miss', ghost: x.a })), ...r.d.wrong.map((x) => ({ sq: x.sq, k: 'bad' })), ...r.d.extra.map((x) => ({ sq: x.sq, k: 'bad' }))];
    } else {
      boardFen = R.finalFen; pos = '<b>Actual position</b><span class="muted small">after all the moves</span>';
      if (r.d) marks = [...r.d.missing.map((x) => ({ sq: x.sq, k: 'miss' })), ...r.d.wrong.map((x) => ({ sq: x.sq, k: 'bad' })), ...r.d.extra.map((x) => ({ sq: x.sq, k: 'bad' }))];
    }
    const pct = Math.round(r.acc * 100);
    let score;
    if (r.qs) score = `<div class="vz-score ${pct >= 80 ? 'ok' : ''}"><b>${R.right}<small> / ${R.q.length}</small></b><span>questions correct</span></div>`;
    else if (r.gave) score = '<div class="vz-score"><b>Answer</b><span>the position after the moves</span></div>';
    else {
      const d = r.d;
      score = `<div class="vz-score ${pct === 100 ? 'ok' : ''}"><b>${d.ok.length}<small> / ${r.total}</small></b><span>${pct === 100 ? 'squares correct. Perfect!' : 'squares correct'}</span></div>
        <div class="vz-legend">${d.missing.length ? `<span class="miss"><i></i>${d.missing.length} missing</span>` : ''}${d.wrong.length ? `<span class="bad"><i></i>${d.wrong.length} wrong piece</span>` : ''}${d.extra.length ? `<span class="bad"><i></i>${d.extra.length} extra</span>` : ''}</div>`;
    }
    html = frame({
      head: stepsHead(),
      main: `${score}${vseg(views, R.view)}
        <div class="vz-replay"><button class="icon-btn" data-va="rstep" data-d="-99" title="Start" ${R.view === 'replay' && R.ri === 0 ? 'disabled' : ''}>⏮</button><button class="icon-btn" data-va="rstep" data-d="-1" title="Previous move" ${R.view === 'replay' && R.ri === 0 ? 'disabled' : ''}>◀</button><span class="vz-count">${R.view === 'replay' ? (R.ri ? `Move ${R.ri} / ${n}` : 'Start') : 'Moves played'}</span><button class="icon-btn" data-va="rstep" data-d="1" title="Next move" ${R.view === 'replay' && R.ri === n ? 'disabled' : ''}>▶</button><button class="icon-btn" data-va="rstep" data-d="99" title="End" ${R.view === 'replay' && R.ri === n ? 'disabled' : ''}>⏭</button></div>
        ${movesGrid(R.view === 'replay' ? R.ri : -1, true)}`,
      foot: `<button class="btn primary big" data-va="new">Next position</button>${statsLine()}`,
      cls: 'result',
    });
  }
  ctx.turn.innerHTML = pos;
  ctx.body.innerHTML = html;
  paintBoard(boardFen, last, animate);
}

function paintBoard(fen, last, animate) {
  if (R) board.setOrientation(R.startFen.split(' ')[1] === 'b' ? 'b' : 'w');
  board.setCircles([]); board.setArrows([]); board.setCheck(null);
  board.setLastMove(last);
  board.setPosition(fen, { animate });
  board.setInteractive(rebuilding() && !tool);
  ctx.palette.classList.remove('hidden');
  ctx.palette.classList.toggle('off', !rebuilding());
  for (const b of ctx.palette.querySelectorAll('button')) b.tabIndex = rebuilding() ? 0 : -1;
  drawMarks();
}

function renderSetup(err) {
  ctx.turn.innerHTML = '<b>Board Vision</b><span class="muted small">calculate in your head, then rebuild the position</span>';
  marks = []; setTool(null, true);
  ctx.body.innerHTML = frame({
    cls: 'setup',
    main: `<div class="vz-set"><div><div class="vz-lbl">Difficulty</div>${seg('plies', LEVELS.map(([v, l, s]) => [v, l, s]), 'four')}</div>
      <div><div class="vz-lbl">Answer by</div>${seg('variant', [['rebuild', 'Rebuild', 'put the pieces back'], ['questions', 'Questions', 'easier']], 'two')}</div>
      <details class="vz-opts" ${optsOpen ? 'open' : ''}><summary>Options</summary><div class="vz-opts-in">
        <div class="vz-lbl">Positions from</div>${seg('source', [['both', 'Mixed'], ['puzzles', 'Puzzles'], ['games', 'My games']], 'three')}
        <label><input type="checkbox" data-vk="hide" ${V.hide ? 'checked' : ''}> Hide the board while calculating</label>
        <label><input type="checkbox" data-vk="reveal" ${V.reveal === 'step' ? 'checked' : ''}> Show one move at a time</label>
        <label class="${V.variant === 'rebuild' ? '' : 'dim'}"><input type="checkbox" data-vk="start" ${V.start === 'empty' ? 'checked' : ''} ${V.variant === 'rebuild' ? '' : 'disabled'}> Start the rebuild from an empty board</label>
        <label><input type="checkbox" data-vk="caps" ${V.caps ? 'checked' : ''}> Prefer captures and exchanges</label>
      </div></details>${err ? `<div class="vz-fb bad">${esc(err)}</div>` : ''}</div>`,
    foot: `<button class="btn primary big" data-va="start">Start</button>${statsLine()}`,
  });
  paintSetupBoard();
}

function paintSetupBoard() {
  board.setOrientation('w'); board.setCircles([]); board.setLastMove(null);
  board.setPosition(INIT_FEN, { animate: false });
  board.setInteractive(false);
  ctx.palette.classList.remove('hidden'); ctx.palette.classList.add('off');
  drawMarks();
}

// ---------------------------------------------------------------- drills (no board)

const KN = [[1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1]];
const sqOf = (f, r) => FILES[f] + (r + 1);
const knightMoves = (sq) => KN.map(([a, b]) => [FILES.indexOf(sq[0]) + a, +sq[1] - 1 + b]).filter(([f, r]) => f >= 0 && f < 8 && r >= 0 && r < 8).map(([f, r]) => sqOf(f, r));
function knightDist(a, b) {
  const seen = new Map([[a, 0]]), q = [a];
  while (q.length) { const s = q.shift(); if (s === b) return seen.get(s); for (const n of knightMoves(s)) if (!seen.has(n)) { seen.set(n, seen.get(s) + 1); q.push(n); } }
  return 0;
}
const isLight = (sq) => (FILES.indexOf(sq[0]) + +sq[1]) % 2 === 1;

function drillFrame(main, foot = '') { return `<div class="vz drill"><div class="vz-head"><span class="vz-title">Drills</span>${D ? '<button class="btn ghost small-btn vz-quit" data-dk="home" title="Back to all drills">✕ Quit</button>' : ''}</div><div class="vz-main">${main}</div><div class="vz-foot">${foot}</div></div>`; }

function drillHome() {
  D = null;
  ctx.turn.innerHTML = '';
  const st = V.drill || {};
  const item = (k, t, d, best) => `<button class="vz-drill" data-dk="${k}"><b>${t}</b><span>${d}</span>${best ? `<em>Best ${best}</em>` : ''}</button>`;
  ctx.body.innerHTML = drillFrame(`<div class="vz-set"><p class="muted">Quick, board-free practice. 15 questions each.</p>
    <div class="vz-drills">${item('color', 'Square colors', 'Light or dark?', st.color)}${item('knight', 'Knight routes', 'Fewest knight moves between two squares', st.knight)}${item('blind', 'Blindfold knight jumps', 'Which square is a knight\'s move away?', st.blind)}</div></div>`);
}

function drillStart(kind) { if (kind === 'next') { if (D && D.fb === 'bad') drillNext(); return; } if (kind === 'home') { drillHome(); return; } if (kind === 'next') { if (D && D.fb === 'bad') drillNext(); return; } D = { kind, n: 0, right: 0, t0: 0, ms: 0, total: 15 }; drillNext(); }

function drillNext() {
  const d = D;
  if (d.n >= d.total) { drillDone(); return; }
  d.n++; d.fb = null;
  if (d.kind === 'color') { d.sq = pick(SQUARES); d.opts = [['light', 'Light'], ['dark', 'Dark']]; d.ans = isLight(d.sq) ? 'light' : 'dark'; d.q = `Is <em>${d.sq}</em> a light or a dark square?`; }
  else if (d.kind === 'knight') {
    let a, b; do { a = pick(SQUARES); b = pick(SQUARES); } while (a === b);
    d.ans = String(knightDist(a, b)); d.opts = [1, 2, 3, 4, 5, 6].map((n) => [String(n), String(n)]);
    d.q = `Fewest knight moves from <em>${a}</em> to <em>${b}</em>?`;
  } else {
    const a = pick(SQUARES), ok = knightMoves(a), good = pick(ok);
    const bad = shuffle(SQUARES.filter((s) => s !== a && !ok.includes(s))).slice(0, 3);
    d.ans = good; d.opts = shuffle([good, ...bad]).map((s) => [s, s]);
    d.q = `Which of these is one knight's move from <em>${a}</em>?`;
  }
  d.t0 = performance.now();
  drillRender();
}

function drillAnswer(v) {
  if (!D || D.fb) return;
  D.ms += performance.now() - D.t0;
  const ok = v === D.ans;
  if (ok) D.right++;
  D.fb = ok ? 'ok' : 'bad'; D.given = v;
  drillRender();
  if (ok) setTimeout(() => { if (D && D.fb === 'ok') drillNext(); }, 300);
}

function drillRender() {
  const d = D;
  ctx.body.innerHTML = drillFrame(`<div class="vz-qwrap"><div class="vz-prog q">${Array.from({ length: d.total }, (_, i) => `<span class="${i < d.n - 1 ? 'on' : i === d.n - 1 ? 'cur' : ''}"></span>`).join('')}</div>
    <div class="vz-count">Question ${d.n} / ${d.total} · ${d.right} right</div>
    <div class="vz-q">${d.q}</div>
    <div class="vz-answers ${d.opts.length > 4 ? 'three' : ''}">${d.opts.map(([v, l]) => `<button class="vz-ans txt ${d.fb ? (v === d.ans ? 'ok' : v === d.given ? 'bad' : '') : ''}" data-dr="${esc(v)}" ${d.fb ? 'disabled' : ''}>${l}</button>`).join('')}</div>
    <div class="vz-fb ${d.fb === 'bad' ? 'bad' : ''}">${d.fb === 'bad' ? `Not quite: the answer is ${esc(d.ans)}.` : ''}</div></div>`,
  `<button class="btn primary big" data-dk="next" ${d.fb === 'bad' ? '' : 'disabled'}>Next</button>`);
}

async function drillDone() {
  const avg = D.ms / D.total / 1000;
  const score = `${D.right}/${D.total} · ${avg.toFixed(1)}s`;
  V.drill = V.drill || {};
  const prev = V.drill[D.kind];
  if (!prev || +prev.split('/')[0] < D.right) V.drill[D.kind] = score;
  persist();
  const kind = D.kind;
  ctx.body.innerHTML = drillFrame(`<div class="vz-score ${D.right === D.total ? 'ok' : ''}"><b>${D.right}<small> / ${D.total}</small></b><span>right · ${avg.toFixed(1)}s per answer</span></div>`,
    `<button class="btn primary big" data-dk="${kind}">Again</button>`);
}
