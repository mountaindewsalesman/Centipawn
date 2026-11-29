// Opening explorer (offline tree of Lichess games, data/explorer.json) and the endgame tablebase,
// rendered as one "Explorer" box under the analysis board's move list.
import { Chess } from '../vendor/chess.js';
import { S, $$, esc, saveSettings } from './state.js';
import { probe, inTablebase, describe } from './tablebase.js';

let tree = null; // { bands, games, pos }
let loading = null;

export function loadExplorer() {
  if (tree) return Promise.resolve(tree);
  if (!loading) {
    loading = fetch(new URL('../data/explorer.json', import.meta.url))
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => (tree = d))
      .catch(() => null);
  }
  return loading;
}

export const BAND_LABELS = ['Under 1400', '1400–1800', '1800–2200', '2200+'];

const key = (fen) => fen.split(' ').slice(0, 4).join(' ');

/**
 * Moves played from this position in the tree, most popular first, or null if the position isn't in it.
 * band: 'all' or 0..3. Each row: { uci, san, n, w, d, l, pct } — w/l are White/Black wins.
 */
export function explorerMoves(fen, band = 'all') {
  if (!tree) return null;
  const raw = tree.pos[key(fen)];
  if (!raw) return null;
  const bands = band === 'all' ? [0, 1, 2, 3] : [+band];
  const c = new Chess(fen);
  let rows = raw.map(([uci, ...v]) => {
    let w = 0, d = 0, l = 0;
    for (const b of bands) { w += v[b * 3]; d += v[b * 3 + 1]; l += v[b * 3 + 2]; }
    let san = uci;
    try { san = new Chess(fen).move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] }).san; } catch { return null; }
    return { uci, san, n: w + d + l, w, d, l };
  }).filter((r) => r && r.n > 0);
  const total = rows.reduce((s, r) => s + r.n, 0);
  if (!total) return null;
  rows = rows.sort((a, b) => b.n - a.n).map((r) => ({ ...r, pct: (r.n / total) * 100 }));
  rows.total = total;
  rows.turn = c.turn();
  return rows;
}

/** the side to move's score with a move (0–100) */
export const scoreFor = (r, turn) => ((turn === 'w' ? r.w : r.l) + r.d / 2) / r.n * 100;

/** pick a reply weighted by popularity (for drills); null if unknown */
export function popularReply(fen, band = 'all', { minPct = 5 } = {}) {
  const rows = explorerMoves(fen, band);
  if (!rows) return null;
  const pool = rows.filter((r) => r.pct >= minPct);
  if (!pool.length) return null;
  let x = Math.random() * pool.reduce((s, r) => s + r.n, 0);
  for (const r of pool) { if ((x -= r.n) <= 0) return r; }
  return pool[0];
}

const fmtN = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e4 ? Math.round(n / 1e3) + 'k' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n));

let token = 0;

/**
 * Fill `box` for this position. onPlay(uci) plays a move; `played` (uci) is marked as the game move.
 * Hides the box when there's nothing to show.
 */
export async function renderExplorerBox(box, fen, { onPlay, played } = {}) {
  const my = ++token;
  if (inTablebase(fen)) {
    box.classList.remove('hidden');
    box.innerHTML = '<div class="ex-head"><span>Endgame tablebase</span><span class="muted">looking up…</span></div>';
    const res = await probe(fen);
    if (my !== token) return;
    if (!res) { box.innerHTML = '<div class="ex-head"><span>Endgame tablebase</span><span class="muted">unavailable offline</span></div>'; return; }
    const turn = fen.split(' ')[1];
    const side = turn === 'w' ? 'White' : 'Black', other = turn === 'w' ? 'Black' : 'White';
    const verdict = res.outcome === 'draw' ? 'Draw with perfect play'
      : res.outcome === 'win' ? `${side} wins${res.dtm ? ` — ${describe('win', res.dtm)}` : ''}`
      : `${other} wins${res.dtm ? ` — ${describe('win', res.dtm)}` : ''}`;
    const label = { win: 'Win', draw: 'Draw', loss: 'Loss' };
    const rows = res.moves.slice(0, 12).map((m) => `<div class="ex-row tb ${m.uci === played ? 'played' : ''}" data-uci="${esc(m.uci)}" title="${m.uci === played ? 'Played in the game' : ''}">
        <span class="san">${esc(m.san)}</span><span class="tb-res tb-${m.outcome}">${label[m.outcome] || '?'}</span>
        <span class="muted">${m.dtm != null && m.outcome !== 'draw' ? `${m.outcome === 'win' ? 'mate' : 'mated'} in ${Math.ceil(m.dtm / 2)}` : m.dtz != null && m.outcome !== 'draw' ? `DTZ ${Math.abs(m.dtz)}` : ''}</span></div>`).join('');
    box.innerHTML = `<div class="ex-head"><span>Endgame tablebase · <b class="tb-v tb-${res.outcome}">${esc(verdict)}</b></span><span class="muted" title="Exact results for positions with 7 or fewer pieces, from the free Lichess tablebase">≤7 pieces · exact</span></div>${rows || '<div class="muted ex-empty">No legal moves.</div>'}`;
    bind(box, onPlay);
    return;
  }
  await loadExplorer();
  if (my !== token) return;
  const band = S.settings.explorerBand ?? 'all';
  const rows = explorerMoves(fen, band);
  if (!rows) {
    box.innerHTML = `<div class="ex-empty muted">No explorer data here. The opening explorer covers common positions in roughly the first 8 moves${tree ? '' : ' (its data file is missing)'}; the endgame tablebase takes over with 7 or fewer pieces.</div>`;
    return;
  }
  const turn = rows.turn;
  const body = rows.slice(0, 8).map((r) => {
    const W = (r.w / r.n) * 100, D = (r.d / r.n) * 100, L = 100 - W - D;
    const sc = scoreFor(r, turn);
    return `<div class="ex-row ${r.uci === played ? 'played' : ''}" data-uci="${esc(r.uci)}" title="${fmtN(r.n)} games · ${turn === 'w' ? 'White' : 'Black'} scored ${sc.toFixed(0)}%${r.uci === played ? ' · played in the game' : ''}">
      <span class="san">${esc(r.san)}</span><span class="pct">${r.pct < 1 ? '<1' : r.pct.toFixed(0)}%</span><span class="n muted">${fmtN(r.n)}</span>
      <span class="wdl"><i class="w" style="width:${W}%">${W >= 14 ? W.toFixed(0) + '%' : ''}</i><i class="d" style="width:${D}%">${D >= 14 ? D.toFixed(0) + '%' : ''}</i><i class="l" style="width:${L}%">${L >= 14 ? L.toFixed(0) + '%' : ''}</i></span></div>`;
  }).join('');
  box.innerHTML = `<div class="ex-head"><span>Opening explorer · <span class="muted">${fmtN(rows.total)} Lichess games</span></span>
      <select class="ex-band" title="Average Lichess rating of the two players (Lichess ratings usually run a few hundred points higher than chess.com ratings)"><option value="all">All ratings</option>${BAND_LABELS.map((l, i) => `<option value="${i}" ${String(band) === String(i) ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
    <div class="ex-cols muted"><span>Move</span><span>Played</span><span></span><span>White · Draw · Black</span></div>${body}`;
  $$('.ex-band', box).forEach((s) => s.addEventListener('change', () => {
    S.settings.explorerBand = s.value === 'all' ? 'all' : +s.value;
    saveSettings();
    renderExplorerBox(box, fen, { onPlay, played });
  }));
  bind(box, onPlay);
}

function bind(box, onPlay) {
  $$('.ex-row', box).forEach((el) => el.addEventListener('click', () => onPlay && onPlay(el.dataset.uci)));
}
