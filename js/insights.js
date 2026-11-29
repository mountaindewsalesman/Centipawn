// Insights: the player's recurring weaknesses (with example positions), accuracy trend, and openings that cost points.
import { S, $, $$, esc, colorOf, mainPlayers, isPlayer, accColor, fmtDate, saveSettings, on, currentAccount, setAccount } from './state.js';
import { filterGames, myAcc } from './library.js';
import { resultFor } from './games.js';
import { trendChart } from './graph.js';
import { THEMES } from './themes.js';
import { jumpTo } from './practice.js';

const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const pct = (x) => (x == null ? '–' : (x * 100).toFixed(0) + '%');
const BADS = ['mistake', 'blunder', 'miss'];

export function renderInsights() {
  const root = $('#insights');
  if (!S.settings.ins) S.settings.ins = { tc: 'all', period: '90' };
  const f = S.settings.ins;
  const players = mainPlayers([...S.games.values()].filter((g) => g.analysis));
  // Insights are about one player: the account chosen at the top, or with "All accounts" the one with the most games
  const acct = currentAccount();
  const P = (acct && players.some((p) => p.name.toLowerCase() === acct.toLowerCase()) ? acct : players[0]?.name) || '';
  const all = filterGames({ tc: f.tc, period: f.period, result: 'all', color: 'all', q: '' }, { sort: false })
    .filter((g) => colorOf(g) && isPlayer(g, P));
  const an = all.filter((g) => g.analysis).sort((a, b) => a.date - b.date);

  const controls = `<div class="filters">
      <div class="seg" id="insTc">${['all', 'bullet', 'blitz', 'rapid', 'classical', 'daily'].map((t) => `<button data-v="${t}" class="${f.tc === t ? 'on' : ''}">${t === 'all' ? 'All' : t[0].toUpperCase() + t.slice(1)}</button>`).join('')}</div>
      <select id="insPeriod">${[['7', 'Last 7 days'], ['30', 'Last 30 days'], ['90', 'Last 90 days'], ['365', 'Last year'], ['0', 'All time']].map(([v, l]) => `<option value="${v}" ${f.period === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
      ${players.length ? `<label class="small muted">Player <select id="insPlayer">${players.map((p) => `<option ${p.name === P ? 'selected' : ''} value="${esc(p.name)}">${esc(p.name)} (${p.n})</option>`).join('')}</select></label>` : ''}
      <span class="muted small">${an.length} analyzed games</span>
    </div>`;

  if (!an.length) {
    root.innerHTML = controls + `<div class="ins-card"><div class="empty"><div class="empty-art">📈</div><h2>Nothing to show yet</h2>
      <p>Fetch a player's games on the Games tab and analyze them to see recurring weaknesses, trends and costly openings.</p></div></div>`;
    bindControls();
    return;
  }

  const accs = an.map(myAcc).filter((x) => x != null);
  const half = Math.floor(accs.length / 2);
  const delta = half >= 3 ? avg(accs.slice(-half)) - avg(accs.slice(0, half)) : null;
  const deltaTxt = delta == null ? '' : ` <span style="color:${delta >= 0 ? '#4ad295' : '#f0796d'}">${delta >= 0 ? '▲' : '▼'} ${Math.abs(delta).toFixed(1)}</span> <span class="muted small" style="font-weight:400">recent half vs earlier</span>`;

  root.innerHTML = controls + `
    ${weaknessCard(an)}
    <div class="ins-card"><h3>Accuracy trend <span class="ins-big" style="color:${accColor(avg(accs))}">${avg(accs)?.toFixed(1) ?? '–'}</span>${deltaTxt}</h3>
      <div id="insTrend" class="trend"></div></div>
    ${openingCard(all)}`;
  bindControls();
  requestAnimationFrame(() => {
    trendChart($('#insTrend'), an.filter((g) => myAcc(g) != null).map((g) => ({
      x: g.date, y: myAcc(g), id: g.id,
      label: `${fmtDate(g.date)} · vs ${esc(colorOf(g) === 'w' ? g.black : g.white)} · ${esc(g.timeClass)}`,
    })), { onClick: (p) => { location.hash = '#/game/' + encodeURIComponent(p.id); } });
  });
}

/** the player's top recurring mistake themes, each with its costliest example positions */
function weaknessCard(an) {
  const by = {};
  for (const g of an) {
    const me = colorOf(g);
    g.analysis.moves.forEach((r, i) => {
      if (g.moves[i].color !== me || !BADS.includes(r.cls) || !r.tags) return;
      for (const t of r.tags) {
        if (!THEMES[t] || THEMES[t].kind === 'context' || t === 'positional') continue;
        (by[t] = by[t] || []).push({ g, i, loss: r.loss || 0 });
      }
    });
  }
  const top = Object.entries(by).filter(([, xs]) => xs.length >= 2).sort((a, b) => b[1].length - a[1].length).slice(0, 5);
  if (!top.length) return '<div class="ins-card"><h3>Biggest weaknesses</h3><div class="muted small">No recurring pattern yet — analyze more games.</div></div>';
  const rows = top.map(([t, xs]) => {
    const ex = xs.slice().sort((a, b) => b.loss - a.loss).slice(0, 3).map(({ g, i }) =>
      `<a class="ins-ex" href="#/game/${encodeURIComponent(g.id)}/${i}">${fmtDate(g.date)} · move ${Math.floor(i / 2) + 1}</a>`).join('');
    return `<div class="ins-weak"><div class="ins-weak-h"><b>${THEMES[t].label}</b>
        <span class="muted small">${xs.length}× in ${new Set(xs.map((x) => x.g.id)).size} games</span>
        <button class="btn ghost small-btn" data-practice="${t}">Practice →</button></div>
      <div class="muted small">${esc(THEMES[t].tip)}</div><div class="ins-exs">${ex}</div></div>`;
  }).join('');
  return `<div class="ins-card"><h3>Biggest weaknesses <span class="muted small" style="font-weight:400">· your most frequent mistake types; click an example to see the position</span></h3>${rows}</div>`;
}

/** opening families (by colour) that lost the most points versus an even score */
function openingCard(all) {
  const ops = new Map();
  for (const g of all) {
    const name = g.analysis?.summary.opening?.name || g._op || '';
    if (!name) continue;
    const key = (colorOf(g) === 'w' ? '♔ ' : '♚ ') + name.split(':')[0];
    if (!ops.has(key)) ops.set(key, []);
    ops.get(key).push(g);
  }
  const rows = [...ops].filter(([, gs]) => gs.length >= 3).map(([k, gs]) => {
    const res = gs.map((g) => resultFor(g, colorOf(g)));
    const score = avg(res.map((r) => ({ win: 1, draw: 0.5, loss: 0 }[r] ?? 0.5)));
    return { k, n: gs.length, score, lost: gs.length * (0.5 - score), w: res.filter((r) => r === 'win').length, d: res.filter((r) => r === 'draw').length, l: res.filter((r) => r === 'loss').length,
      acc: avg(gs.map(myAcc).filter((x) => x != null)) };
  }).filter((o) => o.score < 0.5).sort((a, b) => b.lost - a.lost).slice(0, 4);
  if (!rows.length) return '';
  return `<div class="ins-card"><h3>Openings costing you points <span class="muted small" style="font-weight:400">· ♔ White, ♚ Black, 3+ games, below 50%</span></h3>
    <table class="simple"><thead><tr><th>Opening</th><th class="num">Games</th><th class="num">W/D/L</th><th class="num">Score</th><th class="num">Acc.</th></tr></thead><tbody>
    ${rows.map((o) => `<tr><td>${esc(o.k)}</td><td class="num">${o.n}</td><td class="num">${o.w}/${o.d}/${o.l}</td><td class="num" style="color:#f0796d">${pct(o.score)}</td><td class="num" style="color:${accColor(o.acc)}">${o.acc != null ? o.acc.toFixed(1) : '–'}</td></tr>`).join('')}
    </tbody></table></div>`;
}

function bindControls() {
  $('#insPlayer')?.addEventListener('change', (e) => setAccount(e.target.value));
  $$('[data-practice]').forEach((b) => b.addEventListener('click', () => {
    const t = b.dataset.practice;
    jumpTo({ players: S.settings.ins.player ? [S.settings.ins.player] : (S.settings.practice?.players || []), mode: THEMES[t].kind === 'missed' ? 'punish' : 'fix', theme: t,
      tc: S.settings.ins.tc === 'classical' ? 'all' : S.settings.ins.tc, period: S.settings.ins.period === '7' ? '30' : S.settings.ins.period });
  }));
  const f = S.settings.ins;
  $$('#insTc button').forEach((b) => b.addEventListener('click', () => { f.tc = b.dataset.v; saveSettings(); renderInsights(); }));
  $('#insPeriod')?.addEventListener('change', (e) => { f.period = e.target.value; saveSettings(); renderInsights(); });
}

export function initInsights() {
  on('game-updated', () => { if (!$('#view-insights').classList.contains('hidden')) renderInsights(); });
}
