// Lightweight board geometry + tactical detection (attacks, pins, hanging pieces, SEE, motifs).
// Squares are 0..63 with a1 = 0, h1 = 7, a8 = 56. Pieces are { t: 'pnbrqk', c: 'w'|'b' }.

export const VAL = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 100 };
export const NAME = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };
export const COLOR_NAME = { w: 'White', b: 'Black' };

const FILES = 'abcdefgh';
const KNIGHT = [[1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1]];
const KING = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
const ORTH = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const DIAG = [[1, 1], [1, -1], [-1, 1], [-1, -1]];

export const opp = (c) => (c === 'w' ? 'b' : 'w');
export const sqName = (i) => FILES[i & 7] + ((i >> 3) + 1);
export const sqIdx = (n) => FILES.indexOf(n[0]) + (parseInt(n[1], 10) - 1) * 8;
const at = (f, r) => (f < 0 || f > 7 || r < 0 || r > 7 ? -1 : r * 8 + f);

export function parseFen(fen) {
  const [placement, turn, castling, ep] = fen.split(' ');
  const sq = new Array(64).fill(null);
  const rows = placement.split('/');
  for (let r = 0; r < 8; r++) {
    let f = 0;
    for (const ch of rows[7 - r]) {
      if (/\d/.test(ch)) f += +ch;
      else { sq[r * 8 + f] = { t: ch.toLowerCase(), c: ch === ch.toUpperCase() ? 'w' : 'b' }; f++; }
    }
  }
  return { sq, turn, castling, ep };
}

/** squares attacked by the piece standing on s */
export function attacksFrom(b, s) {
  const p = b[s];
  if (!p) return [];
  const f = s & 7, r = s >> 3, out = [];
  const jump = (offs) => { for (const [df, dr] of offs) { const t = at(f + df, r + dr); if (t >= 0) out.push(t); } };
  const slide = (dirs) => {
    for (const [df, dr] of dirs) {
      for (let k = 1; k < 8; k++) {
        const t = at(f + df * k, r + dr * k);
        if (t < 0) break;
        out.push(t);
        if (b[t]) break;
      }
    }
  };
  switch (p.t) {
    case 'p': { const d = p.c === 'w' ? 1 : -1; jump([[-1, d], [1, d]]); break; }
    case 'n': jump(KNIGHT); break;
    case 'k': jump(KING); break;
    case 'b': slide(DIAG); break;
    case 'r': slide(ORTH); break;
    case 'q': slide(ORTH); slide(DIAG); break;
  }
  return out;
}

/** squares holding pieces of `color` that attack square s */
export function attackers(b, s, color) {
  const f = s & 7, r = s >> 3, out = [];
  const is = (t, types) => t >= 0 && b[t] && b[t].c === color && types.includes(b[t].t);
  const pd = color === 'w' ? -1 : 1; // a white pawn attacks upward, so it sits one rank below
  for (const df of [-1, 1]) { const t = at(f + df, r + pd); if (is(t, 'p')) out.push(t); }
  for (const [df, dr] of KNIGHT) { const t = at(f + df, r + dr); if (is(t, 'n')) out.push(t); }
  for (const [df, dr] of KING) { const t = at(f + df, r + dr); if (is(t, 'k')) out.push(t); }
  const ray = (dirs, types) => {
    for (const [df, dr] of dirs) {
      for (let k = 1; k < 8; k++) {
        const t = at(f + df * k, r + dr * k);
        if (t < 0) break;
        if (b[t]) { if (b[t].c === color && types.includes(b[t].t)) out.push(t); break; }
      }
    }
  };
  ray(ORTH, 'rq');
  ray(DIAG, 'bq');
  return out;
}

export function kingSq(b, color) {
  for (let i = 0; i < 64; i++) if (b[i] && b[i].t === 'k' && b[i].c === color) return i;
  return -1;
}

export function inCheck(b, color) {
  const k = kingSq(b, color);
  return k >= 0 && attackers(b, k, opp(color)).length > 0;
}

/** would moving from->to leave `color`'s own king in check? (pins, king captures into defended squares) */
function exposesKing(b, from, to) {
  const color = b[from].c;
  const n = b.slice();
  n[to] = n[from];
  n[from] = null;
  return inCheck(n, color);
}

function leastAttacker(b, s, color) {
  let best = -1, bv = 1e9;
  for (const a of attackers(b, s, color)) {
    const v = VAL[b[a].t];
    if (v < bv && !exposesKing(b, a, s)) { bv = v; best = a; }
  }
  return best;
}

/** Static exchange evaluation: material `by` nets by starting a capture sequence on s (both sides may stop). */
export function see(b0, s, by) {
  if (!b0[s] || b0[s].c === by) return 0;
  const b = b0.slice();
  const gain = [];
  let from = leastAttacker(b, s, by);
  if (from < 0) return 0;
  gain[0] = VAL[b[s].t];
  let onSq = b[from];
  b[s] = onSq; b[from] = null;
  let side = by, d = 0;
  for (;;) {
    side = opp(side);
    from = leastAttacker(b, s, side);
    if (from < 0) break;
    d++;
    gain[d] = VAL[onSq.t] - gain[d - 1];
    onSq = b[from];
    b[s] = onSq; b[from] = null;
  }
  while (d > 0) { gain[d - 1] = -Math.max(-gain[d - 1], gain[d]); d--; }
  return gain[0];
}

/** pieces of `color` the opponent can win material from right now */
export function hangingPieces(b, color) {
  const out = [];
  for (let i = 0; i < 64; i++) {
    const p = b[i];
    if (!p || p.c !== color || p.t === 'k') continue;
    if (!attackers(b, i, opp(color)).length) continue;
    const loss = see(b, i, opp(color));
    if (loss > 0) out.push({ sq: i, piece: p, loss });
  }
  return out.sort((a, c) => c.loss - a.loss);
}

/** non-pawn pieces of `color` that nothing defends */
export function loosePieces(b, color) {
  const out = [];
  for (let i = 0; i < 64; i++) {
    const p = b[i];
    if (!p || p.c !== color || p.t === 'k' || p.t === 'p') continue;
    if (!attackers(b, i, color).length) out.push({ sq: i, piece: p, attacked: attackers(b, i, opp(color)).length > 0 });
  }
  return out;
}

/** pieces of `color` attacked by a cheaper enemy piece (even if defended, they must move) */
export function harassedPieces(b, color) {
  const out = [];
  for (let i = 0; i < 64; i++) {
    const p = b[i];
    if (!p || p.c !== color || p.t === 'k') continue;
    const a = attackers(b, i, opp(color)).filter((s) => VAL[b[s].t] < VAL[p.t]);
    if (a.length) out.push({ sq: i, piece: p, by: a });
  }
  return out;
}

/** pins against `color`: { pinned, pinner, target, absolute } */
export function pins(b, color) {
  const out = [];
  const enemy = opp(color);
  for (let t = 0; t < 64; t++) {
    const T = b[t];
    if (!T || T.c !== color || !'kqr'.includes(T.t)) continue;
    const f = t & 7, r = t >> 3;
    for (const [dirs, types] of [[ORTH, 'rq'], [DIAG, 'bq']]) {
      for (const [df, dr] of dirs) {
        let pinned = -1;
        for (let k = 1; k < 8; k++) {
          const s = at(f + df * k, r + dr * k);
          if (s < 0) break;
          const P = b[s];
          if (!P) continue;
          if (pinned < 0) {
            if (P.c !== color || P.t === 'k') break;
            pinned = s;
          } else {
            if (P.c === enemy && types.includes(P.t)) {
              const absolute = T.t === 'k';
              const pv = VAL[b[pinned].t];
              const relevant = absolute ||
                (b[pinned].t !== 'p' && pv < VAL[T.t] && (VAL[P.t] < VAL[T.t] || !attackers(b, t, color).length));
              if (relevant) out.push({ pinned, pinner: s, target: t, absolute });
            }
            break;
          }
        }
      }
    }
  }
  return out;
}

export function material(b) {
  const m = { w: 0, b: 0 };
  for (const p of b) if (p && p.t !== 'k') m[p.c] += VAL[p.t];
  return m;
}

/** non-pawn material on the board, both sides (start = 62) */
export function pieceMaterial(b) {
  let n = 0;
  for (const p of b) if (p && p.t !== 'k' && p.t !== 'p') n += VAL[p.t];
  return n;
}

/** apply a UCI move to a board array (handles castling, en passant, promotion); returns new array */
export function applyUci(b0, uci) {
  const b = b0.slice();
  const from = sqIdx(uci.slice(0, 2)), to = sqIdx(uci.slice(2, 4));
  const p = b[from];
  if (!p) return b;
  if (p.t === 'p' && (from & 7) !== (to & 7) && !b[to]) b[(from & ~7) | (to & 7)] = null; // en passant
  if (p.t === 'k' && Math.abs((to & 7) - (from & 7)) === 2) {
    const rank = from & ~7;
    if ((to & 7) === 6) { b[rank + 5] = b[rank + 7]; b[rank + 7] = null; }
    else { b[rank + 3] = b[rank]; b[rank] = null; }
  }
  b[to] = uci.length > 4 ? { t: uci[4], c: p.c } : p;
  b[from] = null;
  return b;
}

/** is the (non-pawn) piece on s en prise with nowhere safe to go? (every move loses material by SEE) */
export function trapped(b, s) {
  const p = b[s];
  if (!p || p.t === 'p' || p.t === 'k') return false;
  const e = opp(p.c);
  if (!attackers(b, s, e).length || see(b, s, e) <= 0) return false;
  for (const d of attacksFrom(b, s)) {
    if (b[d] && b[d].c === p.c) continue;
    const n = b.slice();
    const gain = n[d] ? VAL[n[d].t] : 0;
    n[d] = p; n[s] = null;
    if (inCheck(n, p.c)) continue;
    if (see(n, d, e) <= gain) return false;
  }
  return true;
}

const pieceLabel = (b, s) => `${NAME[b[s].t]} on ${sqName(s)}`;

/**
 * Describe the tactical content of a move. All squares are indices.
 * returns { piece, captured, from, to, check, fork, discovered, pinsCreated, skewer,
 *           hangs, newThreats, defended, ignored, sacrifice, wins }
 */
export function moveMotifs(fen, uci) {
  const { sq: before } = parseFen(fen);
  const from = sqIdx(uci.slice(0, 2)), to = sqIdx(uci.slice(2, 4));
  const mover = before[from];
  if (!mover) return null;
  const c = mover.c, e = opp(c);
  const after = applyUci(before, uci);
  let captured = before[to];
  if (!captured && mover.t === 'p' && (from & 7) !== (to & 7)) captured = { t: 'p', c: e };
  const moved = after[to];
  const res = { piece: moved, mover, captured, from, to, before, after, color: c };

  res.check = inCheck(after, e);
  res.castle = mover.t === 'k' && Math.abs((to & 7) - (from & 7)) === 2;
  res.promotion = uci.length > 4 ? uci[4] : null;

  // material the capture itself wins (exchange evaluated on the destination square)
  if (captured) {
    const recapture = see(after, to, e);
    res.captureNet = VAL[captured.t] - Math.max(0, recapture);
  }

  // forks: the moved piece attacks two or more targets worth attacking, and is itself safe
  const movedSafe = see(after, to, e) <= 0;
  const targets = attacksFrom(after, to).filter((s) => {
    const p = after[s];
    if (!p || p.c !== e) return false;
    return p.t === 'k' || VAL[p.t] > VAL[moved.t] || see(after, s, c) > 0;
  });
  // "check + attack a pawn" isn't worth calling a fork
  const hasKing = targets.some((s) => after[s].t === 'k');
  const meaningful = !hasKing || targets.some((s) => !'kp'.includes(after[s].t));
  if (targets.length >= 2 && meaningful && movedSafe && moved.t !== 'k') res.fork = targets;

  // discovered attacks: another of our pieces now hits something it didn't before
  const disc = [];
  for (let s = 0; s < 64; s++) {
    const p = after[s];
    if (!p || p.c !== c || s === to || !'bqr'.includes(p.t)) continue;
    const was = new Set(attacksFrom(before, s));
    for (const t of attacksFrom(after, s)) {
      const q = after[t];
      if (was.has(t) || !q || q.c !== e) continue;
      if (q.t === 'k' || VAL[q.t] > VAL[p.t] || see(after, t, c) > 0) disc.push({ by: s, target: t });
    }
  }
  if (disc.length) res.discovered = disc;
  res.doubleCheck = res.check && attackers(after, kingSq(after, e), c).length >= 2;

  // pins created by the moved piece
  const pc = pins(after, e).filter((p) => p.pinner === to);
  if (pc.length) res.pinsCreated = pc;

  // skewer: moved slider attacks a valuable piece with a lesser enemy piece directly behind it
  if ('bqr'.includes(moved.t)) {
    const f = to & 7, r = to >> 3;
    const dirs = moved.t === 'b' ? DIAG : moved.t === 'r' ? ORTH : ORTH.concat(DIAG);
    for (const [df, dr] of dirs) {
      let first = -1;
      for (let k = 1; k < 8; k++) {
        const s = at(f + df * k, r + dr * k);
        if (s < 0) break;
        if (!after[s]) continue;
        if (first < 0) { if (after[s].c !== e || !'kqr'.includes(after[s].t)) break; first = s; continue; }
        const B = after[s], A = after[first];
        if (B.c === e && B.t !== 'p' && VAL[B.t] < VAL[A.t] && (VAL[B.t] >= VAL[moved.t] || !attackers(after, s, e).length) && movedSafe)
          res.skewer = { front: first, back: s };
        break;
      }
    }
  }

  // our pieces: what hung, what we defended, what we ignored
  const hb = hangingPieces(before, c), ha = hangingPieces(after, c);
  const hbSet = new Set(hb.map((h) => h.sq));
  const capValue = captured ? VAL[captured.t] : 0;
  res.hangs = ha
    .map((h) => (h.sq === to ? { ...h, loss: h.loss - capValue } : h)) // a capturing piece already got paid
    .filter((h) => h.loss > 0 && (h.sq === to || !hbSet.has(h.sq) || h.loss > (hb.find((x) => x.sq === h.sq) || {}).loss));
  // a piece that was hanging and moved away (from-square) counts as handled
  res.defended = hb.filter((h) => h.sq !== from && !ha.some((x) => x.sq === h.sq)).concat(hb.filter((h) => h.sq === from && see(after, to, e) <= 0));
  res.ignored = ha.filter((h) => hbSet.has(h.sq) && h.sq !== to);

  // enemy pieces newly en prise to us (threats we create)
  const eb = new Set(hangingPieces(before, e).map((h) => h.sq));
  res.newThreats = hangingPieces(after, e).filter((h) => !eb.has(h.sq));

  // sacrifice: material we leave en prise beyond what the move itself captured
  // (either freshly hung, or a big threat deliberately ignored without making an equal counter-threat)
  const capVal = captured ? VAL[captured.t] : 0;
  const counter = Math.max(0, ...res.newThreats.map((h) => h.loss), res.check ? 100 : 0);
  // a capture by a trapped piece that was lost anyway where it stood (desperado) gives nothing up
  const lostAnyway = captured && trapped(before, from) ? (hb.find((x) => x.sq === from) || {}).loss || 0 : 0;
  if (!res.promotion) {
    for (const h of ha) {
      const net = h.loss - capVal;
      if (h.sq === to && lostAnyway >= net) continue;
      const freshlyHung = h.sq === to || !hbSet.has(h.sq);
      const ignoredBig = !freshlyHung && h.loss >= 5 && !captured && counter < h.loss && !inCheck(before, c);
      if ((freshlyHung || ignoredBig) && net >= 2) { res.sacrifice = { sq: h.sq, piece: after[h.sq], value: h.loss, net }; break; }
    }
  }
  return res;
}

export function describeSquare(b, s) { return pieceLabel(b, s); }

/** position-level overlays for the board: pins, hanging, loose, harassed, checks */
export function positionOverlays(fen) {
  const { sq: b } = parseFen(fen);
  const out = { pins: [], hanging: [], loose: [], harassed: [], check: [] };
  for (const c of ['w', 'b']) {
    out.pins.push(...pins(b, c).map((p) => ({ ...p, color: c })));
    out.hanging.push(...hangingPieces(b, c).map((h) => ({ ...h, color: c })));
    out.loose.push(...loosePieces(b, c).map((h) => ({ ...h, color: c })));
    out.harassed.push(...harassedPieces(b, c).map((h) => ({ ...h, color: c })));
    if (inCheck(b, c)) out.check.push(kingSq(b, c));
  }
  // cheapest attacker of each hanging piece (for threat arrows)
  out.hanging.forEach((h) => {
    const a = attackers(b, h.sq, opp(h.color)).sort((x, y) => VAL[b[x].t] - VAL[b[y].t]);
    h.by = a[0];
  });
  return out;
}
