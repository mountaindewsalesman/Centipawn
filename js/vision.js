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

export function initVision(c) {
  ctx = c; board = c.board;
  c.hooks.legalDests = () => { const a = []; a.includes = () => true; return a; }; // free placement: drop anywhere
  c.hooks.onMove = onEditMove;
  const root = board.root;
  root.addEventListener('click', onBoardClick);
  root.addEventListener('dblclick', (e) => {
    if (!R || R.phase !== 'answer' || V.variant !== 'rebuild') return;
    const sq = board._sqAt(e.clientX, e.clientY);
    if (sq && R.cur.delete(sq)) syncEdit();
  });
  root.addEventListener('dragover', (e) => { if (R && R.phase === 'answer' && V.variant === 'rebuild') e.preventDefault(); });
  root.addEventListener('drop', (e) => {
    const code = e.dataTransfer.getData('text/plain');
    const sq = board._sqAt(e.clientX, e.clientY);
    if (!sq || !PIECES.includes(code) || !R || R.phase !== 'answer') return;
    e.preventDefault();
    R.cur.set(sq, code); syncEdit();
  });
  c.palette.innerHTML = PIECES.map((p) => `<button class="pzl-pc" draggable="true" data-pc="${p}" title="${pname(p)}">${piece(p)}</button>`).join('') +
    '<button class="pzl-pc pzl-erase" data-pc="x" title="Eraser: click a piece to remove it (or double-click it)">✕</button>';
  c.palette.addEventListener('dragstart', (e) => { const b = e.target.closest('[data-pc]'); if (b && b.dataset.pc !== 'x') e.dataTransfer.setData('text/plain', b.dataset.pc); });
  c.palette.addEventListener('click', (e) => {
    const b = e.target.closest('[data-pc]');
    if (b) setTool(tool === b.dataset.pc ? null : b.dataset.pc);
  });
  c.body.addEventListener('click', onBodyClick);
  c.body.addEventListener('change', onBodyChange);
}

async function ensure() {
  const p = await ctx.progress();
  if (!p.vis) p.vis = {};
  V = Object.assign({}, VDEF, p.vis);
  p.vis = V;
  return p;
}

export async function showVision(m) {
  await ensure();
  mode = m;
  if (m === 'drills') { leaveBoard(); drillHome(); return; }
  board.setInteractive(false);
  if (!R) newRound();
  else {
    if (R.phase === 'answer') syncEdit(); else if (R.phase === 'result') showResultBoard(); else if (R.phase === 'questions') board.setPosition(EMPTY, { animate: false });
    renderVision();
  }
}

export function leaveVision() { leaveBoard(); }
function leaveBoard() { ctx.palette.classList.add('hidden'); setTool(null, true); board.setCircles([]); board.setArrows([]); board.setLastMove(null); board.setCheck(null); }

const persist = () => ctx.save();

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
  ctx.body.innerHTML = '<div class="pz-empty muted">Preparing a position…</div>';
  setTool(null, true);
  let s;
  try { s = await makeSequence(); } catch (e) { ctx.body.innerHTML = `<div class="pz-empty muted">Could not build a sequence: ${esc(e.message)}</div>`; return; }
  const c = new Chess(s.startFen);
  for (const u of s.ucis) c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
  R = {
    ...s, phase: 'memorize', shown: V.reveal === 'all' ? s.sans.length : 1,
    startMap: parsePlacement(s.startFen), final: parsePlacement(c.fen()), finalFen: c.fen(), cur: null, result: null, q: null, showAnswer: false,
  };
  R.tokens = numbered(s.startFen, s.sans);
  renderVision();
}

function showStart() {
  board.setCircles([]); board.setArrows([]); board.setLastMove(null); board.setCheck(null);
  board.setInteractive(false);
  board.setOrientation(R.startFen.split(' ')[1] === 'b' ? 'b' : 'w');
  board.setPosition(V.hide ? EMPTY : R.startFen, { animate: false });
}

function beginAnswer() {
  if (V.variant === 'questions') { R.phase = 'questions'; R.q = makeQuestions(); R.qi = 0; R.right = 0; board.setPosition(EMPTY, { animate: false }); }
  else {
    R.phase = 'answer';
    R.cur = new Map(V.start === 'start' ? R.startMap : []);
    board.setPosition(toFen(R.cur), { animate: false });
  }
  renderVision();
}

function syncEdit() { board.setPosition(toFen(R.cur), { animate: false }); }

function onEditMove(from, to, promo) {
  if (!R || R.phase !== 'answer' || V.variant !== 'rebuild' || from === to) return false;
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
  if (!silent && R && R.phase === 'answer') board.setInteractive(!t);
}

function onBoardClick(e) {
  if (!R) return;
  const sq = board._sqAt(e.clientX, e.clientY);
  if (!sq) return;
  if (R.phase === 'answer' && V.variant === 'rebuild' && tool) {
    if (tool === 'x') R.cur.delete(sq);
    else if (R.cur.get(sq) === tool) R.cur.delete(sq);
    else R.cur.set(sq, tool);
    syncEdit();
  } else if (R.phase === 'questions' && R.q[R.qi] && R.q[R.qi].kind === 'where' && !R.q[R.qi].done) answerQ(sq);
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

function check() {
  const d = diff(R.cur, R.final);
  const tot = d.ok.length + d.missing.length + d.extra.length + d.wrong.length;
  R.result = { d, acc: tot ? d.ok.length / tot : 1, squares: 64 - d.missing.length - d.extra.length - d.wrong.length };
  R.phase = 'result';
  finishRound(R.result.acc);
  showResultBoard();
  renderVision();
}

function showResultBoard() {
  setTool(null, true);
  board.setInteractive(false);
  if (R.result && V.variant === 'rebuild' && !R.showAnswer) {
    board.setPosition(toFen(R.cur), { animate: false });
    const d = R.result.d;
    board.setCircles([...d.extra.map((x) => ({ sq: x.sq, color: '#e2493b' })), ...d.wrong.map((x) => ({ sq: x.sq, color: '#f1a124' })), ...d.missing.map((x) => ({ sq: x.sq, color: '#3b8fe2' }))]);
  } else {
    board.setPosition(R.finalFen, { animate: false });
    board.setCircles([]);
  }
}

function finishRound(acc) {
  V.rounds++; V.accSum += acc; if (acc >= 0.999) V.perfect++;
  persist();
}

// ---------------------------------------------------------------- questions (easier variant)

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
  board.setCircles(q.sq ? [{ sq: q.sq, color: q.right ? '#3fae5b' : '#e2493b' }] : []);
  if (q.kind === 'where' && !q.right) board.setCircles([{ sq: q.sq, color: '#3fae5b' }, { sq: a, color: '#e2493b' }]);
  renderVision();
}

function nextQ() {
  if (R.qi + 1 >= R.q.length) {
    R.phase = 'result';
    R.result = { acc: R.right / R.q.length, qs: true };
    finishRound(R.result.acc);
    board.setPosition(R.finalFen, { animate: false });
    board.setCircles([]);
  } else {
    R.qi++;
    board.setCircles(R.q[R.qi].sq && R.q[R.qi].kind !== 'where' ? [{ sq: R.q[R.qi].sq, color: '#f1a124' }] : []);
  }
  renderVision();
}

// ---------------------------------------------------------------- vision panel

function onBodyChange(e) {
  const k = e.target.dataset.vk;
  if (!k || mode !== 'vision') return;
  const v = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
  V[k] = k === 'plies' ? +v : k === 'reveal' ? (v ? 'step' : 'all') : k === 'start' ? (v ? 'empty' : 'start') : v;
  persist();
  newRound();
}

function onBodyClick(e) {
  const t = e.target.closest('[data-vk],[data-va],[data-dr],[data-dk]');
  if (!t) return;
  if (t.dataset.dk) { drillStart(t.dataset.dk); return; }
  if (t.dataset.dr !== undefined) { drillAnswer(t.dataset.dr); return; }
  if (t.dataset.vk && t.tagName === 'BUTTON') { // option segments
    V[t.dataset.vk] = t.dataset.v === String(+t.dataset.v) ? +t.dataset.v : t.dataset.v;
    persist(); newRound(); return;
  }
  const a = t.dataset.va;
  if (!a || !R) return;
  if (a === 'new') newRound();
  else if (a === 'step') { R.shown = Math.min(R.sans.length, R.shown + 1); renderVision(); }
  else if (a === 'ready') { beginAnswer(); }
  else if (a === 'check') check();
  else if (a === 'reset') { R.cur = new Map(V.start === 'start' ? R.startMap : []); syncEdit(); }
  else if (a === 'clear') { R.cur = new Map(); syncEdit(); }
  else if (a === 'giveup') { R.result = { acc: 0, gave: true }; R.phase = 'result'; R.showAnswer = true; finishRound(0); showResultBoard(); renderVision(); }
  else if (a === 'toggle') { R.showAnswer = !R.showAnswer; showResultBoard(); renderVision(); }
  else if (a === 'yes' || a === 'no') answerQ(a === 'yes');
  else if (a === 'pick') answerQ(t.dataset.p);
  else if (a === 'qnext') nextQ();
  else if (a === 'replay') { R.phase = 'memorize'; R.shown = R.sans.length; renderVision(); }
}

function seg(key, opts) {
  return `<div class="seg">${opts.map(([v, l, tip]) => `<button type="button" data-vk="${key}" data-v="${v}" class="${String(V[key]) === String(v) ? 'on' : ''}" ${tip ? `title="${esc(tip)}"` : ''}>${l}</button>`).join('')}</div>`;
}

function renderVision() {
  if (mode !== 'vision' || !R) return;
  const turn = R.startFen.split(' ')[1] === 'b' ? 'Black' : 'White';
  ctx.turn.innerHTML = R.phase === 'memorize' ? `<b>Calculate</b> <span class="muted small">${turn} moves first. Hold the position in your head.</span>`
    : R.phase === 'answer' ? '<b>Rebuild the final position</b> <span class="muted small">drag pieces, or pick a piece below and click squares</span>'
      : R.phase === 'questions' ? '<b>Questions</b> <span class="muted small">about the position after the moves</span>' : '<b>Result</b>';
  const opts = `
    <div class="pzl-opts">
      <div class="pzl-row"><span class="muted small">Length</span>${seg('plies', [[4, '4 plies'], [8, '8'], [12, '12'], [16, '16+']])}</div>
      <div class="pzl-row"><span class="muted small">Answer</span>${seg('variant', [['rebuild', 'Rebuild board'], ['questions', 'Questions (easier)']])}</div>
      <div class="pzl-row"><span class="muted small">From</span>${seg('source', [['both', 'Mixed'], ['puzzles', 'Puzzles'], ['games', 'My games']])}</div>
      <div class="pzl-row pzl-checks">
        <label><input type="checkbox" data-vk="caps" ${V.caps ? 'checked' : ''}> Prefer captures &amp; exchanges</label>
        <label><input type="checkbox" data-vk="hide" ${V.hide ? 'checked' : ''}> Hide board while calculating</label>
        <label><input type="checkbox" data-vk="reveal" ${V.reveal === 'step' ? 'checked' : ''}> One move at a time</label>
        ${V.variant === 'rebuild' ? `<label><input type="checkbox" data-vk="start" ${V.start === 'empty' ? 'checked' : ''}> Start from an empty board</label>` : ''}
      </div>
    </div>`;
  let main = '';
  if (R.phase === 'memorize') {
    const shown = R.tokens.slice(0, R.shown);
    main = `<div class="pzl-card"><div class="pzl-line"><b>${R.sans.length} plies</b> <span class="muted small">${esc(R.label)}${V.caps ? ` · ${R.caps} capture${R.caps === 1 ? '' : 's'}/exchange points` : ''}</span></div>
      <div class="pzl-moves">${shown.map((t) => `<span>${t.n ? `<i>${t.n}</i>` : ''}${esc(t.san)}</span>`).join(' ')}</div>
      <div class="pzl-actions">
        ${R.shown < R.sans.length ? '<button class="btn" data-va="step">Next move</button>' : ''}
        <button class="btn primary" data-va="ready" ${R.shown < R.sans.length ? 'disabled' : ''}>I have it: ${V.variant === 'rebuild' ? 'rebuild' : 'ask me'}</button>
      </div></div>`;
  } else if (R.phase === 'answer') {
    main = `<div class="pzl-card"><div class="pzl-line"><b>Where did everything end up?</b></div>
      <div class="muted small">The moves are hidden now. Drag pieces to their final squares; use the pieces below the board to add what is missing (the ✕ removes). Double-click a piece to take it off.</div>
      <div class="pzl-actions"><button class="btn primary" data-va="check">Check</button><button class="btn" data-va="reset">Reset</button><button class="btn" data-va="clear">Clear board</button><button class="btn ghost" data-va="giveup">Give up</button></div></div>`;
  } else if (R.phase === 'questions') {
    const q = R.q[R.qi];
    let ans = '';
    if (q.kind === 'where') ans = q.done ? '' : '<div class="muted small">Click the square on the board.</div>';
    else if (q.kind === 'occ') ans = q.done ? '' : '<div class="pzl-actions"><button class="btn" data-va="yes">Yes</button><button class="btn" data-va="no">No</button></div>';
    else ans = q.done ? '' : `<div class="pzl-pick">${PIECES.map((p) => `<button class="pzl-pc" data-va="pick" data-p="${p}" title="${pname(p)}">${piece(p)}</button>`).join('')}</div>`;
    const fb = q.done ? `<div class="pzl-msg ${q.right ? 'ok' : 'bad'}">${q.right ? 'Correct.' : 'Not quite. ' + (q.kind === 'where' ? `It is on ${q.sq}.` : q.kind === 'what' ? `It is the ${pname(q.code)}.` : q.yes ? 'There is a piece there.' : 'The square is empty.')}</div><div class="pzl-actions"><button class="btn primary" data-va="qnext">${R.qi + 1 >= R.q.length ? 'Finish' : 'Next question'}</button></div>` : '';
    main = `<div class="pzl-card"><div class="pzl-line"><span class="muted small">Question ${R.qi + 1} of ${R.q.length}</span></div><div class="pzl-q">${esc(q.text)}</div>${ans}${fb}</div>`;
  } else if (R.phase === 'result') {
    const r = R.result, pct = Math.round(r.acc * 100);
    let detail = '';
    if (r.qs) detail = `<div class="pzl-msg ${pct >= 80 ? 'ok' : 'info'}">${R.right} of ${R.q.length} right</div>`;
    else if (r.d) {
      const d = r.d, list = (arr, f) => (arr.length ? `<ul>${arr.map((x) => `<li>${f(x)}</li>`).join('')}</ul>` : '');
      detail = `<div class="pzl-msg ${pct === 100 ? 'ok' : 'info'}">${r.squares} of 64 squares right · piece accuracy ${pct}%</div>
        <div class="pzl-diff">
          ${d.missing.length ? `<div><span class="dot blue"></span><b>Missing (${d.missing.length})</b>${list(d.missing, (x) => `${pname(x.a)} on ${x.sq}`)}</div>` : ''}
          ${d.extra.length ? `<div><span class="dot red"></span><b>Extra (${d.extra.length})</b>${list(d.extra, (x) => `${pname(x.u)} on ${x.sq}`)}</div>` : ''}
          ${d.wrong.length ? `<div><span class="dot amber"></span><b>Wrong piece (${d.wrong.length})</b>${list(d.wrong, (x) => `${x.sq}: you put the ${pname(x.u)}, it is the ${pname(x.a)}`)}</div>` : ''}
        </div>
        <div class="muted small">${R.showAnswer ? 'Showing the correct position.' : 'Your board, with circles: blue = a piece belongs here, red = extra piece, amber = wrong piece.'}</div>`;
    } else detail = '<div class="pzl-msg info">The correct final position is on the board.</div>';
    main = `<div class="pzl-card"><div class="pzl-line"><b>${r.gave ? 'Answer' : pct === 100 ? 'Perfect' : pct + '%'}</b> <span class="muted small">${R.sans.length} plies · ${esc(R.label)}</span></div>
      ${detail}
      <div class="pzl-moves">${R.tokens.map((t) => `<span>${t.n ? `<i>${t.n}</i>` : ''}${esc(t.san)}</span>`).join(' ')}</div>
      <div class="pzl-actions">${r.d ? `<button class="btn" data-va="toggle">${R.showAnswer ? 'Show my board' : 'Show correct position'}</button>` : ''}<button class="btn primary" data-va="new">Next position</button></div></div>`;
  }
  const avg = V.rounds ? Math.round((V.accSum / V.rounds) * 100) : 0;
  ctx.body.innerHTML = opts + main + `<div class="muted small">Rounds ${V.rounds} · perfect ${V.perfect} · average ${avg}%</div>`;
  if (R.phase === 'memorize') showStart();
  if (R.phase === 'answer') { board.setInteractive(!tool); ctx.palette.classList.toggle('hidden', V.variant !== 'rebuild'); }
  else ctx.palette.classList.add('hidden');
  if (R.phase === 'questions') {
    board.setInteractive(false);
    const q = R.q[R.qi];
    if (!q.done) board.setCircles(q.kind !== 'where' ? [{ sq: q.sq, color: '#f1a124' }] : []);
  }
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

function drillHome() {
  D = null;
  ctx.turn.innerHTML = '';
  const st = V.drill || {};
  ctx.body.innerHTML = `<div class="pzl-card"><div class="pzl-line"><b>Quick drills</b> <span class="muted small">no board, 15 questions each</span></div>
    <div class="pzl-drills">
      <button class="btn" data-dk="color"><b>Square colors</b><span class="muted small">light or dark? ${st.color ? `best ${st.color}` : ''}</span></button>
      <button class="btn" data-dk="knight"><b>Knight routes</b><span class="muted small">fewest knight moves between two squares ${st.knight ? `· best ${st.knight}` : ''}</span></button>
      <button class="btn" data-dk="blind"><b>Blindfold: knight jumps</b><span class="muted small">which square is a knight's move away? ${st.blind ? `· best ${st.blind}` : ''}</span></button>
    </div></div>`;
}

function drillStart(kind) { D = { kind, n: 0, right: 0, t0: 0, ms: 0, total: 15 }; drillNext(); }

function drillNext() {
  const d = D;
  if (d.n >= d.total) { drillDone(); return; }
  d.n++; d.fb = null;
  if (d.kind === 'color') { d.sq = pick(SQUARES); d.opts = [['light', 'Light'], ['dark', 'Dark']]; d.ans = isLight(d.sq) ? 'light' : 'dark'; d.q = `Is <b class="pzl-sqname">${d.sq}</b> a light or a dark square?`; }
  else if (d.kind === 'knight') {
    let a, b; do { a = pick(SQUARES); b = pick(SQUARES); } while (a === b);
    d.ans = String(knightDist(a, b)); d.opts = [1, 2, 3, 4, 5, 6].map((n) => [String(n), String(n)]);
    d.q = `Fewest knight moves from <b class="pzl-sqname">${a}</b> to <b class="pzl-sqname">${b}</b>?`;
  } else {
    const a = pick(SQUARES), ok = knightMoves(a), good = pick(ok);
    const bad = shuffle(SQUARES.filter((s) => s !== a && !ok.includes(s))).slice(0, 3);
    d.ans = good; d.opts = shuffle([good, ...bad]).map((s) => [s, s]);
    d.q = `Which of these is one knight's move from <b class="pzl-sqname">${a}</b>?`;
  }
  d.t0 = performance.now();
  drillRender();
}

function drillAnswer(v) {
  if (!D || D.fb) return;
  D.ms += performance.now() - D.t0;
  const ok = v === D.ans;
  if (ok) D.right++;
  D.fb = ok ? 'ok' : 'bad';
  drillRender();
  if (ok) setTimeout(() => { if (D && D.fb === 'ok') drillNext(); }, 250);
}

function drillRender() {
  const d = D;
  ctx.body.innerHTML = `<div class="pzl-card"><div class="pzl-line"><span class="muted small">Question ${d.n} of ${d.total} · ${d.right} right</span></div>
    <div class="pzl-q">${d.q}</div>
    <div class="pzl-actions">${d.opts.map(([v, l]) => `<button class="btn ${d.fb && v === d.ans ? 'primary' : ''}" data-dr="${esc(v)}">${l}</button>`).join('')}</div>
    ${d.fb === 'bad' ? `<div class="pzl-msg bad">Not quite: the answer is ${esc(d.ans)}.</div><div class="pzl-actions"><button class="btn primary" data-dr-next="1" onclick="">Next</button></div>` : ''}</div>`;
  const nx = ctx.body.querySelector('[data-dr-next]');
  if (nx) nx.onclick = (e) => { e.stopPropagation(); drillNext(); };
}

async function drillDone() {
  const avg = D.ms / D.total / 1000;
  const score = `${D.right}/${D.total} · ${avg.toFixed(1)}s`;
  V.drill = V.drill || {};
  const prev = V.drill[D.kind];
  if (!prev || +prev.split('/')[0] < D.right) V.drill[D.kind] = score;
  persist();
  const kind = D.kind;
  ctx.body.innerHTML = `<div class="pzl-card"><div class="pzl-line"><b>${score}</b> <span class="muted small">right · average time per answer</span></div>
    <div class="pzl-actions"><button class="btn primary" data-dk="${kind}">Again</button><button class="btn" data-dk="home">Back</button></div></div>`;
  ctx.body.querySelector('[data-dk="home"]').onclick = (e) => { e.stopPropagation(); drillHome(); };
}
