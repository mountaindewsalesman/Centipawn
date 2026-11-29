// Floating mini board for looking at an engine line (or any sequence of moves) without leaving the game.
// You can step through it, see the engine's view of each position, and play your own moves to test ideas.
import { Chess } from '../vendor/chess.js';
import { Board } from './board.js';
import { $, $$, esc, playSound, playMoveSound } from './state.js';
import { badgeSvg, CLASSES } from './classes.js';
import { winW, formatEval } from './evals.js';
import { sanLine, numberedLine, commentParts } from './coach.js';

const V = {
  open: false,
  openSeq: 0,
  startFen: null,
  moves: [], // { san, uci, from, to, color, captured, before, after }
  origLen: 0, // moves that came with the line; anything after is the user's own exploration
  idx: 0,
  evals: new Map(), // fen -> position eval
  review: null,
  token: 0,
  autoplay: null,
};

let deps = null;
let root, board;

/** deps: { evalPosition(fen, rootFen, moves, depth), buildReview, userColor(), orientation(), sendToBoard(startFen, moves, idx) → bool } */
export function initViewer(d) {
  deps = d;
  root = document.createElement('div');
  root.className = 'lv hidden';
  root.innerHTML = `
    <div class="lv-head"><span class="lv-grip">⋮⋮</span><span class="lv-title"></span>
      <button class="lv-x" data-lv="flip" title="Flip board">⇅</button><button class="lv-x" data-lv="close" title="Close (Esc)">✕</button></div>
    <div class="lv-main">
      <div class="lv-boardwrap"><div class="lv-evalbar"><i></i></div><div class="lv-board"></div></div>
      <div class="lv-info"></div>
      <div class="lv-moves"></div>
      <div class="lv-comment"></div>
      <div class="lv-controls">
        <button class="icon-btn" data-lv="start" title="Start">⏮</button>
        <button class="icon-btn" data-lv="prev" title="Back (←)">◀</button>
        <button class="icon-btn" data-lv="play" title="Play through">▶︎▶︎</button>
        <button class="icon-btn" data-lv="next" title="Forward (→)">▶</button>
        <button class="icon-btn" data-lv="end" title="End">⏭</button>
        <span class="spacer"></span>
        <button class="btn" data-lv="send" title="Continue exploring this on the main board">Open on main board</button>
      </div>
      <div class="lv-hint muted small">Drag pieces to try your own moves — each one gets evaluated.</div>
    </div>`;
  document.body.appendChild(root);
  board = new Board($('.lv-board', root), {
    onMove: onUserMove,
    legalDests: (sq) => { try { return new Chess(curFen()).moves({ square: sq, verbose: true }).map((m) => m.to); } catch { return []; } },
    turnColor: () => curFen().split(' ')[1],
  });
  $$('[data-lv]', root).forEach((b) => b.addEventListener('click', () => action(b.dataset.lv)));
  // keys go to the viewer while it is open
  document.addEventListener('keydown', (e) => {
    if (!V.open || (e.target.closest && e.target.closest('input, textarea, select, dialog'))) return;
    const map = { ArrowLeft: 'prev', ArrowRight: 'next', ArrowUp: 'start', ArrowDown: 'end', Escape: 'close' };
    if (!map[e.key]) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    action(map[e.key]);
  }, true);
  makeDraggable();
}

export const viewerOpen = () => V.open;

/** open the viewer on a line: fen = position the line starts from, ucis = the moves */
/** orientation of the board the user is looking at right now (Analysis or Practice), so the mini board matches it */
function visibleOrientation() {
  const el = [...document.querySelectorAll('#board, #pzBoard')].find((b) => b.offsetParent !== null);
  return el ? el.dataset.orientation : null;
}

export function openViewer({ fen, ucis = [], title = 'Line', idx = 1, orientation = null }) {
  stopAutoplay();
  const chess = new Chess(fen);
  const moves = [];
  for (const u of ucis) {
    const before = chess.fen();
    try {
      const m = chess.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
      moves.push({ san: m.san, uci: m.lan, from: m.from, to: m.to, color: m.color, captured: m.captured || null, before, after: m.after });
    } catch { break; }
  }
  const target = Math.min(idx, moves.length);
  // start from the position *before* the line, then play up to the requested move so the first move is visible
  Object.assign(V, { open: true, startFen: fen, moves, origLen: moves.length, idx: 0, review: null });
  $('.lv-title', root).textContent = title;
  root.classList.remove('hidden');
  board.setOrientation(orientation || visibleOrientation() || deps.orientation());
  render({ animate: false });
  evaluate();
  const open = ++V.openSeq;
  if (target > 0) {
    let k = 0;
    const stepIn = () => {
      if (!V.open || V.openSeq !== open || V.idx !== k) return; // the user took over
      V.idx = ++k;
      render();
      clickFor(V.moves[k - 1]);
      if (k < target) setTimeout(stepIn, 550);
    };
    setTimeout(stepIn, 420);
  }
}

export function closeViewer() {
  stopAutoplay();
  V.open = false;
  V.token++;
  root.classList.add('hidden');
}

const curFen = () => (V.idx === 0 ? V.startFen : V.moves[V.idx - 1].after);

function action(a) {
  if (a === 'close') return closeViewer();
  if (a === 'flip') { board.flip(); return render({ animate: false }); }
  if (a === 'play') { if (V.autoplay) stopAutoplay(); else startAutoplay(); return; }
  if (a === 'send') {
    if (deps.sendToBoard(V.startFen, V.moves, V.idx)) closeViewer();
    return;
  }
  stopAutoplay();
  const before = V.idx;
  if (a === 'prev') V.idx = Math.max(0, V.idx - 1);
  else if (a === 'next') V.idx = Math.min(V.moves.length, V.idx + 1);
  else if (a === 'start') V.idx = 0;
  else if (a === 'end') V.idx = V.moves.length;
  if (V.idx !== before) { render(); if (V.idx > before) clickFor(V.moves[V.idx - 1]); }
}

function clickFor(m) {
  if (!m) return;
  playMoveSound(m);
}

function startAutoplay() {
  if (V.idx >= V.moves.length) V.idx = 0;
  $('[data-lv="play"]', root).classList.add('on');
  V.autoplay = setInterval(() => {
    if (V.idx >= V.moves.length) return stopAutoplay();
    V.idx++;
    render();
    clickFor(V.moves[V.idx - 1]);
  }, 900);
}

function stopAutoplay() {
  if (V.autoplay) clearInterval(V.autoplay);
  V.autoplay = null;
  root && $('[data-lv="play"]', root).classList.remove('on');
}

function onUserMove(from, to, promotion) {
  const fen = curFen();
  let m;
  try { m = new Chess(fen).move({ from, to, promotion: promotion || 'q' }); } catch { render(); return; }
  const mv = { san: m.san, uci: m.lan, from: m.from, to: m.to, color: m.color, captured: m.captured || null, before: fen, after: m.after };
  clickFor(mv);
  if (V.moves[V.idx] && V.moves[V.idx].uci === mv.uci) { V.idx++; render(); return; }
  V.moves = V.moves.slice(0, V.idx).concat(mv);
  V.origLen = Math.min(V.origLen, V.idx);
  V.idx++;
  V.review = null;
  render();
  evaluate();
}

/** evaluate every position of the line, then classify the moves */
async function evaluate() {
  const token = ++V.token;
  const fens = [V.startFen, ...V.moves.map((m) => m.after)];
  const moves = V.moves;
  const depth = 14;
  const positions = await Promise.all(fens.map((fen, i) => {
    const p = deps.evalPosition(fen, V.startFen, moves.slice(0, i).map((m) => m.uci), depth);
    p.then((pos) => {
      if (token !== V.token) return;
      V.evals.set(fen, pos);
      if (fen === curFen()) renderInfo();
    }).catch(() => {});
    return p;
  })).catch(() => null);
  if (!positions || token !== V.token) return;
  V.review = deps.buildReview({ startFen: V.startFen, moves, timeControl: '', userColor: deps.userColor() }, positions, depth);
  render({ animate: false });
}

// ---------------------------------------------------------------- rendering

function render({ animate = true } = {}) {
  const fen = curFen();
  board.setPosition(fen, { animate });
  const m = V.idx > 0 ? V.moves[V.idx - 1] : null;
  const r = V.review && m ? V.review.moves[V.idx - 1] : null;
  board.setLastMove(m ? { from: m.from, to: m.to, cls: r ? r.cls : null } : null);
  board.setBadge(m && r ? { sq: m.to, cls: r.cls } : null);
  renderInfo();
  renderMoves();
}

function renderInfo() {
  const fen = curFen();
  const pos = V.evals.get(fen) || (V.review ? V.review.positions[V.idx] : null);
  const bar = $('.lv-evalbar', root);
  const flipped = board.orientation === 'b';
  bar.classList.toggle('flipped', flipped);
  const w = pos ? winW(pos.eval) : 50;
  $('i', bar).style.height = (pos ? 5 + w * 0.9 : 50) + '%';
  const best = pos && pos.lines[0] ? pos.lines[0].pv : null;
  board.setArrows(best && best[0] ? [{ from: best[0].slice(0, 2), to: best[0].slice(2, 4), color: 'rgba(79,156,255,1)', opacity: 0.8, width: 0.14 }] : []);
  const info = $('.lv-info', root);
  if (!pos) { info.innerHTML = '<span class="muted small">Evaluating…</span>'; }
  else {
    const sans = best ? sanLine(fen, best, 6) : [];
    const ev = pos.eval;
    info.innerHTML = `<span class="ev ${winW(ev) >= 50 ? 'white' : 'black'}">${formatEval(ev)}</span>
      ${sans.length ? `<span class="small">Engine: <b>${esc(numberedLine(fen, sans))}</b></span>` : '<span class="muted small">Game over</span>'}`;
  }
  const m = V.idx > 0 ? V.moves[V.idx - 1] : null;
  const r = V.review && m ? V.review.moves[V.idx - 1] : null;
  const cbox = $('.lv-comment', root);
  if (r) {
    cbox.innerHTML = `<div class="lv-cls">${badgeSvg(r.cls, 18)}<b style="color:${CLASSES[r.cls].color}">${esc(m.san)} — ${CLASSES[r.cls].label}</b></div><div class="coach-text">${renderComment(r.comment)}</div>`;
    bindLinks(cbox);
  } else cbox.innerHTML = m && !V.review ? '<span class="muted small">Classifying moves…</span>' : '';
}

function renderMoves() {
  const box = $('.lv-moves', root);
  const [, turn, , , , full] = V.startFen.split(' ');
  let n = +full || 1, white = turn === 'w';
  const html = [`<span class="lv-m ${V.idx === 0 ? 'cur' : ''}" data-i="0" title="Starting position">start</span>`];
  V.moves.forEach((m, i) => {
    const r = V.review && V.review.moves[i];
    const label = (white ? `${n}.` : i === 0 ? `${n}…` : '') + m.san;
    if (!white) n++;
    white = !white;
    html.push(`<span class="lv-m ${V.idx === i + 1 ? 'cur' : ''} ${i >= V.origLen ? 'mine' : ''}" data-i="${i + 1}">${r ? badgeSvg(r.cls, 13) : ''}${esc(label)}</span>`);
  });
  box.innerHTML = html.join('');
  $$('.lv-m', box).forEach((el) => el.addEventListener('click', () => { stopAutoplay(); V.idx = +el.dataset.i; render(); }));
  const cur = $('.lv-m.cur', box);
  if (cur) cur.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

/** comment text → HTML, with engine lines turned into links that open in the viewer */
// "A stretch at this level …" notes now live in the Explorer tab; strip them from comments saved by older versions
const DIFF_NOTE = /\s*(?:Within reach at this level|A stretch at this level|Hard at this level|Hard to see)[:( ][^]*?(?:\.|—[^.]*\.)(?=\s|$)/g;
export function renderComment(text, boldFn = (t) => esc(t)) {
  return commentParts(String(text || '').replace(DIFF_NOTE, '')).map((p) => (p.fen
    ? `<a class="line-link" href="#" data-fen="${esc(p.fen)}" data-uci="${esc(p.ucis.join(' '))}" data-idx="${p.ucis.length}" title="Play this line on a mini board">${boldFn(p.text)}</a>`
    : boldFn(p.text))).join('');
}

/** make .line-link elements inside `el` open the viewer */
export function bindLinks(el) {
  $$('.line-link', el).forEach((a) => a.addEventListener('click', (e) => {
    e.preventDefault();
    openViewer({ fen: a.dataset.fen, ucis: a.dataset.uci.split(' ').filter(Boolean), title: a.dataset.title || a.textContent.trim(), idx: +a.dataset.idx || 1 });
  }));
}

function makeDraggable() {
  const head = $('.lv-head', root);
  let drag = null;
  head.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    const r = root.getBoundingClientRect();
    drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
    head.setPointerCapture(e.pointerId);
  });
  head.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const x = Math.max(0, Math.min(innerWidth - 80, e.clientX - drag.dx));
    const y = Math.max(0, Math.min(innerHeight - 40, e.clientY - drag.dy));
    Object.assign(root.style, { left: x + 'px', top: y + 'px', right: 'auto', bottom: 'auto' });
  });
  head.addEventListener('pointerup', () => { drag = null; });
}
