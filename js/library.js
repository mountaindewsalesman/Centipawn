// Game library: importing, filtering/sorting, batch analysis, export/backup.
import { S, $, $$, esc, toast, on, emit, colorOf, rememberName, saveSettings, fmtDate, fmtTc, accColor, TC_ICON, currentAccount, setAccount, playedBy } from './state.js';
import { exportSave, pickSaveFile } from './backup.js';
import { openScreenshot, pickScreenshot, imageFromClipboard, isImage } from './screenshot.js';
import { openRelayGuide } from './relayguide.js';
import { fetchChessCom, fetchLichess, fetchLichessGame, parseAnyText, resultFor } from './games.js';
import { Store, saveFile, pickFiles, annotatedPgn } from './storage.js';
import { enqueue, isQueued, jobState } from './jobs.js';
import { hasHuman } from './human.js';
import { rescoreStale } from './rescore.js';
import { identifyOpening } from './openings.js';
import { badgeSvg } from './classes.js';
import { openBoard } from './review.js';
import { histChart, seriesChart, medianOf } from './graph.js';

const DAY = 86400000;
let libSyncSegs = () => {};

// ---------------------------------------------------------------- merging imported games

/** add games to the library; keeps existing analyses. returns { added: [ids], updated } */
export async function addGames(games) {
  const added = [], changed = [];
  for (const g of games) {
    const old = S.games.get(g.id);
    if (old) {
      let touched = false;
      if (g.chesscomAccuracy && !old.chesscomAccuracy) { old.chesscomAccuracy = g.chesscomAccuracy; touched = true; }
      if (g.userColor && !old.userColor) { old.userColor = g.userColor; touched = true; }
      if (g.analysis && (!old.analysis || (g.analysis.depth || 0) > (old.analysis.depth || 0))) { old.analysis = g.analysis; touched = true; }
      if (touched) changed.push(old);
    } else {
      S.games.set(g.id, g);
      added.push(g);
    }
  }
  await Store.putGames([...added, ...changed]);
  emit('games-changed');
  return { added: added.map((g) => g.id), updated: changed.length };
}

function maybeAutoAnalyze(ids) {
  if (!S.settings.autoAnalyze || !ids.length) return;
  enqueue(ids.filter((id) => !S.games.get(id).analysis));
}

// ---------------------------------------------------------------- filtering

const openingName = (g) => {
  if (g.analysis && g.analysis.summary.opening) return g.analysis.summary.opening.name;
  if (g._op === undefined) {
    const o = identifyOpening([g.startFen, ...g.moves.slice(0, 30).map((m) => m.after)]);
    g._op = o ? o.name : (g.headers && g.headers.Opening) || '';
  }
  return g._op;
};

// summaries from older versions may lack fields until they're re-scored, so read them defensively
const sideSummary = (g, c) => (g.analysis && g.analysis.summary && g.analysis.summary[c]) || {};
export function myAcc(g) {
  const c = colorOf(g) || 'w';
  return g.analysis ? sideSummary(g, c).accuracy ?? null : null;
}
const oppAcc = (g) => { const c = colorOf(g) || 'w'; return g.analysis ? sideSummary(g, c === 'w' ? 'b' : 'w').accuracy ?? null : null; };
const myElo = (g) => { const c = colorOf(g) || 'w'; return g.analysis ? sideSummary(g, c).estElo ?? null : null; };
const myAcpl = (g) => { const c = colorOf(g) || 'w'; return g.analysis ? sideSummary(g, c).acpl ?? null : null; };
const myBlunders = (g) => { const c = colorOf(g) || 'w'; const k = sideSummary(g, c).counts || {}; return g.analysis ? (k.blunder || 0) + (k.miss || 0) : -1; };

/** indices of "your" moves with a given classification (both sides if we don't know which is you) */
export function myMovesOf(g, cls) {
  if (!g.analysis) return [];
  const me = colorOf(g);
  const out = [];
  (g.analysis.moves || []).forEach((r, i) => { if (r && r.cls === cls && (!me || g.moves[i].color === me)) out.push(i); });
  return out;
}

/** the library's games through filters f; `account`: only games this account played (default: the account being
 *  looked at, for the Games tab's own filters; '' = everyone) */
export function filterGames(f = S.settings.lib, { sort = true, account = f === S.settings.lib ? currentAccount() : '' } = {}) {
  const now = Date.now();
  let gs = [...S.games.values()].filter((g) => g.moves && g.moves.length);
  if (account) gs = gs.filter((g) => playedBy(g, account));
  if (f.tc && f.tc !== 'all') gs = gs.filter((g) => g.timeClass === f.tc);
  if (+f.period) gs = gs.filter((g) => g.date >= now - +f.period * DAY);
  if (f.result && f.result !== 'all') gs = gs.filter((g) => resultFor(g, colorOf(g)) === f.result);
  if (f.color && f.color !== 'all') gs = gs.filter((g) => colorOf(g) === f.color);
  if (f.has && f.has !== 'any') gs = gs.filter((g) => myMovesOf(g, f.has).length > 0);
  if (f.q) {
    const q = f.q.toLowerCase();
    gs = gs.filter((g) => `${g.white} ${g.black} ${openingName(g)} ${g.event} ${g.timeControl}`.toLowerCase().includes(q));
  }
  if (!sort) return gs;
  const { key, dir } = sortSpec();
  const col = COLUMNS.find((c) => c.key === key) || COLUMNS[0];
  return gs.sort((a, b) => {
    const x = col.value(a), y = col.value(b);
    // games without a value (e.g. not analyzed yet) always go last
    if (x == null && y == null) return b.date - a.date;
    if (x == null) return 1;
    if (y == null) return -1;
    const c = typeof x === 'string' ? x.localeCompare(y) : x - y;
    return (dir === 'asc' ? c : -c) || b.date - a.date;
  });
}

const TC_ORDER = { bullet: 0, blitz: 1, rapid: 2, classical: 3, daily: 4, unknown: 5 };
const RES_ORDER = { win: 2, draw: 1, loss: 0 };
const oppColor = (g) => ((colorOf(g) || 'w') === 'w' ? 'b' : 'w');
const oppRating = (g) => (oppColor(g) === 'w' ? g.whiteElo : g.blackElo);

/** sortable columns: key, header label, value accessor, default direction */
const COLUMNS = [
  { key: 'date', label: 'Date', value: (g) => g.date, dir: 'desc' },
  { key: 'opp', label: 'Players', value: oppRating, dir: 'desc', title: 'Main player (bold) vs opponent — sorts by opponent rating' },
  { key: 'result', label: 'Result', title: 'Result for the main player (bold)', value: (g) => { const r = resultFor(g, colorOf(g)); return r ? RES_ORDER[r] : null; }, dir: 'desc' },
  { key: 'type', label: 'Type', value: (g) => TC_ORDER[g.timeClass] ?? 5, dir: 'asc', cls: 'c-p6' },
  { key: 'opening', label: 'Opening', value: (g) => openingName(g) || null, dir: 'asc', cls: 'hide-sm c-p2' },
  { key: 'moves', label: 'Moves', value: (g) => g.moves.length, dir: 'desc', cls: 'num c-p4' },
  { key: 'acc', label: 'Accuracy', value: myAcc, dir: 'desc', title: 'Accuracy of the main player (click again for worst first)' },
  { key: 'acpl', label: 'ACPL', value: myAcpl, dir: 'asc', cls: 'num', title: 'Average centipawn loss of the main player — lower is better' },
  { key: 'oacc', label: 'Opp. acc.', value: oppAcc, dir: 'desc', cls: 'num hide-sm c-p3' },
  { key: 'elo', label: 'Est. Elo', value: myElo, dir: 'desc', cls: 'num c-p7', title: 'Estimated Elo of the main player for this game (Chesskit formula: ACPL compared with what is typical at their rating)' },
  { key: 'highlights', label: 'Highlights', value: (g) => (g.analysis ? myMovesOf(g, 'brilliant').length * 100 + myMovesOf(g, 'great').length : null), dir: 'desc', cls: 'c-p5', title: 'The main player\'s brilliant (!!) and great (!) moves — click one to jump to it' },
  { key: 'blunders', label: 'Blunders', value: (g) => (g.analysis ? myBlunders(g) : null), dir: 'desc', cls: 'num hide-sm c-p1', title: 'Blunders + misses' },
];

function sortSpec() {
  let s = S.settings.lib.sort;
  if (!s || typeof s === 'string') {
    // migrate the old dropdown values
    const old = { 'acc-asc': ['acc', 'asc'], 'acc-desc': ['acc', 'desc'], 'elo-desc': ['elo', 'desc'], blunders: ['blunders', 'desc'], 'opp-desc': ['opp', 'desc'] }[s] || ['date', 'desc'];
    s = S.settings.lib.sort = { key: old[0], dir: old[1] };
  }
  return s;
}

// ---------------------------------------------------------------- selection

const sel = new Set();
let lastClicked = null;
let shownIds = [];

function renderSelection() {
  for (const id of [...sel]) if (!S.games.has(id)) sel.delete(id);
  $('#selBar').classList.toggle('hidden', !sel.size);
  $('#libActions').classList.toggle('hidden', !!sel.size);
  $('#selCount').textContent = `${sel.size} selected`;
  const all = $('#selAll');
  if (all) {
    const n = shownIds.filter((id) => sel.has(id)).length;
    all.checked = n > 0 && n === shownIds.length;
    all.indeterminate = n > 0 && n < shownIds.length;
  }
}

// ---------------------------------------------------------------- render

export function renderLibrary() {
  const gs = filterGames();
  // say when the filters hide some of this account's games (easy to miss after switching accounts)
  const all = filterGames({ tc: 'all', period: '0', result: 'all', color: 'all', has: 'any', q: '' }, { sort: false, account: currentAccount() }).length;
  const hid = $('#libHidden');
  hid.classList.toggle('hidden', gs.length >= all);
  hid.innerHTML = gs.length < all ? `${gs.length} of ${all} shown · <button type="button" class="linklike" id="libShowAll">Show all</button>` : '';
  const sa = $('#libShowAll');
  if (sa) sa.onclick = () => {
    Object.assign(S.settings.lib, { tc: 'all', period: '0', result: 'all', color: 'all', has: 'any', q: '' });
    $('#searchBox').value = '';
    saveSettings(); libSyncSegs(); renderLibrary();
  };
  shownIds = gs.slice(0, 1000).map((g) => g.id);
  // the stats describe the selected games when any are ticked, otherwise everything shown
  const picked = sel.size ? gs.filter((g) => sel.has(g.id)) : null;
  renderStats(picked && picked.length ? picked : gs, picked && picked.length ? picked.length : 0);
  $('#emptyLib').classList.toggle('hidden', S.games.size > 0);
  const { key, dir } = sortSpec();
  $('#gamesHead').innerHTML = `<tr><th class="ck"><input type="checkbox" id="selAll" title="Select all shown"></th>${COLUMNS.map((c) => {
    const on = c.key === key;
    return `<th class="sortable ${c.cls || ''} ${on ? 'sorted' : ''}" data-sort="${c.key}" title="${esc(c.title || 'Sort by ' + c.label.toLowerCase())}">${c.label}<span class="arrow">${on ? (dir === 'asc' ? '▲' : '▼') : '↕'}</span></th>`;
  }).join('')}</tr>`;

  const js = jobState();
  const rows = gs.slice(0, 1000).map((g) => {
    const me = colorOf(g);
    const res = resultFor(g, me);
    const resTxt = g.result === '1/2-1/2' ? '½' : res === 'win' ? 'W' : res === 'loss' ? 'L' : g.result === '1-0' ? '1–0' : g.result === '0-1' ? '0–1' : '–';
    let who;
    if (me) {
      const oc = me === 'w' ? 'b' : 'w';
      const mine = me === 'w' ? g.white : g.black, myElo = me === 'w' ? g.whiteElo : g.blackElo;
      const name = oc === 'w' ? g.white : g.black, elo = oc === 'w' ? g.whiteElo : g.blackElo;
      // two lines: the main player, then the opponent (long names are cut short; the full names are in the tooltip)
      who = `<div class="opp" title="${esc(mine)}${myElo ? ` (${myElo})` : ''} vs ${esc(name)}${elo ? ` (${elo})` : ''}"><span class="p"><span class="pc ${me}"></span><span class="nm">${esc(mine)}</span>${myElo ? `<span class="r">${myElo}</span>` : ''}</span>
        <span class="p o"><span class="vs">vs</span><span class="nm">${esc(name)}</span>${elo ? `<span class="r">${elo}</span>` : ''}</span></div>`;
    } else {
      who = `<div class="opp"><span class="p"><span class="pc w"></span><span class="nm">${esc(g.white)}</span>${g.whiteElo ? `<span class="r">${g.whiteElo}</span>` : ''}</span><span class="p"><span class="pc b"></span><span class="nm">${esc(g.black)}</span>${g.blackElo ? `<span class="r">${g.blackElo}</span>` : ''}</span></div>`;
    }
    const acc = myAcc(g), oacc = oppAcc(g);
    let accCell;
    const cc = g.chesscomAccuracy && g.chesscomAccuracy[me || 'w'];
    if (g.analysis) {
      accCell = `<div class="accbar"><div class="track"><i style="width:${acc ?? 0}%;background:${accColor(acc)}"></i></div><b>${acc != null ? acc.toFixed(1) : '–'}</b></div>${cc ? `<span class="cc-acc">chess.com ${cc.toFixed(1)}</span>` : ''}`;
    } else if (isQueued(g.id)) {
      const pr = js.running && js.running.id === g.id ? js.running.progress : 0;
      accCell = `<span class="mini-progress"><i style="width:${(pr * 100).toFixed(0)}%"></i></span><span class="pending">${pr ? 'analyzing' : 'queued'}</span>`;
    } else {
      // the Analyze button lives here, so the table needs no extra column for it
      accCell = `<button class="analyze-link" data-act="analyze" title="Analyze this game now">Analyze</button>${cc ? `<span class="cc-acc">chess.com ${cc.toFixed(1)}</span>` : ''}`;
    }
    const bl = g.analysis ? myBlunders(g) : null;
    return `<tr data-id="${esc(g.id)}" class="${sel.has(g.id) ? 'selected' : ''}">
      <td class="ck"><input type="checkbox" ${sel.has(g.id) ? 'checked' : ''} aria-label="Select game"></td>
      <td class="muted small" style="white-space:nowrap">${fmtDate(g.date)}</td>
      <td>${who}</td>
      <td><span class="res ${res || 'draw'}">${resTxt}</span></td>
      <td class="c-p6"><span class="tc">${TC_ICON[g.timeClass] || TC_ICON.unknown} ${esc(g.timeControl ? fmtTc(g.timeControl) : g.timeClass)}</span></td>
      <td class="hide-sm c-p2"><div class="opening-cell" title="${esc(openingName(g))}">${esc(openingName(g))}</div></td>
      <td class="num c-p4">${Math.ceil(g.moves.length / 2)}</td>
      <td class="acc-cell">${accCell}</td>
      <td class="num">${myAcpl(g) ?? ''}</td>
      <td class="num hide-sm c-p3" style="color:${accColor(oacc)}">${oacc != null ? oacc.toFixed(1) : ''}</td>
      <td class="num c-p7">${myElo(g) ? myElo(g) : ''}</td>
      <td class="hl-cell c-p5">${highlights(g)}</td>
      <td class="num hide-sm c-p1">${bl == null ? '' : bl ? `<span class="bl">${bl}</span>` : '<span class="muted">0</span>'}</td></tr>`;
  });
  $('#gamesBody').innerHTML = rows.join('');
  fitColumns();
  const unanalyzed = gs.filter((g) => !g.analysis && !isQueued(g.id)).length;
  const inQueue = gs.filter((g) => !g.analysis && isQueued(g.id)).length;
  $('#analyzeAll').textContent = unanalyzed ? `Analyze ${unanalyzed} unanalyzed` : inQueue ? `${inQueue} in queue…` : 'All analyzed ✓';
  $('#analyzeAll').disabled = !unanalyzed;
  const old = gs.filter((g) => g.analysis && g.analysis.positions && !hasHuman(g.analysis) && !isQueued(g.id)).length;
  $('#humanAll').classList.toggle('hidden', !old);
  $('#humanAll').textContent = `Update ${old} older review${old === 1 ? '' : 's'}`;
  renderSelection();
}

/**
 * The table never scrolls sideways. When it doesn't fit, it gives way step by step — measured, so long names or
 * pending rows are accounted for: shorten long openings, hide blunders, shorten openings and names further, then
 * hide the opening, the opponent's accuracy, moves, highlights — and on narrow screens the time control and Est. Elo.
 */
const FIT_STEPS = ['o1', 'h1', 'oc', 'pc', 'h2', 'h3', 'h4', 'h5', 'h6', 'h7'];
function fitColumns() {
  const wrap = $('#view-library .table-wrap'), t = $('table.games');
  if (!wrap || !t || !wrap.clientWidth) return; // not on screen
  t.classList.remove(...FIT_STEPS);
  for (const step of FIT_STEPS) {
    if (t.scrollWidth <= wrap.clientWidth + 1) break;
    t.classList.add(step);
  }
}
let fitQueued = false;
const fitSoon = () => { if (!fitQueued) { fitQueued = true; requestAnimationFrame(() => { fitQueued = false; fitColumns(); }); } };

function highlights(g) {
  if (!g.analysis) return '';
  return ['brilliant', 'great'].map((cls) => {
    const idx = myMovesOf(g, cls);
    if (!idx.length) return '';
    return `<button class="hl" data-jump="${idx[0] + 1}" title="${idx.length} ${cls} move${idx.length > 1 ? 's' : ''}: ${idx.map((i) => esc(g.moves[i].san)).join(', ')} — click to jump to the first">${badgeSvg(cls, 16)}${idx.length > 1 ? `<span>×${idx.length}</span>` : ''}</button>`;
  }).join('');
}

const avgOf = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const SCORE = { win: 1, draw: 0.5, loss: 0 };

/** metrics behind the stat tiles; each has a per-game value used for its distribution and over-time charts */
const METRICS = {
  games: { title: 'Game length (moves)', all: true, value: (g) => Math.ceil(g.moves.length / 2), fmt: (v) => v.toFixed(0), bin: 10, lo: 0, cap: 120 },
  wdl: { title: 'Score (win = 100%, draw = 50%)', all: true, value: (g) => { const r = colorOf(g) && resultFor(g, colorOf(g)); return r ? SCORE[r] * 100 : null; }, fmt: (v) => v.toFixed(0) + '%', median: false, yMin: 0, yMax: 100 },
  acc: { title: 'Accuracy', value: myAcc, fmt: (v) => v.toFixed(1), bin: 5, lo: 0, hi: 100 },
  acpl: { title: 'ACPL (average centipawn loss — lower is better)', value: myAcpl, fmt: (v) => v.toFixed(0), bin: 10, lo: 0, cap: 200 },
  elo: { title: 'Estimated Elo', value: myElo, fmt: (v) => String(Math.round(v)), bin: 100 },
  blunders: { title: 'Blunders + misses per game', value: (g) => Math.max(0, myBlunders(g)), fmt: (v) => (Number.isInteger(v) ? String(v) : v.toFixed(1)), bin: 1, lo: 0, cap: 10 },
};

function bins(vals, m) {
  const step = m.bin;
  const lo = m.lo ?? Math.floor(Math.min(...vals) / step) * step;
  let hi = m.hi ?? (Math.floor(Math.max(...vals) / step) + 1) * step;
  const capped = m.cap != null && hi > m.cap;
  if (capped) hi = m.cap + step;
  const n = Math.max(1, Math.round((hi - lo) / step));
  const out = Array.from({ length: n }, (_, i) => {
    const x0 = lo + i * step;
    const last = capped && i === n - 1;
    return { x0, x1: x0 + step, n: 0, items: [], label: last ? `${x0}+` : String(x0), range: last ? `${x0}+` : step === 1 ? String(x0) : `${x0}–${x0 + step}` };
  });
  vals.forEach((v, k) => { const b = out[Math.min(n - 1, Math.max(0, Math.floor((v - lo) / step)))]; b.n++; b.items.push(k); });
  return out;
}

let statGames = [];
let barSel = null; // the distribution bar whose games are listed: { key, i }
let statSig = '';

function renderStats(gs, selectedCount = 0) {
  statGames = gs;
  // a different set of games (filters, import) closes the bar's list; a plain re-render keeps it
  const sig = gs.map((g) => g.id).join(',');
  if (sig !== statSig) { statSig = sig; barSel = null; }
  const withMe = gs.filter((g) => colorOf(g));
  let w = 0, d = 0, l = 0;
  for (const g of withMe) { const r = resultFor(g, colorOf(g)); if (r === 'win') w++; else if (r === 'loss') l++; else if (r === 'draw') d++; }
  const an = gs.filter((g) => g.analysis);
  const accs = an.map(myAcc).filter((x) => x != null);
  const elos = an.map(myElo).filter((x) => x);
  const acpls = an.map(myAcpl).filter((x) => x != null);
  const bl = an.length ? an.reduce((s, g) => s + Math.max(0, myBlunders(g)), 0) / an.length : null;
  const tot = w + d + l || 1;
  const avgAcc = avgOf(accs), avgAcpl = avgOf(acpls);
  const open = S.settings.lib.chart;
  const tile = (key, inner, extra = '') => `<button type="button" class="stat clickable ${extra} ${open === key ? 'on' : ''}" data-metric="${key}" title="Show distribution and trend">${inner}</button>`;
  $('#libStats').innerHTML = `
    ${tile('games', `<div class="k">${selectedCount ? `Selected games` : 'Games'}</div><div class="v">${gs.length} <small>${an.length} analyzed</small></div>`, selectedCount ? 'sel-stat' : '')}
    ${tile('wdl', `<div class="k">Win / Draw / Loss</div><div class="v">${w}<small> / </small>${d}<small> / </small>${l}</div>
      <div class="wdl"><i style="width:${(w / tot) * 100}%;background:#81b64c"></i><i style="width:${(d / tot) * 100}%;background:#8a8784"></i><i style="width:${(l / tot) * 100}%;background:#e2493b"></i></div>`)}
    ${tile('acc', `<div class="k">Avg. accuracy</div><div class="v" style="color:${accColor(avgAcc)}">${avgAcc != null ? avgAcc.toFixed(1) : '–'}</div>`)}
    ${tile('acpl', `<div class="k">Avg. ACPL</div><div class="v">${avgAcpl != null ? avgAcpl.toFixed(0) : '–'}</div>`)}
    ${tile('elo', `<div class="k">Avg. est. Elo</div><div class="v">${elos.length ? Math.round(avgOf(elos) / 10) * 10 : '–'}</div>`)}
    ${tile('blunders', `<div class="k">Blunders + misses / game</div><div class="v">${bl != null ? bl.toFixed(1) : '–'}</div>`)}`;
  renderMetricChart();
}

function renderMetricChart() {
  const root = $('#libChart');
  const key = S.settings.lib.chart, m = METRICS[key];
  root.classList.toggle('hidden', !m);
  if (!m) { root.innerHTML = ''; return; }
  const gs = statGames.filter((g) => m.all || g.analysis)
    .map((g) => ({ g, v: m.value(g) })).filter((x) => x.v != null && !Number.isNaN(x.v))
    .sort((a, b) => a.g.date - b.g.date);
  const vals = gs.map((x) => x.v);
  const mean = avgOf(vals), med = medianOf(vals);
  root.innerHTML = `<div class="lc-head"><h3>${esc(m.title)}</h3>
      <span class="muted small">${vals.length} game${vals.length === 1 ? '' : 's'}${vals.length ? ` · avg <b>${m.fmt(mean)}</b>${m.median === false ? '' : ` · median <b>${m.fmt(med)}</b>`}` : ''}</span>
      <span class="spacer"></span><button class="btn ghost" id="libChartClose" title="Close">✕</button></div>
    <div class="lc-grid">
      <div><div class="section-title">Distribution <span class="muted small">· click a bar to list its games</span></div><div id="libHist"></div></div>
      <div><div class="section-title">Over time</div><div id="libSeries"></div></div>
    </div>
    <div id="libBarGames"></div>`;
  if (!vals.length) {
    $('#libHist').innerHTML = $('#libSeries').innerHTML = `<div class="muted small">${m.all ? 'No games.' : 'Analyze some of these games to see this.'}</div>`;
    return;
  }
  // clicking a bar lists its games under the charts (click it again to close the list)
  const sel = barSel && barSel.key === key ? barSel.i : -1;
  const hist = (bs, opts = {}) => {
    histChart($('#libHist'), bs, { ...opts, selected: sel, onClick: (b, i) => { barSel = sel === i ? null : { key, i }; renderMetricChart(); } });
    if (sel >= 0 && bs[sel]) renderBarGames(m, bs[sel], bs[sel].items.map((k) => gs[k]));
  };
  if (key === 'wdl') {
    const bin = (label, s) => { const items = []; vals.forEach((v, k) => { if (v === s) items.push(k); }); return { label, range: label.toLowerCase(), n: items.length, items }; };
    hist([bin('Won', 100), bin('Drawn', 50), bin('Lost', 0)]);
  } else {
    hist(bins(vals, m), { mean, median: med, fmt: m.fmt, offset: m.bin === 1 ? 0.5 : 0 });
  }
  seriesChart($('#libSeries'), gs.map(({ g, v }) => ({ x: g.date, y: v, id: g.id, label: `${fmtDate(g.date)} · ${esc(g.white)} – ${esc(g.black)}` })),
    { fmt: m.fmt, median: m.median !== false, yMin: m.yMin, yMax: m.yMax, onClick: (p) => { location.hash = '#/game/' + encodeURIComponent(p.id); } });
}

/** the games in one distribution bar, newest first; each row opens the game */
function renderBarGames(m, bin, list) {
  const box = $('#libBarGames');
  if (!box) return;
  const rows = list.map(({ g, v }) => ({ g, v })).sort((a, b) => b.g.date - a.g.date);
  const what = m === METRICS.wdl ? bin.range : `${m.title.replace(/ \(.*\)$/, '')} ${bin.range}`;
  const res = { win: ['W', 'win'], loss: ['L', 'loss'], draw: ['D', 'draw'] };
  box.innerHTML = `<div class="bar-games">
    <div class="bg-head"><b>${rows.length} game${rows.length === 1 ? '' : 's'}</b> <span class="muted">· ${esc(what)}</span>
      <span class="spacer"></span><button class="btn ghost small-btn" id="barGamesClose" title="Close the list">✕</button></div>
    <div class="bg-list">${rows.map(({ g, v }) => {
      const c = colorOf(g), r = c && resultFor(g, c);
      const opp = c ? (c === 'w' ? g.black : g.white) : `${g.white} – ${g.black}`;
      const oppElo = c ? (c === 'w' ? g.blackElo : g.whiteElo) : '';
      return `<button type="button" class="bg-row" data-id="${esc(g.id)}" title="Open this game">
        <span class="bg-date">${fmtDate(g.date)}</span>
        <span class="bg-res ${r ? res[r][1] : ''}">${r ? res[r][0] : '·'}</span>
        <span class="bg-opp">${c ? 'vs ' : ''}${esc(opp)}${oppElo ? ` <span class="muted">(${esc(String(oppElo))})</span>` : ''}</span>
        <span class="bg-tc muted">${esc(g.timeClass || '')}</span>
        <span class="bg-v">${m === METRICS.wdl ? '' : esc(m.fmt(v))}</span></button>`;
    }).join('')}</div></div>`;
  $$('.bg-row', box).forEach((el) => el.addEventListener('click', () => { location.hash = '#/game/' + encodeURIComponent(el.dataset.id); }));
  $('#barGamesClose').onclick = () => { barSel = null; renderMetricChart(); };
}

// ---------------------------------------------------------------- import handlers

async function importText(text, { open = true } = {}) {
  const t = text.trim();
  if (!t) return;
  if (/lichess\.org\/\w{8}/.test(t) && t.length < 200) {
    const g = await fetchLichessGame(t);
    const { added } = await addGames([g]);
    maybeAutoAnalyze(added);
    if (open) location.hash = '#/game/' + encodeURIComponent(g.id);
    return;
  }
  if (/chess\.com\/(game|live|daily)/.test(t) && t.length < 200) {
    throw new Error('chess.com doesn\'t offer single games by link without an account. Use "Fetch games" with the username, or copy the PGN from chess.com (Share → PGN) and paste it here.');
  }
  const games = parseAnyText(t);
  if (games.length === 1 && games[0].source === 'fen') {
    openBoard(games[0].startFen);
    location.hash = '#/analysis';
    return;
  }
  const { added } = await addGames(games);
  toast(`Imported ${games.length} game${games.length > 1 ? 's' : ''}${added.length < games.length ? ` (${games.length - added.length} already in library)` : ''}`, 'ok');
  maybeAutoAnalyze(added);
  if (open && games.length === 1) location.hash = '#/game/' + encodeURIComponent(games[0].id);
}

export async function importFiles(files) {
  let n = 0;
  for (const f of files) {
    try {
      if (/\.json$/i.test(f.name) || f.text.trim().startsWith('{')) {
        const j = JSON.parse(f.text);
        const games = (j.games || []).filter((g) => g && g.id && Array.isArray(g.moves));
        if (!games.length) throw new Error('No games found in this backup file.');
        const res = await addGames(games);
        n += res.added.length + res.updated;
        if (games.length === 1 && files.length === 1) location.hash = '#/game/' + encodeURIComponent(games[0].id);
      } else {
        await importText(f.text, { open: files.length === 1 });
        n++;
      }
    } catch (e) {
      toast(`${f.name}: ${e.message}`, 'err');
    }
  }
  if (n && files.some((f) => /\.json$/i.test(f.name))) toast(`Restored ${n} game${n === 1 ? '' : 's'}`, 'ok');
}

// which fetched games to import (shared by chess.com and lichess); a game with an unknown result/time class is kept
const FILTERS = [['win', 'Won'], ['loss', 'Lost'], ['draw', 'Drawn'], null, ['bullet', 'Bullet'], ['blitz', 'Blitz'], ['rapid', 'Rapid'], ['classical', 'Classical'], ['daily', 'Daily']];
function fetchFilter() {
  if (!S.settings.fetchFilter) S.settings.fetchFilter = Object.fromEntries(FILTERS.filter(Boolean).map(([k]) => [k, true]));
  return S.settings.fetchFilter;
}
function renderFetchFilters() {
  const ff = fetchFilter();
  const box = (f) => (f ? `<label class="ff"><input type="checkbox" data-ff="${f[0]}" ${ff[f[0]] !== false ? 'checked' : ''}>${f[1]}</label>` : '<span class="ff-sep"></span>');
  $$('.fetch-filters').forEach((el) => { el.innerHTML = `<div class="ff-row">${FILTERS.map(box).join('')}</div>`; });
}
function keepGame(g) {
  const ff = fetchFilter();
  const res = resultFor(g, g.userColor);
  if (res && ff[res] === false) return false;
  if (g.timeClass in ff && ff[g.timeClass] === false) return false;
  return true;
}

/** newest game already in the library from this site where `user` played */
function newestFrom(isCC, user) {
  const u = user.trim().toLowerCase();
  const src = isCC ? 'chess.com' : 'lichess';
  let best = 0;
  for (const g of S.games.values()) {
    if (g.source !== src) continue;
    if ((g.white || '').toLowerCase() !== u && (g.black || '').toLowerCase() !== u) continue;
    if (g.date > best) best = g.date;
  }
  return best;
}

async function runFetch(kind, { recent = false } = {}) {
  const isCC = kind === 'cc';
  const user = $(isCC ? '#ccUser' : '#liUser').value.trim();
  const days = Math.max(1, +$(isCC ? '#ccDays' : '#liDays').value || 30);
  S.settings[isCC ? 'ccDays' : 'liDays'] = days; // remembered for next time
  const msg = $(isCC ? '#ccMsg' : '#liMsg');
  const btns = [$(`#${kind}Form button[type=submit]`), $(`#${kind}Recent`)];
  const since = recent && user ? newestFrom(isCC, user) : 0;
  if (recent && !since) toast(`No ${isCC ? 'chess.com' : 'lichess'} games for ${user || 'that user'} here yet, so fetching the last ${days} days.`);
  btns.forEach((b) => { b.disabled = true; });
  try {
    const fetched = await (isCC ? fetchChessCom : fetchLichess)(user, days, (m) => { msg.textContent = m; }, since ? { since } : {});
    if (isCC) S.settings.ccUser = user; else S.settings.liUser = user;
    saveSettings();
    const games = fetched.filter(keepGame);
    const skipped = fetched.length - games.length;
    const { added } = await addGames(games);
    const span = since ? `since ${fmtDate(since)}` : `in the last ${days} days`;
    msg.textContent = `${fetched.length} game${fetched.length === 1 ? '' : 's'} ${span} · ${added.length} new${skipped ? ` · ${skipped} skipped by the filters` : ''}.`;
    if (!fetched.length) toast(since ? 'No new games since the last fetch.' : 'No standard games found in that period.');
    maybeAutoAnalyze(added);
    if (games.length) {
      // show what was just fetched: switch to that account and clear the filters that would hide some of it
      const lib = S.settings.lib;
      Object.assign(lib, { tc: 'all', result: 'all', color: 'all', has: 'any', q: '' });
      const spanDays = since ? Math.ceil((Date.now() - since) / 86400000) : days;
      lib.period = String(spanDays <= 7 ? 7 : spanDays <= 30 ? 30 : spanDays <= 90 ? 90 : spanDays <= 365 ? 365 : 0);
      $('#searchBox').value = '';
      const g0 = games.find((g) => g.userColor) || {};
      const name = (g0.userColor === 'w' ? g0.white : g0.userColor === 'b' ? g0.black : null) || user;
      setAccount(name);
      libSyncSegs();
      toast(`Showing ${name}'s games · ${added.length} new`, 'ok');
    }
    renderLibrary();
  } catch (e) {
    msg.textContent = '';
    toast(e.message || String(e), 'err');
    if (isCC && e.network) showCcFallback(msg, user);
  } finally {
    btns.forEach((b) => { b.disabled = false; });
  }
}

/**
 * The browser couldn't reach api.chess.com: usually a school/work web filter (e.g. Securly) that reroutes the request
 * so the browser blocks the reply. chess.com's own site still lets you download your games as PGN, which imports fine.
 */
let guideShown = false; // auto-open the relay guide once per session
function showCcFallback(msg, user) {
  const name = user.trim().replace(/^.*chess\.com\/(?:member|players?)\//i, '').replace(/^@/, '').replace(/[/?#].*$/, '');
  if (name) { S.settings.ccUser = name; saveSettings(); } // so imported PGNs know which side is you
  const url = `https://www.chess.com/games/archive${name ? '/' + encodeURIComponent(name) : ''}`;
  const hasRelay = !!S.settings.relayUrl;
  const retry = () => $('#ccForm button[type=submit]').click();
  msg.innerHTML = `<div class="cc-fallback"><b>${hasRelay ? 'Neither chess.com nor your relay could be reached.' : 'This network seems to be rerouting requests to chess.com.'}</b>
    ${hasRelay ? 'Check the relay URL in the guide below, or that the network allows script.google.com.'
      : 'A school or work web filter (or a blocker extension) is intercepting them, so the browser can\'t read the reply. A free relay under your own Google account fixes this.'}
    <div class="row"><button type="button" class="btn primary small-btn" id="ccRelayGuide">${hasRelay ? 'Check relay setup' : 'Set up the relay (3 min)'}</button></div>
    <div class="muted small">Or import by hand: open your <a href="${esc(url)}" target="_blank" rel="noopener">chess.com game archive ↗</a>, tick
    the games, click <b>Download</b> (PGN), then <b>Open file…</b> below and pick that file.</div></div>`;
  $('#ccRelayGuide', msg).addEventListener('click', () => openRelayGuide({ onSaved: retry }));
  if (!hasRelay && !guideShown) {
    guideShown = true;
    openRelayGuide({ onSaved: retry, reason: '<b>Fetch games couldn\'t read chess.com on this network.</b> Something between your browser and chess.com (usually a school or work web filter) is rerouting the request. Set up the relay below and the import will work here.' });
  }
}

// ---------------------------------------------------------------- init

export function initLibrary() {
  const f = S.settings.lib;
  $('#ccUser').value = S.settings.ccUser || '';
  $('#liUser').value = S.settings.liUser || '';
  $('#searchBox').value = f.q;


  $('#ccForm').addEventListener('submit', (e) => { e.preventDefault(); runFetch('cc'); });
  $('#liForm').addEventListener('submit', (e) => { e.preventDefault(); runFetch('li'); });
  $('#ccRecent').addEventListener('click', () => runFetch('cc', { recent: true }));
  $('#liRecent').addEventListener('click', () => runFetch('li', { recent: true }));
  if (S.settings.ccDays) $('#ccDays').value = S.settings.ccDays;
  if (S.settings.liDays) $('#liDays').value = S.settings.liDays;
  renderFetchFilters();
  $$('.fetch-filters').forEach((el) => el.addEventListener('change', (e) => {
    const k = e.target.dataset.ff;
    if (!k) return;
    fetchFilter()[k] = e.target.checked;
    saveSettings();
    renderFetchFilters(); // keep both cards in sync
  }));
  $('#pasteImport').addEventListener('click', async () => {
    try { await importText($('#pasteBox').value); $('#pasteBox').value = ''; } catch (e) { toast(e.message, 'err'); }
  });
  $('#fileImport').addEventListener('click', async () => importFiles(await pickFiles()));
  $('#importLib').addEventListener('click', pickSaveFile);
  $('#newBoard').addEventListener('click', () => { openBoard(); location.hash = '#/analysis'; });
  $('#fromShot').addEventListener('click', pickScreenshot);
  $('#exportLib').addEventListener('click', exportSave);

  const setF = (k, v) => { S.settings.lib[k] = v; saveSettings(); renderLibrary(); };
  const syncSegs = () => $$('#view-library .seg[data-key]').forEach((seg) => {
    $$('button', seg).forEach((b) => b.classList.toggle('on', b.dataset.v === String(S.settings.lib[seg.dataset.key])));
  });
  syncSegs();
  $$('#view-library .seg[data-key]').forEach((seg) => seg.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    S.settings.lib[seg.dataset.key] = b.dataset.v;
    syncSegs();
    setF(seg.dataset.key, b.dataset.v);
  }));
  libSyncSegs = syncSegs;
  $('#libStats').addEventListener('click', (e) => {
    const t = e.target.closest('[data-metric]');
    if (!t) return;
    S.settings.lib.chart = S.settings.lib.chart === t.dataset.metric ? '' : t.dataset.metric;
    saveSettings();
    $$('#libStats [data-metric]').forEach((x) => x.classList.toggle('on', x.dataset.metric === S.settings.lib.chart));
    renderMetricChart();
  });
  $('#libChart').addEventListener('click', (e) => {
    if (!e.target.closest('#libChartClose')) return;
    S.settings.lib.chart = '';
    saveSettings();
    $$('#libStats [data-metric]').forEach((x) => x.classList.remove('on'));
    renderMetricChart();
  });
  $('#gamesHead').addEventListener('click', (e) => {
    if (e.target.id === 'selAll') {
      for (const id of shownIds) e.target.checked ? sel.add(id) : sel.delete(id);
      renderLibrary();
      return;
    }
    const th = e.target.closest('th[data-sort]');
    if (!th) return;
    const cur = sortSpec(), col = COLUMNS.find((c) => c.key === th.dataset.sort);
    S.settings.lib.sort = cur.key === col.key ? { key: col.key, dir: cur.dir === 'asc' ? 'desc' : 'asc' } : { key: col.key, dir: col.dir };
    saveSettings();
    renderLibrary();
  });
  let qt;
  $('#searchBox').addEventListener('input', (e) => { clearTimeout(qt); qt = setTimeout(() => setF('q', e.target.value.trim()), 150); });

  $('#analyzeAll').addEventListener('click', () => {
    const ids = filterGames().filter((g) => !g.analysis).map((g) => g.id);
    enqueue(ids);
    toast(`Queued ${ids.length} game${ids.length === 1 ? '' : 's'} at depth ${S.settings.batchDepth}`);
    renderLibrary();
  });
  // ---- bulk re-analysis
  const dlg = $('#reanalyzeDlg');
  const raGames = (scope) => (scope === 'selected' ? selected() : scope === 'all' ? [...S.games.values()] : filterGames()).filter((g) => g.moves && g.moves.length);
  const raEstimate = () => {
    const scope = $('input[name="raScope"]:checked', dlg).value, kind = $('input[name="raKind"]:checked', dlg).value;
    const gs = raGames(scope);
    // rough: per game of ~40 moves on this machine's engine threads
    const per = kind === 'human' ? 5 : { 12: 8, 14: 12, 16: 20, 18: 35, 20: 60 }[$('#raDepth').value] * Math.max(1, 8 / S.pool.size);
    const fresh = kind === 'human' ? gs.filter((g) => !g.analysis).length : 0;
    const mins = Math.max(1, Math.round((gs.length * per + fresh * 12) / 60));
    $('#raEstimate').textContent = gs.length ? `${gs.length} game${gs.length === 1 ? '' : 's'} · roughly ${mins} minute${mins === 1 ? '' : 's'} in the background${fresh ? ` (${fresh} not analyzed yet get a full analysis)` : ''}. You can keep using the app; Stop in the top bar cancels.` : 'No games to analyze.';
    $('#raStart').disabled = !gs.length;
  };
  const openReanalyze = () => {
    const n = (scope) => raGames(scope).length;
    $('#raSelected').textContent = sel.size ? `The ${n('selected')} selected game${n('selected') === 1 ? '' : 's'}` : 'No games selected';
    $('#raShown').textContent = `The ${n('shown')} game${n('shown') === 1 ? '' : 's'} shown (current filters)`;
    $('#raAll').textContent = `Every game in the library (${n('all')})`;
    $('input[name="raScope"][value="selected"]', dlg).disabled = !sel.size;
    $(`input[name="raScope"][value="${sel.size ? 'selected' : 'shown'}"]`, dlg).checked = true;
    $('#raStyle').value = S.settings.reviewStyle || 'human';
    $('#raDepth').value = String(S.settings.depth);
    raEstimate();
    dlg.showModal();
  };
  dlg.addEventListener('change', raEstimate);
  $('#reanalyzeBtn').addEventListener('click', openReanalyze);
  $('#selReanalyze').addEventListener('click', openReanalyze);
  $('#raStart').addEventListener('click', () => {
    const scope = $('input[name="raScope"]:checked', dlg).value, kind = $('input[name="raKind"]:checked', dlg).value;
    const gs = raGames(scope);
    const style = $('#raStyle').value;
    if (style !== S.settings.reviewStyle) {
      // the judgement applies to every game; the ones not being re-analyzed are re-scored right away
      S.settings.reviewStyle = style;
      saveSettings();
      rescoreStale(S.games, { all: true });
    }
    if (kind === 'human') {
      enqueue(gs.filter((g) => g.analysis && g.analysis.positions).map((g) => g.id), { kind: 'human' });
      enqueue(gs.filter((g) => !g.analysis).map((g) => g.id));
    } else enqueue(gs.map((g) => g.id), { depth: +$('#raDepth').value });
    toast(`Re-analyzing ${gs.length} game${gs.length === 1 ? '' : 's'}${kind === 'analyze' ? ` at depth ${$('#raDepth').value}` : ''}`);
    renderLibrary();
  });

  $('#humanAll').addEventListener('click', () => {
    const ids = filterGames().filter((g) => g.analysis && g.analysis.positions && !hasHuman(g.analysis)).map((g) => g.id);
    enqueue(ids, { kind: 'human' });
    toast(`Updating ${ids.length} review${ids.length === 1 ? '' : 's'} to the human-aware judgement`);
    renderLibrary();
  });
  $('#exportPgn').addEventListener('click', async () => {
    const gs = filterGames();
    if (!gs.length) return;
    await saveFile(`games-${new Date().toISOString().slice(0, 10)}.pgn`, gs.map((g) => annotatedPgn(g)).join('\n'), 'application/x-chess-pgn');
  });
  const selected = () => [...sel].map((id) => S.games.get(id)).filter(Boolean);
  $('#selAnalyze').addEventListener('click', () => {
    // unanalyzed games, plus ones analyzed shallower than the current batch depth
    const d = S.settings.batchDepth;
    const ids = selected().filter((g) => !g.analysis || (g.analysis.depth || 0) < d).map((g) => g.id);
    if (!ids.length) { toast(`Those games are already analyzed at depth ${d} or deeper`); return; }
    enqueue(ids, { depth: d });
    toast(`Queued ${ids.length} game${ids.length === 1 ? '' : 's'} at depth ${d}`);
  });
  $('#selExport').addEventListener('click', async () => {
    const gs = selected().sort((a, b) => b.date - a.date);
    await saveFile(`games-${new Date().toISOString().slice(0, 10)}.pgn`, gs.map((g) => annotatedPgn(g)).join('\n'), 'application/x-chess-pgn');
  });
  $('#selDelete').addEventListener('click', async () => {
    const gs = selected();
    if (!gs.length || !confirm(`Delete ${gs.length} selected game${gs.length === 1 ? '' : 's'} (and their analyses)?`)) return;
    for (const g of gs) { S.games.delete(g.id); sel.delete(g.id); await Store.deleteGame(g.id); }
    toast(`Deleted ${gs.length} game${gs.length === 1 ? '' : 's'}`, 'ok');
    emit('games-changed');
  });
  $('#selClear').addEventListener('click', () => { sel.clear(); renderLibrary(); });
  $('#practiceBtn').addEventListener('click', () => {
    // open the Practice tab with the same time control / period as the games shown here
    const f = S.settings.lib;
    S.settings.practice = { ...(S.settings.practice || { mode: 'fix' }), tc: f.tc === 'classical' ? 'all' : f.tc, period: f.period === '7' ? '30' : f.period };
    saveSettings();
    location.hash = '#/practice';
  });
  $('#gamesBody').addEventListener('click', async (e) => {
    const tr = e.target.closest('tr[data-id]');
    if (!tr) return;
    const id = tr.dataset.id;
    if (e.target.closest('td.ck')) {
      // checkbox (or its cell): toggle; shift-click selects a range
      const on = !sel.has(id);
      if (e.shiftKey && lastClicked && shownIds.includes(lastClicked)) {
        const [i, j] = [shownIds.indexOf(lastClicked), shownIds.indexOf(id)].sort((x, y) => x - y);
        for (const x of shownIds.slice(i, j + 1)) on ? sel.add(x) : sel.delete(x);
      } else on ? sel.add(id) : sel.delete(id);
      lastClicked = id;
      renderLibrary();
      return;
    }
    const jump = e.target.closest('[data-jump]');
    if (jump) { location.hash = `#/game/${encodeURIComponent(id)}/${jump.dataset.jump}`; return; }
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'analyze') { enqueue([id], { depth: S.settings.depth, front: true }); renderLibrary(); return; }
    location.hash = '#/game/' + encodeURIComponent(id);
  });

  // re-fit when the table's width changes (window resized, layout switched, view shown again)
  new ResizeObserver(fitSoon).observe($('#view-library .table-wrap'));
  on('games-changed', renderLibrary);
  on('account-changed', () => { sel.clear(); if (!$('#view-library').classList.contains('hidden')) renderLibrary(); });
  on('game-updated', renderLibrary);
  on('job', renderLibrary);
  on('job-progress', ({ id, p }) => {
    const cell = $(`#gamesBody tr[data-id="${CSS.escape(id)}"] .mini-progress i`);
    if (cell) cell.style.width = (p * 100).toFixed(0) + '%';
    const t = $(`#gamesBody tr[data-id="${CSS.escape(id)}"] .pending`);
    if (t) t.textContent = 'analyzing';
  });

  // drag & drop anywhere
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => { if (e.dataTransfer?.types?.includes('Files')) { dragDepth++; $('#dropHint').classList.remove('hidden'); } });
  window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $('#dropHint').classList.add('hidden'); });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    dragDepth = 0;
    $('#dropHint').classList.add('hidden');
    // a screenshot of a board opens the position reader; PGN/FEN/backup files are imported as before
    const all = [...(e.dataTransfer?.files || [])];
    const img = all.find(isImage);
    if (img) openScreenshot(img);
    const files = await Promise.all(all.filter((f) => !isImage(f)).map(async (f) => ({ name: f.name, text: await f.text() })));
    if (files.length) importFiles(files);
    else if (!img) {
      const text = e.dataTransfer.getData('text');
      if (text) importText(text).catch((err) => toast(err.message, 'err'));
    }
  });
  // paste a PGN/FEN anywhere (when not typing in a field)
  window.addEventListener('paste', (e) => {
    if (e.target.closest('input, textarea')) return;
    // an image (a screenshot of a board) on the Games or Analysis page: read the position from it
    const img = imageFromClipboard(e);
    if (img) {
      if (!$('#view-library').classList.contains('hidden') || !$('#view-analysis').classList.contains('hidden')) {
        e.preventDefault();
        openScreenshot(img);
      }
      return;
    }
    const text = e.clipboardData.getData('text');
    if (text && (/\[Event|1\.\s*\w/.test(text) || /^([rnbqkpRNBQKP1-8]+\/){7}/.test(text.trim()) || /lichess\.org\/\w{8}/.test(text))) {
      importText(text).catch((err) => toast(err.message, 'err'));
    }
  });
}
