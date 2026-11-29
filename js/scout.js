// Scout: analyze another player's recent games — most-played openings with results, typical weaknesses, and a short game plan.
import { S, $, $$, esc, toast, saveSettings } from './state.js';
import { fetchChessCom, fetchLichess, apiFetch } from './games.js';
import { analyzeGame } from './analyzer.js';
import { Store } from './storage.js';
import { THEMES } from './themes.js';

const SC = { running: false, cancel: false, report: null, games: [], target: null };

const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const pct = (x) => (x == null ? '–' : `${Math.round(x * 100)}%`);
const resultOf = (g) => {
  const c = g.scoutColor;
  if (g.result === '1/2-1/2') return 'draw';
  if (g.result === '1-0') return c === 'w' ? 'win' : 'loss';
  if (g.result === '0-1') return c === 'b' ? 'win' : 'loss';
  return null;
};
const scoreOf = (gs) => avg(gs.map((g) => ({ win: 1, draw: 0.5, loss: 0 }[resultOf(g)] ?? 0.5)));

export function initScout() {
  const f = S.settings.scout || (S.settings.scout = { site: 'chess.com', user: '', n: '30', tc: 'all' });
  $('#scUser').value = f.user || '';
  syncSegs();
  $$('#view-scout .seg[data-skey]').forEach((seg) => seg.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    f[seg.dataset.skey] = b.dataset.v;
    saveSettings();
    syncSegs();
  }));
  $('#scForm').addEventListener('submit', (e) => { e.preventDefault(); run(); });
  $('#scStop').addEventListener('click', () => { SC.cancel = true; S.pool.cancelAll(); });
}

function syncSegs() {
  const f = S.settings.scout;
  $$('#view-scout .seg[data-skey]').forEach((seg) => $$('button', seg).forEach((b) => b.classList.toggle('on', b.dataset.v === String(f[seg.dataset.skey]))));
}

export async function showScout() {
  if (!SC.report && S.settings.scout.user) {
    const cached = await Store.get(cacheKey(S.settings.scout.site, S.settings.scout.user));
    if (cached && cached.games && cached.games.length) { SC.games = cached.games; SC.target = cached.target; render(); return; }
  }
  render();
}

const cacheKey = (site, user) => `scout:${site}:${user.toLowerCase()}`;

async function run() {
  if (SC.running) return;
  const f = S.settings.scout;
  const user = $('#scUser').value.trim();
  if (!user) { toast('Enter a username to scout'); return; }
  f.user = user;
  saveSettings();
  SC.running = true;
  SC.cancel = false;
  const status = (t, p) => {
    $('#scStatus').classList.remove('hidden');
    $('#scStatusText').textContent = t;
    $('#scBar').style.width = `${Math.round((p || 0) * 100)}%`;
  };
  try {
    status('Fetching games…', 0);
    // the most recent games however long ago (a lapsed account still gets scouted); 60 more than needed for the filters
    const fetched = f.site === 'lichess' ? await fetchLichess(user, 3650, (m) => status(m, 0))
      : await fetchChessCom(user, 3650, (m) => status(m, 0), { limit: +f.n + 60, timeClass: f.tc });
    let games = fetched.filter((g) => g.userColor && (f.tc === 'all' || g.timeClass === f.tc) && g.moves.length >= 10)
      .sort((a, b) => b.date - a.date).slice(0, +f.n);
    if (!games.length) throw new Error(`No ${f.tc === 'all' ? '' : f.tc + ' '}games found for ${f.site} user ${user}.`);
    // reuse earlier analyses of the same games
    const cached = (await Store.get(cacheKey(f.site, user))) || { games: [] };
    const old = new Map(cached.games.map((g) => [g.id, g]));
    for (const g of games) {
      g.scoutColor = g.userColor;
      g.userColor = null; // explanations should talk about "White/Black", not "you"
      g.source = g.source + '-scout';
      const prev = old.get(g.id);
      if (prev && prev.analysis) g.analysis = prev.analysis;
    }
    SC.target = { user, site: f.site };
    SC.games = games;
    render();
    const todo = games.filter((g) => !g.analysis);
    for (let i = 0; i < todo.length; i++) {
      if (SC.cancel) break;
      status(`Analyzing game ${i + 1} of ${todo.length}…`, i / todo.length);
      try {
        todo[i].analysis = await analyzeGame(todo[i], S.pool, {
          depth: Math.min(12, S.settings.batchDepth),
          onProgress: (p) => status(`Analyzing game ${i + 1} of ${todo.length}…`, (i + p) / todo.length),
        });
      } catch (e) { if (e.message !== 'cancelled') console.error(e); }
      if ((i + 1) % 3 === 0 || i === todo.length - 1) { render(); await Store.set(cacheKey(f.site, user), { target: SC.target, games: SC.games }); }
    }
    await Store.set(cacheKey(f.site, user), { target: SC.target, games: SC.games });
    status(SC.cancel ? 'Stopped — the report uses the games analyzed so far.' : `Done — ${games.filter((g) => g.analysis).length} games analyzed.`, 1);
  } catch (e) {
    toast(e.message || String(e), 'err');
    status(e.message || String(e), 0); // keep the reason on screen, not just in a toast
  } finally {
    SC.running = false;
    render();
  }
}

// ---------------------------------------------------------------- report
// Every number is compared with the player's opponents in the same games: chess.com/lichess pair people of similar
// rating, so their opponents are "players at their level", measured with the same engine and settings.
// Differences are paired per game and only called out when they're unlikely to be noise.

const PHASE = { opening: 'opening', middlegame: 'middlegame', endgame: 'endgame' };
const BAD = ['mistake', 'blunder', 'miss'];
const opp = (c) => (c === 'w' ? 'b' : 'w');
const side = (g, c) => (g.analysis && g.analysis.summary && g.analysis.summary[c]) || null;
const fmtPct = (v) => `${Math.round(v * 100)}%`;
const fmt1 = (v) => v.toFixed(1);
const fmt2 = (v) => v.toFixed(2);

function clockShare(g, c, moveNo) {
  const base = +((g.timeControl || '').split('+')[0]) || 0;
  if (!base || (g.timeControl || '').includes('/')) return null;
  const m = g.moves[(moveNo - 1) * 2 + (c === 'w' ? 0 : 1)];
  return m && m.clock != null ? Math.min(1.5, m.clock / base) : null;
}

function firstError(g, c) {
  const i = g.analysis.moves.findIndex((r, j) => g.moves[j].color === c && BAD.includes(r.cls));
  return i < 0 ? null : Math.floor(i / 2) + 1;
}

function themeCount(g, c, t) {
  let n = 0;
  g.analysis.moves.forEach((r, j) => { if (g.moves[j].color === c && BAD.includes(r.cls) && (r.tags || []).includes(t)) n++; });
  return n;
}

/** metric definitions: get(game, colour) → number | null; higher = better for that player? */
function metricDefs(an) {
  const defs = [
    { key: 'acc', label: 'Accuracy', unit: '%', fmt: fmt1, higher: true, min: 1.5, get: (g, c) => side(g, c)?.accuracy ?? null,
      weak: 'Less accurate than players at their level', strong: 'More accurate than players at their level' },
    ...Object.keys(PHASE).map((ph) => ({
      key: 'ph_' + ph, label: `Accuracy in the ${ph}`, unit: '%', fmt: fmt1, higher: true, min: 2.5, get: (g, c) => side(g, c)?.phases?.[ph] ?? null,
      weak: `Weaker in the ${ph}`, strong: `Strong in the ${ph}` })),
    { key: 'blunders', label: 'Blunders per game', fmt: fmt2, higher: false, min: 0.15, get: (g, c) => side(g, c)?.counts?.blunder || 0,
      weak: 'Blunders more often', strong: 'Rarely blunders' },
    { key: 'errors', label: 'Mistakes + blunders per game', fmt: fmt2, higher: false, min: 0.25, get: (g, c) => { const k = side(g, c)?.counts || {}; return (k.mistake || 0) + (k.blunder || 0) + (k.miss || 0); },
      weak: 'Makes more mistakes', strong: 'Makes fewer mistakes' },
    { key: 'firstErr', label: 'First serious mistake (move no.)', fmt: (v) => String(Math.round(v)), higher: true, min: 3, get: firstError,
      weak: 'Goes wrong early', strong: 'Stays solid for a long time' },
    { key: 'clock25', label: 'Clock left at move 25 (share of start)', fmt: fmtPct, higher: true, min: 0.08, get: (g, c) => clockShare(g, c, 25),
      weak: 'Spends a lot of time early', strong: 'Keeps time in hand' },
  ];
  // mistake themes that actually occur in these games
  const totals = {};
  for (const g of an) g.analysis.moves.forEach((r) => { if (BAD.includes(r.cls)) for (const t of r.tags || []) totals[t] = (totals[t] || 0) + 1; });
  for (const [t, n] of Object.entries(totals)) {
    if (n < 3 || !THEMES[t] || t === 'positional' || t === 'time-trouble') continue;
    const lab = THEMES[t].label;
    defs.push({ key: 't_' + t, label: `${lab} (per game)`, fmt: fmt2, higher: false, min: 0.1, get: (g, c) => themeCount(g, c, t),
      weak: `${lab} more than usual`, strong: `${lab} less than usual`, theme: t });
  }
  return defs;
}

/** paired comparison over games where both sides have a value */
function compare(def, an) {
  const diffs = [], them = [], peers = [];
  for (const g of an) {
    const c = g.scoutColor;
    const a = def.get(g, c), b = def.get(g, opp(c));
    if (a == null || b == null || Number.isNaN(a) || Number.isNaN(b)) continue;
    them.push(a); peers.push(b); diffs.push(a - b);
  }
  const n = diffs.length;
  if (n < 3) return null;
  const mean = (xs) => xs.reduce((x, y) => x + y, 0) / xs.length;
  const d = mean(diffs);
  const sd = Math.sqrt(diffs.reduce((x, y) => x + (y - d) ** 2, 0) / Math.max(1, n - 1));
  const z = sd > 0 ? d / (sd / Math.sqrt(n)) : 0;
  const better = def.higher ? d > 0 : d < 0;
  const notable = Math.abs(z) >= 1.6 && Math.abs(d) >= def.min;
  const leaning = !notable && Math.abs(z) >= 1.1 && Math.abs(d) >= def.min;
  return { def, n, them: mean(them), peer: mean(peers), d, z, better, notable, leaning };
}

/** proportion comparison (e.g. error rate with little time left), two-proportion z */
function compareProp(label, a, an, b, bn, higher, min, weak, strong, key) {
  if (an < 15 || bn < 15) return null;
  const p1 = a / an, p2 = b / bn, p = (a + b) / (an + bn);
  const se = Math.sqrt(p * (1 - p) * (1 / an + 1 / bn)) || 1;
  const d = p1 - p2, z = d / se;
  const better = higher ? d > 0 : d < 0;
  const notable = Math.abs(z) >= 1.6 && Math.abs(d) >= min;
  const leaning = !notable && Math.abs(z) >= 1.1 && Math.abs(d) >= min;
  return { def: { key, label, fmt: fmtPct, weak, strong }, n: an, them: p1, peer: p2, d, z, better, notable, leaning };
}

function analyze(games) {
  const an = games.filter((g) => g.analysis && g.scoutColor);
  const R = { n: games.length, an: an.length };
  R.wdl = { win: 0, draw: 0, loss: 0 };
  for (const g of games) { const r = resultOf(g); if (r) R.wdl[r]++; }
  R.score = scoreOf(games);
  const elo = (g, c) => (c === 'w' ? g.whiteElo : g.blackElo);
  R.peerRating = avg(games.map((g) => elo(g, opp(g.scoutColor))).filter(Boolean));
  R.ownRating = avg(games.map((g) => elo(g, g.scoutColor)).filter(Boolean));

  R.rows = metricDefs(an).map((def) => compare(def, an)).filter(Boolean);

  // error rate with <10% of the clock left
  const low = { w: [0, 0], p: [0, 0] };
  for (const g of an) {
    const base = +((g.timeControl || '').split('+')[0]) || 0;
    if (!base || g.timeControl.includes('/')) continue;
    g.moves.forEach((m, i) => {
      const r = g.analysis.moves[i];
      if (m.clock == null || ['book', 'forced'].includes(r.cls)) return;
      if (m.clock + (r.timeSpent || 0) >= base * 0.1) return;
      const b = m.color === g.scoutColor ? low.w : low.p;
      b[1]++; if (BAD.includes(r.cls)) b[0]++;
    });
  }
  const lc = compareProp('Error rate with <10% of the clock left', low.w[0], low.w[1], low.p[0], low.p[1], false, 0.04,
    'Cracks under time pressure', 'Stays accurate in time trouble', 'lowclock');
  if (lc) R.rows.push(lc);
  // losing on time
  let lost = 0, won = 0;
  for (const g of games) {
    const t = (g.termination || '').toLowerCase();
    if (!/time/.test(t) || /insufficient/.test(t)) continue;
    if (resultOf(g) === 'loss') lost++; else if (resultOf(g) === 'win') won++;
  }
  const lt = compareProp('Games lost on time', lost, games.length, won, games.length, false, 0.08, 'Loses on time a lot', 'Rarely runs out of time', 'flag');
  if (lt) R.rows.push(lt);

  const weak = R.rows.filter((r) => (r.notable || r.leaning) && !r.better).sort((x, y) => Math.abs(y.z) - Math.abs(x.z));
  const strong = R.rows.filter((r) => (r.notable || r.leaning) && r.better).sort((x, y) => Math.abs(y.z) - Math.abs(x.z));
  R.weak = weak.slice(0, 4);
  R.strong = strong.slice(0, 4);

  // most-played opening families per colour, with results
  const fam = (g) => ((g.analysis && g.analysis.summary.opening && g.analysis.summary.opening.name) || g.headers.Opening || 'Unknown').split(':')[0];
  const famStats = (gs) => {
    const m = new Map();
    for (const g of gs) { const k = fam(g); if (!m.has(k)) m.set(k, []); m.get(k).push(g); }
    return [...m].map(([name, xs]) => {
      const rs = xs.map(resultOf);
      return { name, n: xs.length, w: rs.filter((r) => r === 'win').length, d: rs.filter((r) => r === 'draw').length, l: rs.filter((r) => r === 'loss').length, score: scoreOf(xs) };
    }).sort((a, b) => b.n - a.n).slice(0, 4);
  };
  R.white = famStats(games.filter((g) => g.scoutColor === 'w'));
  R.black = famStats(games.filter((g) => g.scoutColor === 'b'));
  return R;
}

/** plain advice from the comparison */
function gamePlan(R) {
  const plan = [];
  const has = (rows, key) => rows.find((r) => r.def.key === key);
  const w = R.weak, st = R.strong;
  if (has(w, 'ph_endgame')) plan.push('Trade pieces and steer toward endgames — that\'s where they are weakest.');
  if (has(w, 'ph_opening')) plan.push('Pick a sharp or less common opening and test them early.');
  if (has(w, 'ph_middlegame')) plan.push('Keep pieces on and the middlegame complicated.');
  if (has(w, 'clock25') || has(w, 'flag') || has(w, 'lowclock')) plan.push('Play quickly and keep the game going — they run short of time and make errors there.');
  if (has(w, 't_hung-piece') || has(w, 't_ignored-threat') || has(w, 'blunders')) plan.push('Keep making threats: they often miss what is attacked.');
  const tac = w.find((r) => r.def.theme && r.def.theme.startsWith('allowed-'));
  if (tac) plan.push(`Look for ${THEMES[tac.def.theme].label.replace(/^Allowed /, '').replace(/^a /, '')} chances — they allow them more than usual.`);
  if (w.find((r) => r.def.theme && r.def.theme.startsWith('missed-'))) plan.push('Complications favour you: they miss more tactics than their peers.');
  if (has(w, 'firstErr')) plan.push(`Put pressure on early — their first big mistake usually comes around move ${Math.round(has(w, 'firstErr').them)}.`);
  if (has(st, 'ph_endgame')) plan.push('Avoid simplifying into an endgame — they convert well there.');
  if (has(st, 'clock25')) plan.push('They play fast: don\'t let yourself fall behind on the clock.');
  if (has(st, 'ph_opening')) plan.push('Don\'t expect easy gains from the opening — they know their lines.');
  return [...new Set(plan)].slice(0, 4);
}

function render() {
  const out = $('#scReport');
  const games = SC.games || [];
  if (!games.length) {
    out.innerHTML = `<div class="ins-card"><div class="empty"><div class="empty-art">🔍</div><h2>Scout an opponent</h2>
      <p>Enter a chess.com or lichess username to see their favourite openings, typical weaknesses and how to play against them.</p></div></div>`;
    return;
  }
  const R = analyze(games);
  const plan = gamePlan(R);
  const t = SC.target || {};
  const openCol = (title, fams) => `<div><b>${title}</b>${fams.length ? `<table class="simple"><tbody>${fams.map((o) =>
    `<tr><td>${esc(o.name)}</td><td class="num">${o.n}</td><td class="num muted">${o.w}/${o.d}/${o.l}</td><td class="num" style="color:${o.score >= 0.6 ? '#f5c46b' : o.score <= 0.4 ? '#5fe0a6' : 'inherit'}">${fmtPct(o.score)}</td></tr>`).join('')}</tbody></table>` : '<div class="muted small">No games</div>'}</div>`;

  out.innerHTML = `
    <div class="muted small">${esc(t.user || '')} · ${R.an} of ${R.n} games analyzed · scored ${fmtPct(R.score || 0)} (${R.wdl.win}W ${R.wdl.draw}D ${R.wdl.loss}L)${R.an < 8 ? ' · few games analyzed so far, conclusions are tentative' : ''}</div>
    <div class="ins-card"><h3>Openings <span class="muted small" style="font-weight:400">· games, W/D/L, their score</span></h3>
      <div class="sc-open">${openCol('As White', R.white)}${openCol('As Black', R.black)}</div></div>
    <div class="ins-grid">
      <div class="ins-card"><h3>Tendencies</h3>${R.weak.length ? `<ul class="sc-list warn">${R.weak.map((r) => `<li>${esc(r.def.weak)}</li>`).join('')}</ul>` : '<div class="muted small">Nothing clearly worse than players at their level.</div>'}
        ${R.strong.length ? `<ul class="sc-list good">${R.strong.map((r) => `<li>${esc(r.def.strong)}</li>`).join('')}</ul>` : ''}</div>
      <div class="ins-card"><h3>How to play them</h3>${plan.length ? `<ol class="sc-plan">${plan.map((x) => `<li>${esc(x)}</li>`).join('')}</ol>` : '<div class="muted small">No clear edge found — play your normal game.</div>'}</div>
    </div>`;
}
