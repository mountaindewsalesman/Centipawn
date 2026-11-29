// Interactive chessboard: animated pieces, drag/click moves, user arrows, engine arrows, badges, tactical overlays.
import { badgeSvg, CLASSES } from './classes.js';

const FILES = 'abcdefgh';
const SVGNS = 'http://www.w3.org/2000/svg';
const PIECE_URL = 'assets/pieces.svg';

function parsePlacement(fen) {
  const map = new Map();
  const rows = fen.split(' ')[0].split('/');
  for (let r = 0; r < 8; r++) {
    let f = 0;
    for (const ch of rows[r]) {
      if (/\d/.test(ch)) f += +ch;
      else { map.set(FILES[f] + (8 - r), (ch === ch.toUpperCase() ? 'w' : 'b') + ch.toLowerCase()); f++; }
    }
  }
  return map;
}

const el = (tag, cls, parent) => { const e = document.createElement(tag); if (cls) e.className = cls; if (parent) parent.appendChild(e); return e; };
const svg = (tag, attrs, parent) => {
  const e = document.createElementNS(SVGNS, tag);
  for (const k in attrs) e.setAttribute(k, attrs[k]);
  if (parent) parent.appendChild(e);
  return e;
};

export class Board {
  constructor(root, { onMove, legalDests, turnColor } = {}) {
    this.root = root;
    root.__board = this; // handy for debugging from the console
    root.classList.add('board');
    root.innerHTML = '';
    this.onMove = onMove || (() => false);
    this.legalDests = legalDests || (() => []);
    this.turnColor = turnColor || (() => 'w');
    this.orientation = 'w';
    root.dataset.orientation = 'w'; // lets other views (e.g. the mini board) match this board
    this.interactive = true;
    this.placement = new Map();
    this.pieceEls = new Map(); // square -> element
    this.userArrows = [];
    this.userCircles = [];
    this.arrows = [];
    this.circles = [];
    this.overlay = null;
    this.selected = null;

    this.squaresEl = el('div', 'squares', root);
    this.squares = new Map();
    for (let i = 0; i < 64; i++) {
      const s = el('div', 'sq', this.squaresEl);
      this.squares.set(i, s);
    }
    this.underSvg = svg('svg', { class: 'under', viewBox: '0 0 8 8', preserveAspectRatio: 'none' }, root);
    this.piecesEl = el('div', 'pieces', root);
    this.overSvg = svg('svg', { class: 'over', viewBox: '0 0 8 8' }, root);
    this.badgeEl = el('div', 'badge-layer', root);
    this.promoEl = el('div', 'promo hidden', root);
    this._layoutSquares();
    this._bindPointer();
  }

  // ---------------------------------------------------------------- geometry

  _xy(sq) {
    const f = FILES.indexOf(sq[0]), r = +sq[1] - 1;
    return this.orientation === 'w' ? [f, 7 - r] : [7 - f, r];
  }

  _sqAt(clientX, clientY) {
    const b = this.root.getBoundingClientRect();
    const x = Math.floor(((clientX - b.left) / b.width) * 8), y = Math.floor(((clientY - b.top) / b.height) * 8);
    if (x < 0 || x > 7 || y < 0 || y > 7) return null;
    return this.orientation === 'w' ? FILES[x] + (8 - y) : FILES[7 - x] + (y + 1);
  }

  _layoutSquares() {
    for (let i = 0; i < 64; i++) {
      const x = i % 8, y = Math.floor(i / 8);
      const sq = this.orientation === 'w' ? FILES[x] + (8 - y) : FILES[7 - x] + (y + 1);
      const d = this.squares.get(i);
      d.dataset.sq = sq;
      const light = (FILES.indexOf(sq[0]) + +sq[1]) % 2 === 1;
      d.className = 'sq ' + (light ? 'light' : 'dark');
      d.innerHTML = '';
      if (y === 7) el('span', 'coord file', d).textContent = sq[0];
      if (x === 0) el('span', 'coord rank', d).textContent = sq[1];
    }
    this.sqEl = new Map([...this.squares.values()].map((d) => [d.dataset.sq, d]));
  }

  setOrientation(c) {
    if (c === this.orientation) return;
    this.orientation = c;
    this.root.dataset.orientation = c;
    this._layoutSquares();
    for (const [sq, e] of this.pieceEls) this._place(e, sq);
    this._applyHighlights();
    this.renderOverlays();
  }

  flip() { this.setOrientation(this.orientation === 'w' ? 'b' : 'w'); }

  // ---------------------------------------------------------------- pieces

  _place(e, sq) {
    const [x, y] = this._xy(sq);
    e.style.transform = `translate(${x * 100}%, ${y * 100}%)`;
    e.dataset.sq = sq;
  }

  _makePiece(code) {
    const e = el('div', 'piece');
    e.dataset.piece = code;
    e.innerHTML = `<svg viewBox="0 0 40 40"><use href="${PIECE_URL}#${code}"></use></svg>`;
    this.piecesEl.appendChild(e);
    return e;
  }

  /** show a position; pieces that moved slide to their new squares */
  setPosition(fen, { animate = true } = {}) {
    if (this.noAnim) animate = false; // e.g. bullet games: pieces jump straight to their squares
    const next = parsePlacement(fen);
    this.fen = fen;
    const old = this.pieceEls;
    const keep = new Map();
    const vacated = [];
    for (const [sq, e] of old) {
      if (next.get(sq) === e.dataset.piece) keep.set(sq, e);
      else vacated.push(e);
    }
    const needed = [...next].filter(([sq]) => !keep.has(sq));
    const dist = (a, b) => { const [x1, y1] = this._xy(a), [x2, y2] = this._xy(b); return Math.hypot(x1 - x2, y1 - y2); };
    this.piecesEl.classList.toggle('no-anim', !animate);
    for (const [sq, code] of needed) {
      let bestI = -1, bestD = 99;
      vacated.forEach((e, i) => { if (e && e.dataset.piece === code) { const d = dist(e.dataset.sq, sq); if (d < bestD) { bestD = d; bestI = i; } } });
      let e;
      if (bestI >= 0 && animate) { e = vacated[bestI]; vacated[bestI] = null; }
      else { e = this._makePiece(code); }
      this._place(e, sq);
      keep.set(sq, e);
    }
    for (const e of vacated) if (e) {
      if (animate) { e.classList.add('fading'); setTimeout(() => e.remove(), 160); } else e.remove();
    }
    this.pieceEls = keep;
    if (!animate) void this.piecesEl.offsetWidth;
    this.piecesEl.classList.remove('no-anim');
    // keep a selected piece selected when the opponent moves (only drop it if that piece left its square)
    const selCode = this.selected ? this.placement.get(this.selected) : null;
    this.placement = next;
    if (this.selected && (!selCode || next.get(this.selected) !== selCode)) this.selected = null;
    this._applyHighlights();
  }

  // ---------------------------------------------------------------- highlights & badges

  /** lastMove: {from,to,cls?} */
  setLastMove(lm) { this.lastMove = lm; this._applyHighlights(); }
  setCheck(sq) { this.checkSq = sq; this._applyHighlights(); }
  /** queued premoves [{from, to}…] (or one, or null) to highlight */
  setPremove(pm) { this.premove = pm ? [].concat(pm) : null; this._applyHighlights(); }

  _applyHighlights() {
    for (const d of this.squares.values()) {
      d.classList.remove('last', 'check', 'selected', 'dest', 'dest-cap', 'premove');
      d.style.removeProperty('--hl');
    }
    if (this.lastMove) {
      const color = this.lastMove.cls && CLASSES[this.lastMove.cls] ? CLASSES[this.lastMove.cls].color : null;
      for (const sq of [this.lastMove.from, this.lastMove.to]) {
        const d = this.sqEl.get(sq);
        if (!d) continue;
        d.classList.add('last');
        if (color) d.style.setProperty('--hl', color);
      }
    }
    if (this.checkSq) this.sqEl.get(this.checkSq)?.classList.add('check');
    if (this.premove) for (const p of this.premove) for (const sq of [p.from, p.to]) this.sqEl.get(sq)?.classList.add('premove');
    if (this.selected) {
      this.sqEl.get(this.selected)?.classList.add('selected');
      for (const t of this.legalDests(this.selected)) this.sqEl.get(t)?.classList.add(this.placement.has(t) ? 'dest-cap' : 'dest');
    }
    this._renderBadge();
  }

  setBadge(b) { this.badge = b; this._renderBadge(); }

  _renderBadge() {
    this.badgeEl.innerHTML = '';
    if (!this.badge || !this.badge.cls) return;
    const [x, y] = this._xy(this.badge.sq);
    const d = el('div', 'sq-badge', this.badgeEl);
    d.style.left = `calc(${(x + 1) * 12.5}% - 3.3%)`;
    d.style.top = `calc(${y * 12.5}% - 1.4%)`;
    d.innerHTML = badgeSvg(this.badge.cls, 64);
  }

  // ---------------------------------------------------------------- arrows & overlays

  /** arrows: [{from,to,color,width?,opacity?,label?}] */
  setArrows(arrows) { this.arrows = arrows || []; this.renderOverlays(); }
  setOverlay(ov) { this.overlay = ov; this.renderOverlays(); }
  setCircles(c) { this.circles = c || []; this.renderOverlays(); }
  clearUserDrawings() { this.userArrows = []; this.userCircles = []; this.renderOverlays(); }

  _center(sq) { const [x, y] = this._xy(sq); return [x + 0.5, y + 0.5]; }

  _arrow(parent, a) {
    const [x1, y1] = this._center(a.from), [x2, y2] = this._center(a.to);
    const g = svg('g', { opacity: a.opacity ?? 0.85, class: 'arrow' }, parent);
    const w = a.width || 0.16, hw = w * 2.6, hl = w * 2.4;
    const dx = x2 - x1, dy = y2 - y1;
    const isKnight = (Math.abs(dx) === 1 && Math.abs(dy) === 2) || (Math.abs(dx) === 2 && Math.abs(dy) === 1);
    let pts;
    if (isKnight) {
      // L-shaped: go the long way first, then turn
      const corner = Math.abs(dx) > Math.abs(dy) ? [x2, y1] : [x1, y2];
      pts = [[x1, y1], corner, [x2, y2]];
    } else pts = [[x1, y1], [x2, y2]];
    const [px, py] = pts[pts.length - 2];
    const len = Math.hypot(x2 - px, y2 - py), ux = (x2 - px) / len, uy = (y2 - py) / len;
    const tip = [x2 - ux * 0.08, y2 - uy * 0.08];
    const base = [tip[0] - ux * hl, tip[1] - uy * hl];
    const shaft = pts.slice(0, -1).concat([base]);
    // start slightly off-centre from the origin square like chess.com
    const sx = shaft[1][0] - shaft[0][0], sy = shaft[1][1] - shaft[0][1], sl = Math.hypot(sx, sy) || 1;
    shaft[0] = [shaft[0][0] + (sx / sl) * 0.18, shaft[0][1] + (sy / sl) * 0.18];
    svg('polyline', {
      points: shaft.map((p) => p.join(',')).join(' '), fill: 'none', stroke: a.color,
      'stroke-width': w, 'stroke-linejoin': 'miter', 'stroke-linecap': 'butt',
      ...(a.dash ? { 'stroke-dasharray': `${w * 1.6} ${w * 1.1}` } : {}),
    }, g);
    svg('polygon', {
      points: [tip, [base[0] - uy * hw / 2, base[1] + ux * hw / 2], [base[0] + uy * hw / 2, base[1] - ux * hw / 2]].map((p) => p.join(',')).join(' '),
      fill: a.color,
    }, g);
    if (a.label) {
      const t = svg('text', { x: tip[0] - ux * 0.55, y: tip[1] - uy * 0.55 + 0.09, class: 'arrow-label', 'text-anchor': 'middle' }, g);
      t.textContent = a.label;
    }
  }

  renderOverlays() {
    const over = this.overSvg, under = this.underSvg;
    over.innerHTML = '';
    under.innerHTML = '';
    const ov = this.overlay;
    if (ov) {
      for (const h of ov.loose || []) {
        const [cx, cy] = this._center(h.sq);
        svg('circle', { cx: cx - 0.36, cy: cy + 0.36, r: 0.07, class: 'ov-loose' }, over);
      }
      for (const h of ov.harassed || []) {
        const [cx, cy] = this._center(h.sq);
        svg('circle', { cx, cy, r: 0.44, class: 'ov-harassed' }, under);
      }
      for (const h of ov.hanging || []) {
        const [cx, cy] = this._center(h.sq);
        svg('circle', { cx, cy, r: 0.45, class: 'ov-hanging' }, under);
        const tag = svg('g', { class: 'ov-tag' }, over);
        svg('circle', { cx: cx - 0.33, cy: cy - 0.33, r: 0.13, class: 'ov-hanging-dot' }, tag);
        const t = svg('text', { x: cx - 0.33, y: cy - 0.285, 'text-anchor': 'middle', class: 'ov-tag-text' }, tag);
        t.textContent = '!';
      }
      for (const p of ov.pins || []) {
        const [x1, y1] = this._center(p.pinner), [x2, y2] = this._center(p.target);
        svg('line', { x1, y1, x2, y2, class: 'ov-pin' + (p.absolute ? ' abs' : '') }, over);
        const [cx, cy] = this._center(p.pinned);
        const tag = svg('g', { class: 'ov-tag' }, over);
        svg('circle', { cx: cx + 0.33, cy: cy + 0.33, r: 0.13, class: 'ov-pin-dot' }, tag);
        // tiny pushpin glyph
        svg('path', { d: `M${cx + 0.33} ${cy + 0.27} l0 0.12 M${cx + 0.27} ${cy + 0.27} h0.12`, class: 'ov-pin-glyph' }, tag);
      }
    }
    for (const a of this.arrows) this._arrow(over, a);
    for (const c of this.circles.concat(this.userCircles)) {
      const [cx, cy] = this._center(c.sq);
      svg('circle', { cx, cy, r: 0.46, fill: 'none', stroke: c.color, 'stroke-width': 0.07, opacity: 0.85 }, over);
    }
    for (const a of this.userArrows) this._arrow(over, { ...a, opacity: 0.8 });
    if (this._drawing && this._drawing.to && this._drawing.to !== this._drawing.from) this._arrow(over, { ...this._drawing, opacity: 0.6 });
  }

  // ---------------------------------------------------------------- interaction

  setInteractive(v) { this.interactive = v; this.root.classList.toggle('readonly', !v); }

  _clearSelection() { this.selected = null; this._applyHighlights(); }

  _select(sq) { this.selected = sq; this._applyHighlights(); }

  _userColor(e) {
    if (e.shiftKey) return '#e2493b';
    if (e.ctrlKey || e.metaKey) return '#3b8fe2';
    if (e.altKey) return '#3fae5b';
    return '#f1a124';
  }

  _bindPointer() {
    const root = this.root;
    root.addEventListener('contextmenu', (e) => e.preventDefault());
    root.addEventListener('pointerdown', (e) => {
      if (e.target.closest('.promo')) return;
      const sq = this._sqAt(e.clientX, e.clientY);
      if (!sq) return;
      if (e.button === 2) {
        if (this.canDraw && !this.canDraw()) return; // e.g. Board Vision: right-click means something else there
        this._drawing = { from: sq, to: sq, color: this._userColor(e) };
        return;
      }
      if (e.button !== 0) return;
      if (this.userArrows.length || this.userCircles.length) this.clearUserDrawings();
      if (!this.interactive) return;
      const code = this.placement.get(sq);
      if (this.selected && this.selected !== sq && this.legalDests(this.selected).includes(sq)) {
        this._tryMove(this.selected, sq);
        return;
      }
      if (code && this.turnColor().includes(code[0])) { // turnColor may be 'wb': either side can move
        const wasSelected = this.selected === sq;
        this._select(sq);
        const pe = this.pieceEls.get(sq);
        if (!pe) return;
        const rect = root.getBoundingClientRect();
        this._drag = { from: sq, el: pe, rect, moved: false, wasSelected, startX: e.clientX, startY: e.clientY };
        pe.classList.add('dragging');
        root.setPointerCapture(e.pointerId);
        this._dragTo(e.clientX, e.clientY);
      } else this._clearSelection();
    });
    root.addEventListener('pointermove', (e) => {
      if (this._drawing) {
        const sq = this._sqAt(e.clientX, e.clientY);
        if (sq && sq !== this._drawing.to) { this._drawing.to = sq; this.renderOverlays(); }
        return;
      }
      if (!this._drag) return;
      if (Math.hypot(e.clientX - this._drag.startX, e.clientY - this._drag.startY) > 3) this._drag.moved = true;
      this._dragTo(e.clientX, e.clientY);
    });
    const end = (e) => {
      if (this._drawing && e.button === 2) {
        const d = this._drawing; this._drawing = null;
        const to = this._sqAt(e.clientX, e.clientY) || d.to;
        if (to === d.from) {
          const i = this.userCircles.findIndex((c) => c.sq === to);
          if (i >= 0) this.userCircles.splice(i, 1); else this.userCircles.push({ sq: to, color: d.color });
        } else {
          const i = this.userArrows.findIndex((a) => a.from === d.from && a.to === to);
          if (i >= 0) this.userArrows.splice(i, 1); else this.userArrows.push({ from: d.from, to, color: d.color });
        }
        this.renderOverlays();
        return;
      }
      if (!this._drag) return;
      const dr = this._drag; this._drag = null;
      dr.el.classList.remove('dragging');
      dr.el.style.removeProperty('left'); dr.el.style.removeProperty('top');
      const to = this._sqAt(e.clientX, e.clientY);
      this._place(dr.el, dr.from);
      if (to && to !== dr.from && this.legalDests(dr.from).includes(to)) this._tryMove(dr.from, to, true);
      else if (!dr.moved && dr.wasSelected) this._clearSelection();
    };
    root.addEventListener('pointerup', end);
    root.addEventListener('pointercancel', end);
  }

  _dragTo(x, y) {
    const d = this._drag, r = d.rect, size = r.width / 8;
    d.el.style.transform = `translate(${x - r.left - size / 2}px, ${y - r.top - size / 2}px)`;
  }

  _tryMove(from, to, dragged = false) {
    const code = this.placement.get(from);
    const promo = code && code[1] === 'p' && (to[1] === '8' || to[1] === '1');
    this._clearSelection();
    if (promo) { this._askPromotion(from, to, code[0]); return; }
    // dropped pieces shouldn't slide in from the origin square
    if (dragged) this.piecesEl.classList.add('no-anim');
    this.onMove(from, to);
    if (dragged) requestAnimationFrame(() => this.piecesEl.classList.remove('no-anim'));
  }

  _askPromotion(from, to, color) {
    const p = this.promoEl;
    p.innerHTML = '';
    p.classList.remove('hidden');
    const [x, y] = this._xy(to);
    const box = el('div', 'promo-box', p);
    box.style.left = `${x * 12.5}%`;
    const down = y === 0;
    box.style.top = down ? '0' : 'auto';
    box.style.bottom = down ? 'auto' : '0';
    for (const t of ['q', 'n', 'r', 'b']) {
      const b = el('button', 'promo-piece', box);
      b.innerHTML = `<svg viewBox="0 0 40 40"><use href="${PIECE_URL}#${color}${t}"></use></svg>`;
      b.onclick = (ev) => { ev.stopPropagation(); p.classList.add('hidden'); this.onMove(from, to, t); };
    }
    p.onclick = () => p.classList.add('hidden');
  }
}
