// Evaluation graph (chess.com style: white area = White's winning chances) + a small trend chart.
import { CLASSES } from './classes.js';
import { winW, formatEval } from './evals.js';

const NS = 'http://www.w3.org/2000/svg';
const mk = (tag, attrs, parent) => {
  const e = document.createElementNS(NS, tag);
  for (const k in attrs) e.setAttribute(k, attrs[k]);
  if (parent) parent.appendChild(e);
  return e;
};

export class EvalGraph {
  constructor(root, { onSelect }) {
    this.root = root;
    this.onSelect = onSelect;
    root.classList.add('eval-graph');
    this.svg = mk('svg', { preserveAspectRatio: 'none' }, root);
    this.tip = document.createElement('div');
    this.tip.className = 'graph-tip hidden';
    root.appendChild(this.tip);
    this.ply = 0;
    const pick = (e) => {
      if (!this.points) return null;
      const r = this.svg.getBoundingClientRect();
      const n = this.points.length - 1;
      return Math.max(0, Math.min(n, Math.round(((e.clientX - r.left) / r.width) * n)));
    };
    root.addEventListener('pointermove', (e) => { const i = pick(e); if (i != null) this._hover(i); });
    root.addEventListener('pointerleave', () => { this.tip.classList.add('hidden'); this.hoverLine && this.hoverLine.setAttribute('opacity', 0); });
    root.addEventListener('click', (e) => { const i = pick(e); if (i != null) this.onSelect(i); });
    new ResizeObserver(() => this.render()).observe(root);
  }

  /** game + review → data points (ply 0..N) */
  setData(game, review) {
    this.game = game;
    this.review = review;
    this.points = review ? review.positions.map((p) => winW(p.eval)) : null;
    this.render();
  }

  setPly(ply) { this.ply = ply; this._cursor(); }

  render() {
    const svg = this.svg;
    svg.innerHTML = '';
    const W = this.root.clientWidth || 300, H = this.root.clientHeight || 80;
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    this.W = W; this.H = H;
    if (!this.points) return;
    const n = Math.max(1, this.points.length - 1);
    const x = (i) => (i / n) * W, y = (w) => H - (w / 100) * H;
    this.x = x; this.y = y;
    mk('rect', { x: 0, y: 0, width: W, height: H, class: 'g-black' }, svg);
    const d = `M0 ${H} ` + this.points.map((w, i) => `L${x(i).toFixed(1)} ${y(w).toFixed(1)}`).join(' ') + ` L${W} ${H} Z`;
    mk('path', { d, class: 'g-white' }, svg);
    mk('line', { x1: 0, x2: W, y1: H / 2, y2: H / 2, class: 'g-mid' }, svg);
    // key moments
    const r = this.review;
    r.moves.forEach((m, i) => {
      if (!['brilliant', 'great', 'mistake', 'miss', 'blunder'].includes(m.cls)) return;
      mk('circle', { cx: x(i + 1), cy: y(this.points[i + 1]), r: 3.6, fill: CLASSES[m.cls].color, class: 'g-dot' }, svg);
    });
    this.hoverLine = mk('line', { y1: 0, y2: H, class: 'g-hover', opacity: 0 }, svg);
    this.cursor = mk('line', { y1: 0, y2: H, class: 'g-cursor' }, svg);
    this._cursor();
  }

  _cursor() {
    if (!this.cursor || !this.points) return;
    const xx = this.x(Math.min(this.ply, this.points.length - 1));
    this.cursor.setAttribute('x1', xx); this.cursor.setAttribute('x2', xx);
  }

  _hover(i) {
    if (!this.review) return;
    const xx = this.x(i);
    this.hoverLine.setAttribute('x1', xx); this.hoverLine.setAttribute('x2', xx); this.hoverLine.setAttribute('opacity', 1);
    const ev = this.review.positions[i].eval;
    let label = 'Start';
    if (i > 0) {
      const m = this.game.moves[i - 1];
      const num = Math.floor((i - 1) / 2) + (+this.game.startFen.split(' ')[5] || 1);
      const black = m.color === 'b';
      label = `${num}${black ? '...' : '.'} ${m.san}`;
      const c = this.review.moves[i - 1].cls;
      if (CLASSES[c]) label += ` <span style="color:${CLASSES[c].color}">${CLASSES[c].label}</span>`;
    }
    this.tip.innerHTML = `${label} <b>${formatEval(ev)}</b>`;
    this.tip.classList.remove('hidden');
    const tw = this.tip.offsetWidth;
    this.tip.style.left = Math.max(0, Math.min(this.W - tw, xx - tw / 2)) + 'px';
  }
}

/** simple single-series line chart with hover: points [{x: ms, y: value, label}] */
export function trendChart(root, points, { yMin = 0, yMax = 100, fmt = (v) => v.toFixed(1), onClick } = {}) {
  root.innerHTML = '';
  root.classList.add('trend');
  if (points.length < 2) { root.innerHTML = '<div class="muted small">Analyze a few more games to see a trend.</div>'; return; }
  const W = root.clientWidth || 600, H = root.clientHeight || 160, pad = { l: 34, r: 10, t: 10, b: 20 };
  // fit the y-range to the data (rounded to tens) so differences are visible
  const ys = points.map((p) => p.y);
  yMin = Math.max(yMin, Math.floor((Math.min(...ys) - 3) / 10) * 10);
  yMax = Math.min(yMax, Math.max(yMin + 20, Math.ceil((Math.max(...ys) + 1) / 10) * 10));
  const s = mk('svg', { viewBox: `0 0 ${W} ${H}` }, root);
  const xs = points.map((p) => p.x), x0 = Math.min(...xs), x1 = Math.max(...xs);
  const X = (v) => pad.l + ((v - x0) / Math.max(1, x1 - x0)) * (W - pad.l - pad.r);
  const Y = (v) => pad.t + (1 - (v - yMin) / (yMax - yMin)) * (H - pad.t - pad.b);
  for (const g of [yMin, (yMin + yMax) / 2, yMax]) {
    mk('line', { x1: pad.l, x2: W - pad.r, y1: Y(g), y2: Y(g), class: 't-grid' }, s);
    const t = mk('text', { x: pad.l - 6, y: Y(g) + 4, 'text-anchor': 'end', class: 't-axis' }, s);
    t.textContent = Math.round(g);
  }
  // rolling average to show the trend through noisy single games
  const k = Math.max(1, Math.round(points.length / 8));
  const avg = points.map((_, i) => {
    const w = points.slice(Math.max(0, i - k + 1), i + 1);
    return w.reduce((a, p) => a + p.y, 0) / w.length;
  });
  for (const p of points) mk('circle', { cx: X(p.x), cy: Y(p.y), r: 2.5, class: 't-pt' }, s);
  mk('path', { d: avg.map((v, i) => `${i ? 'L' : 'M'}${X(points[i].x).toFixed(1)} ${Y(v).toFixed(1)}`).join(' '), class: 't-line' }, s);
  const hover = mk('g', { opacity: 0 }, s);
  const hl = mk('line', { y1: pad.t, y2: H - pad.b, class: 't-hover' }, hover);
  const hc = mk('circle', { r: 4.5, class: 't-hover-pt' }, hover);
  const tip = document.createElement('div');
  tip.className = 'graph-tip hidden';
  root.appendChild(tip);
  const nearest = (e) => {
    const r = s.getBoundingClientRect();
    const mx = ((e.clientX - r.left) / r.width) * W;
    let bi = 0;
    points.forEach((p, i) => { if (Math.abs(X(p.x) - mx) < Math.abs(X(points[bi].x) - mx)) bi = i; });
    return bi;
  };
  s.addEventListener('pointermove', (e) => {
    const i = nearest(e), p = points[i];
    hover.setAttribute('opacity', 1);
    hl.setAttribute('x1', X(p.x)); hl.setAttribute('x2', X(p.x));
    hc.setAttribute('cx', X(p.x)); hc.setAttribute('cy', Y(p.y));
    tip.innerHTML = `${p.label}<br><b>${fmt(p.y)}</b>`;
    tip.classList.remove('hidden');
    const r = s.getBoundingClientRect();
    tip.style.left = Math.max(0, Math.min(r.width - tip.offsetWidth, (X(p.x) / W) * r.width - tip.offsetWidth / 2)) + 'px';
    tip.style.top = '0px';
  });
  s.addEventListener('pointerleave', () => { hover.setAttribute('opacity', 0); tip.classList.add('hidden'); });
  if (onClick) s.addEventListener('click', (e) => onClick(points[nearest(e)]));
}

/** histogram: bins [{label, n, x0, x1}] with optional mean/median markers given in the same units as x0/x1 */
export function histChart(root, bins, { mean = null, median = null, fmt = (v) => v.toFixed(1), unit = 'games', offset = 0, onClick = null, selected = -1 } = {}) {
  root.innerHTML = '';
  root.classList.add('trend');
  if (!bins.some((b) => b.n)) { root.innerHTML = '<div class="muted small">No data for these games yet.</div>'; return; }
  const W = root.clientWidth || 600, H = root.clientHeight || 180, pad = { l: 34, r: 10, t: 16, b: 22 };
  const s = mk('svg', { viewBox: `0 0 ${W} ${H}` }, root);
  const nMax = Math.max(...bins.map((b) => b.n));
  const bw = (W - pad.l - pad.r) / bins.length;
  const Y = (n) => pad.t + (1 - n / nMax) * (H - pad.t - pad.b);
  for (const g of [0, Math.round(nMax / 2), nMax]) {
    mk('line', { x1: pad.l, x2: W - pad.r, y1: Y(g), y2: Y(g), class: 't-grid' }, s);
    mk('text', { x: pad.l - 6, y: Y(g) + 4, 'text-anchor': 'end', class: 't-axis' }, s).textContent = g;
  }
  const every = Math.ceil(bins.length / Math.max(1, Math.floor((W - pad.l - pad.r) / 44)));
  bins.forEach((b, i) => {
    const x = pad.l + i * bw;
    const r = mk('rect', { x: x + 1, y: Y(b.n), width: Math.max(1, bw - 2), height: Y(0) - Y(b.n), rx: 2, class: `h-bar${i === selected ? ' sel' : ''}` }, s);
    const tip = `${b.label}: ${b.n} ${b.n === 1 ? unit.replace(/s$/, '') : unit}${onClick && b.n ? ' — click to list them' : ''}`;
    mk('title', {}, r).textContent = tip;
    if (onClick && b.n) {
      // the whole column is clickable, so short bars are easy to hit
      const hit = mk('rect', { x, y: pad.t, width: bw, height: Y(0) - pad.t, class: 'h-hit' }, s);
      mk('title', {}, hit).textContent = tip;
      hit.addEventListener('click', () => onClick(b, i));
      hit.addEventListener('mouseenter', () => r.classList.add('hov'));
      hit.addEventListener('mouseleave', () => r.classList.remove('hov'));
    }
    if (i % every === 0) mk('text', { x: x + bw / 2, y: H - 6, 'text-anchor': 'middle', class: 't-axis' }, s).textContent = b.label;
  });
  // markers: map a value onto the continuous bin axis (offset .5 centres integer values in their bar)
  const lo = bins[0].x0, hi = bins[bins.length - 1].x1;
  const X = (v) => pad.l + ((Math.min(hi, Math.max(lo, v + offset)) - lo) / Math.max(1e-9, hi - lo)) * (W - pad.l - pad.r);
  const marker = (v, cls, label, anchor) => {
    if (v == null || lo == null || hi == null) return;
    mk('line', { x1: X(v), x2: X(v), y1: pad.t - 4, y2: H - pad.b, class: cls }, s);
    mk('text', { x: X(v) + (anchor === 'end' ? -4 : 4), y: pad.t - 6 + 8, 'text-anchor': anchor, class: `t-axis ${cls}-txt` }, s).textContent = `${label} ${fmt(v)}`;
  };
  const meanFirst = mean != null && median != null && mean > median;
  marker(median, 'm-median', 'median', meanFirst ? 'end' : 'start');
  marker(mean, 'm-mean', 'avg', meanFirst ? 'start' : 'end');
}

/** per-game dots over time plus a rolling average (and optionally rolling median) line; points [{x: ms, y, label}] */
export function seriesChart(root, points, { fmt = (v) => v.toFixed(1), median = true, yMin = null, yMax = null, onClick } = {}) {
  root.innerHTML = '';
  root.classList.add('trend');
  if (points.length < 2) { root.innerHTML = '<div class="muted small">Need at least two games to show a trend.</div>'; return; }
  const W = root.clientWidth || 600, H = root.clientHeight || 180, pad = { l: 40, r: 10, t: 22, b: 20 };
  const ys = points.map((p) => p.y);
  let y0 = yMin ?? Math.min(...ys), y1 = yMax ?? Math.max(...ys);
  if (y1 - y0 < 1e-9) { y0 -= 1; y1 += 1; }
  const s = mk('svg', { viewBox: `0 0 ${W} ${H}` }, root);
  const xs = points.map((p) => p.x), x0 = Math.min(...xs), x1 = Math.max(...xs);
  const X = (v) => pad.l + ((v - x0) / Math.max(1, x1 - x0)) * (W - pad.l - pad.r);
  const Y = (v) => pad.t + (1 - (v - y0) / (y1 - y0)) * (H - pad.t - pad.b);
  for (const g of [y0, (y0 + y1) / 2, y1]) {
    mk('line', { x1: pad.l, x2: W - pad.r, y1: Y(g), y2: Y(g), class: 't-grid' }, s);
    mk('text', { x: pad.l - 6, y: Y(g) + 4, 'text-anchor': 'end', class: 't-axis' }, s).textContent = fmt(g);
  }
  const fd = (t) => new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(x1 - x0 > 300 * 86400000 ? { year: '2-digit' } : {}) });
  mk('text', { x: pad.l, y: H - 4, class: 't-axis' }, s).textContent = fd(x0);
  mk('text', { x: W - pad.r, y: H - 4, 'text-anchor': 'end', class: 't-axis' }, s).textContent = fd(x1);
  // trailing window so each point summarises the games up to it
  const k = Math.min(50, Math.max(3, Math.round(points.length / 8)));
  const win = (i) => points.slice(Math.max(0, i - k + 1), i + 1).map((p) => p.y);
  const avgs = points.map((_, i) => { const w = win(i); return w.reduce((a, b) => a + b, 0) / w.length; });
  const meds = median ? points.map((_, i) => medianOf(win(i))) : null;
  const path = (vals) => vals.map((v, i) => `${i ? 'L' : 'M'}${X(points[i].x).toFixed(1)} ${Y(v).toFixed(1)}`).join(' ');
  for (const p of points) mk('circle', { cx: X(p.x), cy: Y(p.y), r: 2.5, class: 't-pt' }, s);
  if (meds) mk('path', { d: path(meds), class: 't-line t-median' }, s);
  mk('path', { d: path(avgs), class: 't-line' }, s);
  // legend
  const lg = mk('g', {}, s);
  mk('line', { x1: pad.l, x2: pad.l + 16, y1: 7, y2: 7, class: 't-line' }, lg);
  mk('text', { x: pad.l + 20, y: 11, class: 't-axis' }, lg).textContent = `avg of last ${k} games`;
  if (meds) {
    mk('line', { x1: pad.l + 150, x2: pad.l + 166, y1: 7, y2: 7, class: 't-line t-median' }, lg);
    mk('text', { x: pad.l + 170, y: 11, class: 't-axis' }, lg).textContent = `median of last ${k}`;
  }
  const hover = mk('g', { opacity: 0 }, s);
  const hl = mk('line', { y1: pad.t, y2: H - pad.b, class: 't-hover' }, hover);
  const hc = mk('circle', { r: 4.5, class: 't-hover-pt' }, hover);
  const tip = document.createElement('div');
  tip.className = 'graph-tip hidden';
  root.appendChild(tip);
  const nearest = (e) => {
    const r = s.getBoundingClientRect();
    const mx = ((e.clientX - r.left) / r.width) * W;
    let bi = 0;
    points.forEach((p, i) => { if (Math.abs(X(p.x) - mx) < Math.abs(X(points[bi].x) - mx)) bi = i; });
    return bi;
  };
  s.addEventListener('pointermove', (e) => {
    const i = nearest(e), p = points[i];
    hover.setAttribute('opacity', 1);
    hl.setAttribute('x1', X(p.x)); hl.setAttribute('x2', X(p.x));
    hc.setAttribute('cx', X(p.x)); hc.setAttribute('cy', Y(p.y));
    tip.innerHTML = `${p.label}<br>this game <b>${fmt(p.y)}</b> · avg <b>${fmt(avgs[i])}</b>${meds ? ` · median <b>${fmt(meds[i])}</b>` : ''}`;
    tip.classList.remove('hidden');
    const r = s.getBoundingClientRect();
    tip.style.left = Math.max(0, Math.min(r.width - tip.offsetWidth, (X(p.x) / W) * r.width - tip.offsetWidth / 2)) + 'px';
    tip.style.top = '0px';
  });
  s.addEventListener('pointerleave', () => { hover.setAttribute('opacity', 0); tip.classList.add('hidden'); });
  if (onClick) { s.style.cursor = 'pointer'; s.addEventListener('click', (e) => onClick(points[nearest(e)])); }
}

export function medianOf(xs) {
  if (!xs.length) return null;
  const a = [...xs].sort((p, q) => p - q), m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}
