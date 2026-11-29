// Maia-3 human move prediction in plain JavaScript.
//
// Hand-vendored from maia3-ts v0.1.0 (https://github.com/dmallory42/maia3-ts, AGPL-3.0-or-later), a
// TypeScript port of the inference path of Maia-3 by CSSLab, University of Toronto
// (https://github.com/CSSLab/maia3, paper arXiv:2605.19091, AGPL-3.0). Types removed, the four source files
// (index, encode, weights, model) merged into one module, and chess.js taken from this app's vendor folder.
// Weights: maia3-5m.safetensors (UofTCSSLab/Maia3-5M converted to safetensors), SHA-256
// c3f778e606a06d69355885a6bfb3d3dfa5c45a18cb50c3f013fe76afa5445e0a. Licence: see LICENSE-AGPL-3.0.txt.
//
// Inputs: fen; optional history (UCI moves from the standard start position leading to fen — the model reads
// the last 8 positions); eloSelf / eloOppo (side to move / opponent, clamped to [0, 5000], interpolated between
// two learned embeddings).

import { Chess } from '../chess.js';

// ---------------------------------------------------------------- encode

const START_PLACEMENT = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';
const PIECE_CHANNEL = { p: 0, n: 1, b: 2, r: 3, q: 4, k: 5 };

/** a1 = 0 … h8 = 63 */
function squareIndex(name) {
  return (name.charCodeAt(1) - 49) * 8 + (name.charCodeAt(0) - 97);
}

function parsePlacement(placement) {
  const squares = new Array(64).fill('.');
  const ranks = placement.split('/');
  if (ranks.length !== 8) throw new Error(`maia: bad FEN placement "${placement}"`);
  for (let r = 0; r < 8; r++) {
    let file = 0;
    for (const ch of ranks[r]) {
      if (ch >= '1' && ch <= '8') file += Number(ch);
      else squares[(7 - r) * 8 + file++] = ch;
    }
  }
  return squares;
}

function positionFromFen(fen) {
  const [placement, turn] = fen.trim().split(/\s+/);
  return { squares: parsePlacement(placement ?? ''), whiteToMove: turn !== 'b' };
}

/** applies a UCI move without legality checks (castling, en passant and promotion aware) */
function applyUci(pos, uci) {
  const sq = pos.squares.slice();
  const from = squareIndex(uci.slice(0, 2));
  const to = squareIndex(uci.slice(2, 4));
  const piece = sq[from];
  if (piece === '.') throw new Error(`maia: history move ${uci} has no piece on its from square`);
  const lower = piece.toLowerCase();
  const fileDelta = (to & 7) - (from & 7);
  if (lower === 'k' && Math.abs(fileDelta) === 2) {
    const rank = from & 56;
    const [rookFrom, rookTo] = fileDelta > 0 ? [rank + 7, rank + 5] : [rank, rank + 3];
    sq[rookTo] = sq[rookFrom];
    sq[rookFrom] = '.';
  } else if (lower === 'p' && fileDelta !== 0 && sq[to] === '.') {
    sq[(from & 56) + (to & 7)] = '.'; // en passant
  }
  sq[from] = '.';
  sq[to] = uci.length > 4 ? (pos.whiteToMove ? uci[4].toUpperCase() : uci[4].toLowerCase()) : piece;
  return { squares: sq, whiteToMove: !pos.whiteToMove };
}

/** the last `count` positions (oldest first, current last) */
function historyPositions(current, history, count) {
  if (!history) return [current];
  let pos = { squares: parsePlacement(START_PLACEMENT), whiteToMove: true };
  const out = [pos];
  for (const uci of history) {
    pos = applyUci(pos, uci);
    out.push(pos);
    if (out.length > count) out.shift();
  }
  if (pos.whiteToMove !== current.whiteToMove || pos.squares.join('') !== current.squares.join('')) {
    throw new Error('maia: history does not lead to the given FEN');
  }
  return out;
}

/**
 * Active one-hot feature indices per square into `active` (square * history + slot) and counts into `counts`.
 * Feature = historySlot * 12 + channel (0-5 side to move P N B R Q K, 6-11 opponent). Short histories are padded
 * at the front with the earliest position. Each position is seen from its own side to move.
 */
function encodeHistory(positions, historyLen, active, counts) {
  counts.fill(0);
  const pad = historyLen - positions.length;
  for (let slot = 0; slot < historyLen; slot++) {
    const pos = positions[Math.max(0, slot - pad)];
    const flip = !pos.whiteToMove;
    for (let s = 0; s < 64; s++) {
      const piece = pos.squares[s];
      if (piece === '.') continue;
      const isWhite = piece === piece.toUpperCase();
      const own = isWhite !== flip;
      const sq = flip ? s ^ 56 : s;
      active[sq * historyLen + counts[sq]] = slot * 12 + PIECE_CHANNEL[piece.toLowerCase()] + (own ? 0 : 6);
      counts[sq]++;
    }
  }
}

// ---------------------------------------------------------------- weights (safetensors)

function readWeights(buf) {
  const view = new DataView(buf);
  const headerLen = Number(view.getBigUint64(0, true));
  if (headerLen <= 0 || 8 + headerLen > buf.byteLength) throw new Error('maia: not a safetensors file');
  const { __metadata__: meta, ...entries } = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, headerLen)));
  const config = meta && meta.config;
  if (!config) throw new Error('maia: weight file has no Maia-3 config');
  const dataStart = 8 + headerLen;
  const tensors = new Map();
  for (const [name, t] of Object.entries(entries)) {
    const start = dataStart + t.data_offsets[0];
    const end = dataStart + t.data_offsets[1];
    let arr;
    if (t.dtype === 'F32') arr = start % 4 === 0 ? new Float32Array(buf, start, (end - start) / 4) : new Float32Array(buf.slice(start, end));
    else if (t.dtype === 'F16') arr = halfToFloat(new Uint16Array(buf.slice(start, end)));
    else throw new Error(`maia: unsupported dtype ${t.dtype} for ${name}`);
    tensors.set(name, arr);
  }
  return { config: JSON.parse(config), tensors };
}

function halfToFloat(src) {
  const out = new Float32Array(src.length);
  for (let i = 0; i < src.length; i++) {
    const h = src[i];
    const sign = h & 0x8000 ? -1 : 1;
    const exp = (h >> 10) & 0x1f;
    const frac = h & 0x3ff;
    if (exp === 0) out[i] = sign * frac * 2 ** -24;
    else if (exp === 31) out[i] = frac ? NaN : sign * Infinity;
    else out[i] = sign * (1 + frac / 1024) * 2 ** (exp - 15);
  }
  return out;
}

// ---------------------------------------------------------------- model (Chessformer forward pass)
// 64 square tokens, one-hot history planes plus two Elo embeddings projected to dimVit, post-norm encoder blocks
// (RMSNorm, GELU MLP, multi-head attention with a per-position "GAB" bias generated from the mean token), final
// LayerNorm. Policy logits are bilinear from/to square scores plus promotion biases; value reads the mean token.

const RMS_EPS = 1.1920928955078125e-7; // torch RMSNorm default (float32 epsilon)
const LN_EPS = 1e-5;

function buildNet(cfg, t) {
  const get = (name) => {
    const v = t.get(name);
    if (!v) throw new Error(`maia: missing tensor ${name}`);
    return v;
  };
  const d = cfg.dimVit;
  const inputs = 12 * cfg.history + 2 * cfg.dimEmb;
  const tok = get('token_projection.weight');
  const tokT = new Float32Array(inputs * d);
  for (let o = 0; o < d; o++) for (let i = 0; i < inputs; i++) tokT[i * d + o] = tok[o * inputs + i];
  const blocks = [];
  for (let b = 0; b < cfg.numBlocks; b++) {
    const p = `transformer.layers.${b}.`;
    blocks.push({
      gabW2: get(p + 'self_attn.sm2.weight'), gabB2: get(p + 'self_attn.sm2.bias'),
      ln1W: get(p + 'self_attn.ln1.weight'), ln1B: get(p + 'self_attn.ln1.bias'),
      gabW3: get(p + 'self_attn.sm3.weight'), gabB3: get(p + 'self_attn.sm3.bias'),
      ln2W: get(p + 'self_attn.ln2.weight'), ln2B: get(p + 'self_attn.ln2.bias'),
      qkvW: get(p + 'self_attn.mha.in_proj_weight'),
      outW: get(p + 'self_attn.mha.out_proj.weight'),
      norm1: get(p + 'norm1.weight'),
      ffW1: get(p + 'linear1.weight'), ffB1: get(p + 'linear1.bias'),
      ffW2: get(p + 'linear2.weight'), ffB2: get(p + 'linear2.bias'),
      norm2: get(p + 'norm2.weight'),
    });
  }
  const h = cfg.headHidDim;
  return {
    cfg,
    eloLow: get('elo_embedding_low.weight'), eloHigh: get('elo_embedding_high.weight'),
    tokT, tokB: get('token_projection.bias'),
    gabShared: get('gab_shared_weight'),
    blocks,
    normW: get('transformer.norm.weight'), normB: get('transformer.norm.bias'),
    lastLnW: get('last_ln.weight'), lastLnB: get('last_ln.bias'),
    valHidW: get('fc_value_hid.weight'), valHidB: get('fc_value_hid.bias'),
    valW: get('fc_value.weight'), valB: get('fc_value.bias'),
    sqFromW: get('proj_sq_from.weight'), sqToW: get('proj_sq_to.weight'),
    promoW: get('promo_bias_proj.weight'),
    s: {
      x: new Float32Array(64 * d), qkv: new Float32Array(64 * 3 * d), attn: new Float32Array(64 * d),
      tmp: new Float32Array(64 * d), ff: new Float32Array(64 * cfg.mlpDim),
      bias: new Float32Array(cfg.numHeads * 4096), row: new Float64Array(64), mean: new Float64Array(d),
      g1: new Float32Array(cfg.gabIntermediateDim), g2: new Float32Array(cfg.numHeads * cfg.gabGenSize),
      eloVec: new Float32Array(d), sqFrom: new Float32Array(64 * h), sqTo: new Float32Array(64 * h),
      vHid: new Float32Array(h), active: new Int32Array(64 * cfg.history), counts: new Int32Array(64),
    },
  };
}

/** exact GELU, 0.5 x (1 + erf(x / sqrt 2)) */
function gelu(x) { return 0.5 * x * (1 + erf(x * Math.SQRT1_2)); }

// erf via the Numerical Recipes erfc approximation (relative error < 1.2e-7)
function erf(x) {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const r = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 +
    t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 +
    t * (-0.82215223 + t * 0.17087277)))))))));
  return x >= 0 ? 1 - r : r - 1;
}

/** out[r, o] = sum_i x[r, i] * W[o, i] (+ bias[o]); W is [outDim, inDim]. 2 rows × 4 outputs per step. */
function linear(out, x, rows, inDim, w, bias, outDim) {
  for (let r = 0; r < rows; r += 2) {
    const x0 = r * inDim, x1 = x0 + inDim, o0 = r * outDim, o1 = o0 + outDim;
    for (let o = 0; o < outDim; o += 4) {
      const w0 = o * inDim, w1 = w0 + inDim, w2 = w1 + inDim, w3 = w2 + inDim;
      let a00 = 0, a01 = 0, a02 = 0, a03 = 0, a10 = 0, a11 = 0, a12 = 0, a13 = 0;
      for (let i = 0; i < inDim; i++) {
        const u = x[x0 + i], v = x[x1 + i];
        const c0 = w[w0 + i], c1 = w[w1 + i], c2 = w[w2 + i], c3 = w[w3 + i];
        a00 += u * c0; a01 += u * c1; a02 += u * c2; a03 += u * c3;
        a10 += v * c0; a11 += v * c1; a12 += v * c2; a13 += v * c3;
      }
      if (bias) {
        const b0 = bias[o], b1 = bias[o + 1], b2 = bias[o + 2], b3 = bias[o + 3];
        a00 += b0; a01 += b1; a02 += b2; a03 += b3; a10 += b0; a11 += b1; a12 += b2; a13 += b3;
      }
      out[o0 + o] = a00; out[o0 + o + 1] = a01; out[o0 + o + 2] = a02; out[o0 + o + 3] = a03;
      out[o1 + o] = a10; out[o1 + o + 1] = a11; out[o1 + o + 2] = a12; out[o1 + o + 3] = a13;
    }
  }
}

function matvec(out, x, inDim, w, bias, outDim) {
  for (let o = 0; o < outDim; o++) {
    let acc = bias ? bias[o] : 0;
    const wo = o * inDim;
    for (let i = 0; i < inDim; i++) acc += x[i] * w[wo + i];
    out[o] = acc;
  }
}

function layerNormVec(v, off, n, w, b) {
  let mean = 0;
  for (let i = 0; i < n; i++) mean += v[off + i];
  mean /= n;
  let varSum = 0;
  for (let i = 0; i < n; i++) { const c = v[off + i] - mean; varSum += c * c; }
  const inv = 1 / Math.sqrt(varSum / n + LN_EPS);
  for (let i = 0; i < n; i++) v[off + i] = (v[off + i] - mean) * inv * w[i] + b[i];
}

/** x = RMSNorm(x + add) per row, in place */
function addRmsNorm(x, add, d, w) {
  for (let r = 0; r < 64; r++) {
    const off = r * d;
    let ss = 0;
    for (let i = 0; i < d; i++) { const v = x[off + i] + add[off + i]; x[off + i] = v; ss += v * v; }
    const inv = 1 / Math.sqrt(ss / d + RMS_EPS);
    for (let i = 0; i < d; i++) x[off + i] = x[off + i] * inv * w[i];
  }
}

function meanTokens(out, x, d) {
  out.fill(0);
  for (let r = 0; r < 64; r++) for (let i = 0; i < d; i++) out[i] += x[r * d + i];
  for (let i = 0; i < d; i++) out[i] /= 64;
}

/** per-head 64×64 attention bias generated from the mean token, into s.bias */
function gabBias(net, blk) {
  const { cfg, s } = net;
  const d = cfg.dimVit, inter = cfg.gabIntermediateDim, gen = cfg.gabGenSize, heads = cfg.numHeads;
  meanTokens(s.mean, s.x, d);
  matvec(s.g1, s.mean, d, blk.gabW2, blk.gabB2, inter);
  for (let i = 0; i < inter; i++) s.g1[i] = gelu(s.g1[i]);
  layerNormVec(s.g1, 0, inter, blk.ln1W, blk.ln1B);
  matvec(s.g2, s.g1, inter, blk.gabW3, blk.gabB3, heads * gen);
  for (let i = 0; i < heads * gen; i++) s.g2[i] = gelu(s.g2[i]);
  layerNormVec(s.g2, 0, heads * gen, blk.ln2W, blk.ln2B);
  const g = net.gabShared, bias = s.bias, y = s.g2;
  for (let o = 0; o < 4096; o++) {
    const go = o * gen;
    for (let h = 0; h < heads; h++) {
      const yh = h * gen;
      let acc = 0;
      for (let i = 0; i < gen; i++) acc += y[yh + i] * g[go + i];
      bias[h * 4096 + o] = acc;
    }
  }
}

/** multi-head self-attention with additive bias; result (before out_proj) in s.attn */
function attention(net) {
  const { cfg, s } = net;
  const d = cfg.dimVit, heads = cfg.numHeads, hd = d / heads, stride = 3 * d;
  const scale = 1 / Math.sqrt(hd);
  const qkv = s.qkv, bias = s.bias, row = s.row, out = s.attn;
  for (let h = 0; h < heads; h++) {
    const qOff = h * hd, kOff = d + h * hd, vOff = 2 * d + h * hd, bOff = h * 4096;
    for (let i = 0; i < 64; i++) {
      const qi = i * stride + qOff;
      let max = -Infinity;
      for (let j = 0; j < 64; j++) {
        const kj = j * stride + kOff;
        let dot = 0;
        for (let c = 0; c < hd; c++) dot += qkv[qi + c] * qkv[kj + c];
        const v = dot * scale + bias[bOff + i * 64 + j];
        row[j] = v;
        if (v > max) max = v;
      }
      let sum = 0;
      for (let j = 0; j < 64; j++) { const e = Math.exp(row[j] - max); row[j] = e; sum += e; }
      const inv = 1 / sum;
      const oi = i * d + h * hd;
      for (let c = 0; c < hd; c++) out[oi + c] = 0;
      for (let j = 0; j < 64; j++) {
        const p = row[j] * inv;
        const vj = j * stride + vOff;
        for (let c = 0; c < hd; c++) out[oi + c] += p * qkv[vj + c];
      }
    }
  }
}

/** interpolated Elo embedding: clamp to [0, eloUpper], mix the two learned endpoints */
function eloEmbedding(net, elo, out, off) {
  const wLow = Math.min(Math.max(elo, 0), net.cfg.eloUpper) / net.cfg.eloUpper;
  for (let i = 0; i < net.cfg.dimEmb; i++) out[off + i] = wLow * net.eloLow[i] + (1 - wLow) * net.eloHigh[i];
}

/** runs the network; net.s.active / counts must hold the encoded history */
function forward(net, eloSelf, eloOppo) {
  const { cfg, s } = net;
  const d = cfg.dimVit, hist = cfg.history, histFeatures = 12 * hist, emb = cfg.dimEmb;
  // token projection: the Elo part is shared by all squares, the board part is one-hot
  const elo = new Float32Array(2 * emb);
  eloEmbedding(net, eloSelf, elo, 0);
  eloEmbedding(net, eloOppo, elo, emb);
  const base = s.eloVec, tokT = net.tokT;
  for (let o = 0; o < d; o++) base[o] = net.tokB[o];
  for (let i = 0; i < 2 * emb; i++) {
    const e = elo[i], row = (histFeatures + i) * d;
    for (let o = 0; o < d; o++) base[o] += e * tokT[row + o];
  }
  const x = s.x;
  for (let sq = 0; sq < 64; sq++) {
    const off = sq * d;
    for (let o = 0; o < d; o++) x[off + o] = base[o];
    const n = s.counts[sq];
    for (let k = 0; k < n; k++) {
      const row = s.active[sq * hist + k] * d;
      for (let o = 0; o < d; o++) x[off + o] += tokT[row + o];
    }
  }
  for (const blk of net.blocks) {
    gabBias(net, blk);
    linear(s.qkv, x, 64, d, blk.qkvW, null, 3 * d);
    attention(net);
    linear(s.tmp, s.attn, 64, d, blk.outW, null, d);
    addRmsNorm(x, s.tmp, d, blk.norm1);
    linear(s.ff, x, 64, d, blk.ffW1, blk.ffB1, cfg.mlpDim);
    for (let i = 0; i < s.ff.length; i++) s.ff[i] = gelu(s.ff[i]);
    linear(s.tmp, s.ff, 64, cfg.mlpDim, blk.ffW2, blk.ffB2, d);
    addRmsNorm(x, s.tmp, d, blk.norm2);
  }
  for (let r = 0; r < 64; r++) layerNormVec(x, r * d, d, net.normW, net.normB);

  // policy features
  const hid = cfg.headHidDim;
  linear(s.sqFrom, x, 64, d, net.sqFromW, null, hid);
  linear(s.sqTo, x, 64, d, net.sqToW, null, hid);
  const promoBias = new Float64Array(32);
  const promoScale = Math.sqrt(hid);
  for (let f = 0; f < 8; f++) {
    const to = (56 + f) * hid;
    for (let p = 0; p < 4; p++) {
      let acc = 0;
      for (let i = 0; i < hid; i++) acc += s.sqTo[to + i] * net.promoW[p * hid + i];
      promoBias[f * 4 + p] = acc * promoScale;
    }
  }
  // value head on the mean token
  meanTokens(s.mean, x, d);
  layerNormVec(s.mean, 0, d, net.lastLnW, net.lastLnB);
  matvec(s.vHid, s.mean, d, net.valHidW, net.valHidB, hid);
  for (let i = 0; i < hid; i++) if (s.vHid[i] < 0) s.vHid[i] = 0;
  const v = new Float32Array(3);
  matvec(v, s.vHid, hid, net.valW, net.valB, 3);
  return { sqFrom: s.sqFrom, sqTo: s.sqTo, promoBias, value: [v[0], v[1], v[2]] };
}

/** policy logit for a move in the side-to-move frame; promo 0-3 = q r b n, or -1 */
function moveLogit(net, out, from, to, promo) {
  const hid = net.cfg.headHidDim;
  const fo = from * hid, tt = to * hid;
  let acc = 0;
  for (let i = 0; i < hid; i++) acc += out.sqFrom[fo + i] * out.sqTo[tt + i];
  acc /= Math.sqrt(hid);
  if (promo >= 0) acc += out.promoBias[(to & 7) * 4 + promo];
  return acc;
}

// ---------------------------------------------------------------- public API

const PROMO_INDEX = { q: 0, r: 1, b: 2, n: 3 };

export function loadMaia(buf) {
  const { config, tensors } = readWeights(buf);
  return { net: buildNet(config, tensors) };
}

/** legal moves (UCI) with their raw policy logits, plus value logits [loss, draw, win] */
export function legalLogits(model, input) {
  const net = model.net;
  const current = positionFromFen(input.fen);
  const positions = historyPositions(current, input.history, net.cfg.history);
  encodeHistory(positions, net.cfg.history, net.s.active, net.s.counts);
  const out = forward(net, input.eloSelf, input.eloOppo);
  const verbose = new Chess(input.fen).moves({ verbose: true });
  const flip = !current.whiteToMove;
  const moves = [];
  const logits = new Float64Array(verbose.length);
  verbose.forEach((m, k) => {
    let from = squareIndex(m.from), to = squareIndex(m.to);
    if (flip) { from ^= 56; to ^= 56; }
    moves.push(m.from + m.to + (m.promotion ?? ''));
    logits[k] = moveLogit(net, out, from, to, m.promotion ? PROMO_INDEX[m.promotion] : -1);
  });
  return { moves, logits, value: out.value };
}

export function softmax(logits, temperature = 1) {
  let max = -Infinity;
  for (const l of logits) if (l > max) max = l;
  const p = new Float64Array(logits.length);
  let sum = 0;
  for (let i = 0; i < logits.length; i++) { p[i] = Math.exp((logits[i] - max) / temperature); sum += p[i]; }
  for (let i = 0; i < p.length; i++) p[i] /= sum;
  return p;
}

/** move probabilities over the legal moves plus win/draw/loss for the side to move */
export function maiaPolicy(model, input) {
  const { moves, logits, value } = legalLogits(model, input);
  const probs = softmax(logits);
  const policy = {};
  moves.forEach((m, i) => { policy[m] = probs[i]; });
  const [loss, draw, win] = softmax(Float64Array.from(value));
  return { policy, value: { win, draw, loss } };
}
