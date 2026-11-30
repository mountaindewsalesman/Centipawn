// Reads a chess position from a screenshot: finds the board, classifies each square with a tiny CNN, guesses the
// orientation. Pure functions with no DOM, so it runs in a worker (screenshot-worker.js) and in Node tests.
// The model is trained by tools/train-board-reader/ (see its README); its weights are assets/board-reader.bin.

export const CLASSES = ['.', 'P', 'N', 'B', 'R', 'Q', 'K', 'p', 'n', 'b', 'r', 'q', 'k'];
const CROP = 32;

// ---------------------------------------------------------------- image helpers

/** RGBA bytes -> Float32 grayscale (same weights as the training script) */
export function toGray({ width, height, data }) {
  const g = new Float32Array(width * height);
  for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = data[j] * 0.299 + data[j + 1] * 0.587 + data[j + 2] * 0.114;
  return g;
}

function integral(g, W, H) {
  const ii = new Float64Array((W + 1) * (H + 1));
  for (let y = 0; y < H; y++) {
    let row = 0;
    const o = (y + 1) * (W + 1), p = y * (W + 1);
    for (let x = 0; x < W; x++) { row += g[y * W + x]; ii[o + x + 1] = ii[p + x + 1] + row; }
  }
  return ii;
}

/** mean of g over [x0,x1)×[y0,y1) (integer, clamped) */
function boxMean(ii, W, H, x0, y0, x1, y1) {
  x0 = Math.max(0, Math.min(W - 1, x0)); y0 = Math.max(0, Math.min(H - 1, y0));
  x1 = Math.max(x0 + 1, Math.min(W, x1)); y1 = Math.max(y0 + 1, Math.min(H, y1));
  const s = ii[y1 * (W + 1) + x1] - ii[y0 * (W + 1) + x1] - ii[y1 * (W + 1) + x0] + ii[y0 * (W + 1) + x0];
  return s / ((x1 - x0) * (y1 - y0));
}

/**
 * The 64 squares of the board at box {x, y, w, h}, each area-averaged down to 32×32 (row-major from the top-left
 * square). Mirrors crop_squares() in tools/train-board-reader/synth.py exactly.
 */
export function cropSquares(g, W, H, box, ii = integral(g, W, H)) {
  const out = new Float32Array(64 * CROP * CROP);
  const sw = box.w / 8, sh = box.h / 8;
  const xs0 = new Int32Array(CROP), xs1 = new Int32Array(CROP), ys0 = new Int32Array(CROP), ys1 = new Int32Array(CROP);
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const x0 = box.x + c * sw, y0 = box.y + r * sh;
      for (let i = 0; i < CROP; i++) {
        xs0[i] = Math.min(W - 1, Math.max(0, Math.floor(x0 + (i * sw) / CROP)));
        xs1[i] = Math.max(xs0[i] + 1, Math.min(W, Math.max(0, Math.floor(x0 + ((i + 1) * sw) / CROP))));
        ys0[i] = Math.min(H - 1, Math.max(0, Math.floor(y0 + (i * sh) / CROP)));
        ys1[i] = Math.max(ys0[i] + 1, Math.min(H, Math.max(0, Math.floor(y0 + ((i + 1) * sh) / CROP))));
      }
      const base = (r * 8 + c) * CROP * CROP;
      for (let yi = 0; yi < CROP; yi++) {
        const a = ys0[yi] * (W + 1), b = ys1[yi] * (W + 1), hh = ys1[yi] - ys0[yi];
        for (let xi = 0; xi < CROP; xi++) {
          const s = ii[b + xs1[xi]] - ii[a + xs1[xi]] - ii[b + xs0[xi]] + ii[a + xs0[xi]];
          out[base + yi * CROP + xi] = s / (hh * (xs1[xi] - xs0[xi]));
        }
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- board detection

/**
 * Edge profile along one axis over a window: for every column (axis 'x') the sums of the rising and the falling
 * brightness steps, combined as sqrt(rise·fall). The lines between board squares alternate light→dark and dark→light
 * along their length, so they score high in both; most UI edges (panel borders, text baselines) don't.
 * Index i is the boundary between pixel i-1 and pixel i.
 */
function profile(g, W, H, axis, x0, y0, x1, y1) {
  const n = axis === 'x' ? W : H;
  const pos = new Float64Array(n + 1), neg = new Float64Array(n + 1);
  const T = 6; // ignore JPEG noise and gentle gradients
  if (axis === 'x') {
    for (let y = y0; y < y1; y++) {
      const o = y * W;
      for (let x = Math.max(0, x0); x < Math.min(W - 1, x1); x++) {
        const d = g[o + x + 1] - g[o + x];
        if (d > T) pos[x + 1] += d; else if (d < -T) neg[x + 1] -= d;
      }
    }
  } else {
    for (let y = Math.max(0, y0); y < Math.min(H - 1, y1); y++) {
      const o = y * W;
      let p = 0, q = 0;
      for (let x = x0; x < x1; x++) {
        const d = g[o + W + x] - g[o + x];
        if (d > T) p += d; else if (d < -T) q -= d;
      }
      pos[y + 1] = p; neg[y + 1] = q;
    }
  }
  const P = new Float64Array(n + 1);
  for (let i = 0; i <= n; i++) P[i] = Math.sqrt(pos[i] * neg[i]);
  return P;
}

/**
 * Candidate (offset, spacing) pairs: 7 evenly spaced strong lines (the inner board lines), weak in between.
 * Returns up to `keep` candidates, best first: { o (position of the board's first edge), s, score }.
 */
function lineCandidates(P, { sMin, sMax, oMin = 0, oMax = P.length - 1, keep = 6, fine = false }) {
  const n = P.length;
  // tolerate ±1 px (rounding of non-integer square sizes, anti-aliasing)
  // (the fine pass instead reads a lightly smoothed profile at sub-pixel positions, which pins the lines down)
  const M = new Float64Array(n);
  if (fine) for (let i = 0; i < n; i++) M[i] = P[i] + 0.5 * ((i > 0 ? P[i - 1] : 0) + (i < n - 1 ? P[i + 1] : 0));
  else for (let i = 0; i < n; i++) M[i] = Math.max(P[i], i > 0 ? P[i - 1] : 0, i < n - 1 ? P[i + 1] : 0);
  const at = fine ? (A, x) => { const i = Math.floor(x), f = x - i; return (A[i] || 0) * (1 - f) + (A[i + 1] || 0) * f; } : (A, x) => A[Math.round(x)];
  const all = [];
  for (let s = sMin; s <= sMax; s += fine ? 0.05 : Math.max(0.2, s * 0.004)) {
    const lo = Math.max(Math.ceil(oMin), Math.ceil(-s + 1)), hi = Math.min(Math.floor(oMax), Math.floor(n - 1 - 7 * s));
    let best = -Infinity, bestO = 0;
    const step = fine ? 0.1 : 1;
    for (let o = lo; o <= hi; o += step) {
      let on = 0, min = Infinity;
      for (let k = 1; k <= 7; k++) { const v = at(M, o + k * s); on += v; if (v < min) min = v; }
      let off = 0;
      for (let k = 1; k <= 6; k++) off += at(P, o + (k + 0.5) * s);
      // every inner line has to be there (min), not just a few very strong ones
      const sc = on / 7 + 2 * min - (off / 6) * 1.5;
      if (sc > best) { best = sc; bestO = o; }
    }
    if (best > 0) all.push({ o: bestO, s, score: best });
  }
  all.sort((a, b) => b.score - a.score);
  const out = [];
  for (const c of all) {
    // a board's half or double spacing also lines up with some lines; keep distinct candidates only
    if (out.some((d) => Math.abs(d.s - c.s) < 0.03 * c.s && Math.abs(d.o - c.o) < 0.3 * c.s)) continue;
    out.push(c);
    if (out.length >= keep) break;
  }
  return out;
}

/** how much the board at box looks like a checkerboard: square backgrounds (sampled near the corners, where pieces
 * rarely reach) alternate between two consistent colours. ~0 for random UI, large for a board. */
function checkerScore(ii, W, H, box) {
  const sw = box.w / 8, sh = box.h / 8;
  const vals = [[], []];
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const x = box.x + c * sw, y = box.y + r * sh;
      const pw = Math.max(1, sw * 0.12), ph = Math.max(1, sh * 0.12);
      const pts = [[0.1, 0.1], [0.78, 0.1], [0.1, 0.78], [0.78, 0.78]].map(([fx, fy]) =>
        boxMean(ii, W, H, Math.round(x + fx * sw), Math.round(y + fy * sh), Math.round(x + fx * sw + pw), Math.round(y + fy * sh + ph)));
      pts.sort((a, b) => a - b);
      vals[(r + c) % 2].push((pts[1] + pts[2]) / 2);
    }
  }
  const med = (a) => { const b = [...a].sort((p, q) => p - q); return (b[15] + b[16]) / 2; };
  const mA = med(vals[0]), mB = med(vals[1]);
  const mad = (a, m) => { const d = a.map((v) => Math.abs(v - m)).sort((p, q) => p - q); return (d[15] + d[16]) / 2; };
  // squares that match their colour (highlights and check marks spoil a few)
  const spread = mad(vals[0], mA) + mad(vals[1], mB);
  return { score: Math.abs(mA - mB) / (spread + 4), contrast: Math.abs(mA - mB), lightFirst: mA > mB };
}

/**
 * Finds the axis-aligned board in a grayscale image. Returns { x, y, w, h, score } or null.
 * 1) edge projections over the whole image → candidate spacings/offsets per axis;
 * 2) every x/y pair with (nearly) square cells is checked for the alternating square colours and re-projected inside
 *    its own rows/columns; the best one is refined at sub-pixel steps.
 * 3) fallback: a coarse search for the alternating light/dark pattern alone.
 */
export function findBoard(g, W, H, ii = integral(g, W, H)) {
  const sMin = 10, sMaxX = W / 8, sMaxY = H / 8;
  if (sMaxX < sMin || sMaxY < sMin) return null;
  const Px = profile(g, W, H, 'x', 0, 0, W, H), Py = profile(g, W, H, 'y', 0, 0, W, H);
  const cx = lineCandidates(Px, { sMin, sMax: sMaxX, keep: 8 });
  const cy = lineCandidates(Py, { sMin, sMax: sMaxY, keep: 8 });
  const found = [];
  for (const a of cx) for (const b of cy) {
    if (Math.abs(a.s - b.s) > 0.06 * Math.max(a.s, b.s)) continue;
    const r = refine(g, W, H, ii, { x: a.o, y: b.o, w: 8 * a.s, h: 8 * b.s });
    if (r) found.push(r);
  }
  let best = found.reduce((p, r) => (!p || r.score > p.score ? r : p), null);
  if (!best || best.score < 2) {
    const fb = checkerSearch(g, W, H, ii);
    const r = fb && refine(g, W, H, ii, fb);
    if (r) { found.push(r); if (!best || r.score > best.score) best = r; }
  }
  // a finer grid inside the real board (every half or third of a square) can line up well too: prefer a much
  // larger candidate that contains the best one and is nearly as convincing
  for (let changed = true; changed && best;) {
    changed = false;
    for (const r of found) {
      if (r.w > best.w * 1.5 && r.score > 0.25 * best.score && r.x <= best.x + 2 && r.y <= best.y + 2 &&
        r.x + r.w >= best.x + best.w - 2 && r.y + r.h >= best.y + best.h - 2) { best = r; changed = true; }
    }
  }
  return best && best.score >= 1 ? best : null;
}

/** re-project inside the candidate's own rows/columns and fit the lines again finely; score it */
function refine(g, W, H, ii, box) {
  const s0 = box.w / 8, t0 = box.h / 8;
  const yA = Math.max(0, Math.round(box.y)), yB = Math.min(H, Math.round(box.y + box.h));
  const xA = Math.max(0, Math.round(box.x)), xB = Math.min(W, Math.round(box.x + box.w));
  if (yB - yA < 40 || xB - xA < 40) return null;
  const Px = profile(g, W, H, 'x', 0, yA, W, yB), Py = profile(g, W, H, 'y', xA, 0, xB, H);
  const [a] = lineCandidates(Px, { sMin: s0 * 0.97, sMax: s0 * 1.03, oMin: box.x - s0 * 0.25, oMax: box.x + s0 * 0.25, keep: 1, fine: true });
  const [b] = lineCandidates(Py, { sMin: t0 * 0.97, sMax: t0 * 1.03, oMin: box.y - t0 * 0.25, oMax: box.y + t0 * 0.25, keep: 1, fine: true });
  const fx = a ? fitLines(Px, a.o, a.s) : { o: box.x, s: s0 }, fy = b ? fitLines(Py, b.o, b.s) : { o: box.y, s: t0 };
  const nb = { x: fx.o, y: fy.o, w: 8 * fx.s, h: 8 * fy.s };
  fixShift(ii, W, H, nb);
  // the board has to be (nearly) inside the image; a sliver over the edge is rounding
  if (nb.x < -nb.w * 0.02 || nb.y < -nb.h * 0.02 || nb.x + nb.w > W + nb.w * 0.02 || nb.y + nb.h > H + nb.h * 0.02) return null;
  const ck = checkerScore(ii, W, H, nb);
  if (ck.contrast < 8) return null;
  // line strength of the final grid, inside the box, relative to its rows'/columns' average edge activity
  const lx = gridStrength(g, W, H, 'x', nb), ly = gridStrength(g, W, H, 'y', nb);
  const score = Math.min(ck.score, 12) * Math.sqrt(lx * ly + 0.01) * Math.log(nb.w);
  return { ...nb, score, lightFirst: ck.lightFirst };
}

/** how much the 7 inner lines of box stand out along one axis: mean line response / mean response in the box */
function gridStrength(g, W, H, axis, box) {
  const yA = Math.max(0, Math.round(box.y)), yB = Math.min(H, Math.round(box.y + box.h));
  const xA = Math.max(0, Math.round(box.x)), xB = Math.min(W, Math.round(box.x + box.w));
  const P = axis === 'x' ? profile(g, W, H, 'x', xA - 2, yA, xB + 2, yB) : profile(g, W, H, 'y', xA, yA - 2, xB, yB + 2);
  const [o, s, a, b] = axis === 'x' ? [box.x, box.w / 8, xA, xB] : [box.y, box.h / 8, yA, yB];
  let on = 0;
  for (let k = 1; k <= 7; k++) { const c = Math.round(o + k * s); on += Math.max(P[c - 1] || 0, P[c] || 0, P[c + 1] || 0); }
  return (on / 7) / (avg(P, a, b) + 1);
}

/** least-squares fit of the 7 inner lines: each line's peak (sub-pixel) near where the grid puts it, weighted by strength */
function fitLines(P, o, s) {
  const r = Math.max(2, Math.round(s * 0.1));
  let sw = 0, sk = 0, sx = 0, skk = 0, skx = 0;
  for (let k = 1; k <= 7; k++) {
    const c = Math.round(o + k * s);
    let j = -1;
    for (let i = Math.max(1, c - r); i <= Math.min(P.length - 2, c + r); i++) if (j < 0 || P[i] > P[j]) j = i;
    if (j < 0 || P[j] <= 0) continue;
    const l = P[j - 1], m = P[j], rr = P[j + 1];
    const den = l - 2 * m + rr;
    const x = j + (den < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (l - rr)) / den)) : 0);
    const w = m;
    sw += w; sk += w * k; sx += w * x; skk += w * k * k; skx += w * k * x;
  }
  const det = sw * skk - sk * sk;
  if (sw <= 0 || Math.abs(det) < 1e-9) return { o, s };
  const ns = (sw * skx - sk * sx) / det, no = (sx - ns * sk) / sw;
  return Math.abs(ns - s) < 0.05 * s && Math.abs(no - o) < 0.3 * s ? { o: no, s: ns } : { o, s };
}

/**
 * Seven evenly spaced lines can also be lines 2–8 (or 0–6) of the board when its outer border is a strong edge too.
 * Compare the alternation of the rows/columns just outside the box with the opposite edge rows/columns and shift
 * the box by one square while the outside looks more like the board.
 */
function fixShift(ii, W, H, box) {
  const sw = box.w / 8, sh = box.h / 8;
  const bg = (r, c) => {
    const x = box.x + c * sw, y = box.y + r * sh;
    const pw = Math.max(1, sw * 0.12), ph = Math.max(1, sh * 0.12);
    const pts = [[0.1, 0.1], [0.78, 0.1], [0.1, 0.78], [0.78, 0.78]].map(([fx, fy]) =>
      boxMean(ii, W, H, Math.round(x + fx * sw), Math.round(y + fy * sh), Math.round(x + fx * sw + pw), Math.round(y + fy * sh + ph)));
    pts.sort((p, q) => p - q);
    return (pts[1] + pts[2]) / 2;
  };
  const inside = (r, c) => box.x + c * sw >= -1 && box.y + r * sh >= -1 && box.x + (c + 1) * sw <= W + 1 && box.y + (r + 1) * sh <= H + 1;
  // signed alternation along a row (or column): board rows give |sum| ≈ 7·contrast, flat UI ≈ 0
  const alt = (axis, i) => {
    let s = 0;
    for (let k = 0; k < 7; k++) {
      const [r0, c0, r1, c1] = axis === 'row' ? [i, k, i, k + 1] : [k, i, k + 1, i];
      if (!inside(r0, c0) || !inside(r1, c1)) return 0;
      s += (bg(r0, c0) - bg(r1, c1)) * (k % 2 ? -1 : 1);
    }
    return Math.abs(s) / 7;
  };
  for (let it = 0; it < 8; it++) {
    let moved = false;
    if (alt('row', -1) > 1.15 * alt('row', 7) && alt('row', -1) > 8) { box.y -= sh; moved = true; }
    else if (alt('row', 8) > 1.15 * alt('row', 0) && alt('row', 8) > 8) { box.y += sh; moved = true; }
    if (alt('col', -1) > 1.15 * alt('col', 7) && alt('col', -1) > 8) { box.x -= sw; moved = true; }
    else if (alt('col', 8) > 1.15 * alt('col', 0) && alt('col', 8) > 8) { box.x += sw; moved = true; }
    if (!moved) break;
  }
}

const avg = (P, a, b) => { let s = 0; for (let i = a; i < b; i++) s += P[i]; return s / Math.max(1, b - a); };

/** brute-force fallback: the box whose 64 square means alternate most clearly (on a downscaled image) */
function checkerSearch(g, W, H, ii) {
  const f = Math.max(1, Math.max(W, H) / 320);
  const w = Math.floor(W / f), h = Math.floor(H / f);
  const small = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) small[y * w + x] = boxMean(ii, W, H, Math.floor(x * f), Math.floor(y * f), Math.floor((x + 1) * f), Math.floor((y + 1) * f));
  const si = integral(small, w, h);
  let best = null;
  for (let size = Math.min(w, h); size >= 64; size = Math.floor(size * 0.97)) {
    const q = size / 8;
    const step = Math.max(1, Math.floor(q / 6));
    for (let y = 0; y + size <= h; y += step) {
      for (let x = 0; x + size <= w; x += step) {
        // square means, inset to ignore borders
        let a = 0, b = 0, a2 = 0, b2 = 0;
        for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
          const m = boxMean(si, w, h, Math.round(x + c * q + q * 0.15), Math.round(y + r * q + q * 0.15), Math.round(x + (c + 1) * q - q * 0.15), Math.round(y + (r + 1) * q - q * 0.15));
          if ((r + c) % 2) { b += m; b2 += m * m; } else { a += m; a2 += m * m; }
        }
        a /= 32; b /= 32;
        const va = a2 / 32 - a * a, vb = b2 / 32 - b * b;
        const sc = Math.abs(a - b) / (Math.sqrt(Math.max(0, va)) + Math.sqrt(Math.max(0, vb)) + 4) * Math.log(size);
        if (!best || sc > best.sc) best = { sc, x, y, size };
      }
    }
  }
  return best ? { x: best.x * f, y: best.y * f, w: best.size * f, h: best.size * f } : null;
}

// ---------------------------------------------------------------- the network

/** parses assets/board-reader.bin (see tools/train-board-reader/train.py for the format) */
export function loadModel(buf) {
  const shapes = [[16, 1, 3, 3], [32, 16, 3, 3], [64, 32, 3, 3], [96, 1024], [13, 96]];
  const dv = new DataView(buf);
  let off = 0;
  const layers = shapes.map((sh) => {
    const out = sh[0], per = sh.slice(1).reduce((a, b) => a * b, 1);
    const scale = new Float32Array(out), bias = new Float32Array(out), w = new Float32Array(out * per);
    for (let i = 0; i < out; i++) scale[i] = dv.getFloat32(off + i * 4, true);
    off += out * 4;
    for (let i = 0; i < out; i++) bias[i] = dv.getFloat32(off + i * 4, true);
    off += out * 4;
    for (let o = 0; o < out; o++) for (let i = 0; i < per; i++) w[o * per + i] = dv.getInt8(off + o * per + i) * scale[o];
    off += out * per;
    off = (off + 3) & ~3;
    return { shape: sh, w, b: bias };
  });
  if (off !== buf.byteLength) throw new Error('Unexpected model file size');
  return layers;
}

/** 3×3 'same' convolution + ReLU + 2×2 max pool. x: [cin][n][n] -> [cout][n/2][n/2] */
function convReluPool(x, cin, n, layer) {
  const cout = layer.shape[0], w = layer.w, b = layer.b;
  const conv = new Float32Array(n * n);
  const m = n / 2;
  const out = new Float32Array(cout * m * m);
  for (let o = 0; o < cout; o++) {
    conv.fill(b[o]);
    for (let i = 0; i < cin; i++) {
      const xi = i * n * n, wo = (o * cin + i) * 9;
      for (let ky = 0; ky < 3; ky++) {
        for (let kx = 0; kx < 3; kx++) {
          const wv = w[wo + ky * 3 + kx];
          if (wv === 0) continue;
          const dy = ky - 1, dx = kx - 1;
          const y0 = Math.max(0, -dy), y1 = Math.min(n, n - dy), x0 = Math.max(0, -dx), x1 = Math.min(n, n - dx);
          for (let y = y0; y < y1; y++) {
            const ro = y * n, so = xi + (y + dy) * n + dx;
            for (let xx = x0; xx < x1; xx++) conv[ro + xx] += wv * x[so + xx];
          }
        }
      }
    }
    const oo = o * m * m;
    for (let y = 0; y < m; y++) {
      for (let xx = 0; xx < m; xx++) {
        const p = 2 * y * n + 2 * xx;
        const v = Math.max(conv[p], conv[p + 1], conv[p + n], conv[p + n + 1]);
        out[oo + y * m + xx] = v > 0 ? v : 0;
      }
    }
  }
  return out;
}

function dense(x, layer, relu) {
  const [out, inn] = layer.shape;
  const y = new Float32Array(out);
  for (let o = 0; o < out; o++) {
    let s = layer.b[o];
    const wo = o * inn;
    for (let i = 0; i < inn; i++) s += layer.w[wo + i] * x[i];
    y[o] = relu && s < 0 ? 0 : s;
  }
  return y;
}

/** class probabilities for each of the 64 crops: Array(64) of Float32Array(13) */
export function classify(model, crops) {
  const res = [];
  const N = CROP * CROP;
  for (let k = 0; k < 64; k++) {
    const x = new Float32Array(N);
    for (let i = 0; i < N; i++) x[i] = (crops[k * N + i] - 128) / 64;
    let h = convReluPool(x, 1, 32, model[0]);
    h = convReluPool(h, 16, 16, model[1]);
    h = convReluPool(h, 32, 8, model[2]);
    h = dense(h, model[3], true);
    const z = dense(h, model[4], false);
    let mx = -Infinity;
    for (const v of z) mx = Math.max(mx, v);
    let sum = 0;
    for (let i = 0; i < 13; i++) { z[i] = Math.exp(z[i] - mx); sum += z[i]; }
    for (let i = 0; i < 13; i++) z[i] /= sum;
    res.push(z);
  }
  return res;
}

// ---------------------------------------------------------------- position

/**
 * Is the board shown from Black's side? (labels: 64 class letters in screen order, top-left first)
 * Kings: the white king usually stays on White's half; pawns: White's pawns sit below Black's.
 */
export function guessFlipped(labels) {
  let score = 0; // > 0: White at the bottom
  const rowOf = (ch) => { const out = []; labels.forEach((l, i) => { if (l === ch) out.push(Math.floor(i / 8)); }); return out; };
  const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
  const K = rowOf('K'), k = rowOf('k'), P = rowOf('P'), p = rowOf('p');
  if (K.length === 1 && k.length === 1 && K[0] !== k[0]) score += (K[0] > k[0] ? 1 : -1) * 1.5;
  if (K.length === 1) score += (K[0] - 3.5) / 3.5;
  if (k.length === 1) score += (3.5 - k[0]) / 3.5;
  if (P.length && p.length) score += (mean(P) - mean(p)) / 1.5;
  // a white pawn can't stand on White's first rank: one on the top row means the board is flipped
  if (P.length) { if (P.includes(0) && !P.includes(7)) score -= 3; if (P.includes(7) && !P.includes(0)) score += 3; }
  if (p.length) { if (p.includes(7) && !p.includes(0)) score -= 3; if (p.includes(0) && !p.includes(7)) score += 3; }
  return score < 0;
}

/** labels in screen order -> FEN placement as seen from White */
export function placementFromLabels(labels, flipped) {
  const rows = [];
  for (let r = 0; r < 8; r++) {
    let row = '', empty = 0;
    for (let c = 0; c < 8; c++) {
      const i = flipped ? (7 - r) * 8 + (7 - c) : r * 8 + c;
      const l = labels[i];
      if (l === '.') empty++;
      else { if (empty) row += empty; empty = 0; row += l; }
    }
    rows.push(row + (empty || ''));
  }
  return rows.join('/');
}

/**
 * Most likely label per square, with what every real position obeys: no pawns on the top or bottom row (in either
 * orientation those are the back ranks), and one king per side (a second "white king" that could be the missing black
 * one becomes black, a missing king goes where the network found one most likely).
 */
export function decodeLabels(probs) {
  const p = probs.map((q, i) => {
    const a = Array.from(q);
    if (i < 8 || i >= 56) { a[1] = 0; a[7] = 0; }
    return a;
  });
  const arg = (a, skip = []) => { let k = -1; for (let i = 0; i < 13; i++) if (!skip.includes(i) && (k < 0 || a[i] > a[k])) k = i; return k; };
  const labels = p.map((a) => arg(a));
  const K = 6, k = 12;
  const where = (c) => labels.map((l, i) => (l === c ? i : -1)).filter((i) => i >= 0);
  for (const [mine, other] of [[K, k], [k, K]]) {
    const ms = where(mine), os = where(other);
    if (ms.length >= 2 && os.length === 0) {
      // the duplicate that looks most like the other king becomes it
      const j = ms.reduce((a, b) => (p[b][other] > p[a][other] ? b : a));
      if (p[j][other] > 0.01) labels[j] = other;
    }
  }
  for (const c of [K, k]) {
    if (where(c).length === 0) {
      let j = -1;
      for (let i = 0; i < 64; i++) if (labels[i] !== K && labels[i] !== k && (j < 0 || p[i][c] > p[j][c])) j = i;
      if (j >= 0 && p[j][c] > 0.05) labels[j] = c;
    }
  }
  return labels.map((l) => CLASSES[l]);
}

/**
 * Full pipeline on an RGBA image. Returns null if no board was found, otherwise
 * { box, labels (screen order), probs (screen order), flipped, placement }.
 */
export function readBoard(img, model) {
  const g = toGray(img);
  const W = img.width, H = img.height;
  const ii = integral(g, W, H);
  const box = findBoard(g, W, H, ii);
  if (!box) return null;
  const crops = cropSquares(g, W, H, box, ii);
  const probs = classify(model, crops);
  const labels = decodeLabels(probs);
  const flipped = guessFlipped(labels);
  return { box: { x: box.x, y: box.y, w: box.w, h: box.h }, labels, probs: probs.map((p) => Array.from(p)), flipped, placement: placementFromLabels(labels, flipped) };
}
