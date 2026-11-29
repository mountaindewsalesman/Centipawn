// Insights across analyzed games: trends, time controls, colours, phases, openings, time pressure.
import { S, $, $$, esc, colorOf, mainPlayers, isPlayer, accColor, fmtDate, saveSettings, on, currentAccount, setAccount } from './state.js';
import { filterGames, myAcc } from './library.js';
import { resultFor } from './games.js';
import { trendChart } from './graph.js';
import { CLASSES } from './classes.js';
import { THEMES } from './themes.js';
import { jumpTo } from './practice.js';

const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const pct = (x) => (x == null ? '–' : (x * 100).toFixed(0) + '%');

export function renderInsights() {
  const root = $('#insights');
  if (!S.settings.ins) S.settings.ins = { tc: 'all', period: '90' };
  const f = S.settings.ins;
  const players = mainPlayers([...S.games.values()].filter((g) => g.analysis));
  // the account chosen at the top (Insights are about one player: with "All accounts", the one with the most games)
  const acct = currentAccount();
  const P = (acct && players.some((p) => p.name.toLowerCase() === acct.toLowerCase()) ? acct : players[0]?.name) || '';
  const all = filterGames({ tc: f.tc, period: f.period, result: 'all', color: 'all', q: '' }, { sort: false })
    .filter((g) => colorOf(g) && isPlayer(g, P));
  const who = P ? esc(P) : 'the player';
  const an = all.filter((g) => g.analysis).sort((a, b) => a.date - b.date);

  const controls = `<div class="filters">
      <div class="seg" id="insTc">${['all', 'bullet', 'blitz', 'rapid', 'classical', 'daily'].map((t) => `<button data-v="${t}" class="${f.tc === t ? 'on' : ''}">${t === 'all' ? 'All' : t[0].toUpperCase() + t.slice(1)}</button>`).join('')}</div>
      <select id="insPeriod">${[['7', 'Last 7 days'], ['30', 'Last 30 days'], ['90', 'Last 90 days'], ['365', 'Last year'], ['0', 'All time']].map(([v, l]) => `<option value="${v}" ${f.period === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
      ${players.length ? `<label class="small muted">Player <select id="insPlayer">${players.map((p) => `<option ${p.name === P ? 'selected' : ''} value="${esc(p.name)}">${esc(p.name)} (${p.n})</option>`).join('')}</select></label>` : ''}
      <span class="muted small">${an.length} analyzed of ${all.length} games by ${who}</span>
    </div>`;

  if (!an.length) {
    root.innerHTML = controls + `<div class="ins-card"><div class="empty"><div class="empty-art">📈</div><h2>Nothing to show yet</h2>
      <p>Fetch a player's games on the Games tab and analyze them. Insights compare that player's accuracy across time controls, colours, openings and game phases.</p></div></div>`;
    bindControls();
    return;
  }

  // headline tiles
  let w = 0, d = 0, l = 0;
  for (const g of all) { const r = resultFor(g, colorOf(g)); if (r === 'win') w++; else if (r === 'draw') d++; else if (r === 'loss') l++; }
  const accs = an.map(myAcc).filter((x) => x != null);
  const elos = an.map((g) => g.analysis.summary[colorOf(g)].estElo).filter(Boolean);
  const accWins = an.filter((g) => resultFor(g, colorOf(g)) === 'win').map(myAcc).filter((x) => x != null);
  const accLoss = an.filter((g) => resultFor(g, colorOf(g)) === 'loss').map(myAcc).filter((x) => x != null);
  const perGame = (k) => avg(an.map((g) => g.analysis.summary[colorOf(g)].counts[k] || 0));

  // by time class / colour
  const groupRows = (keyFn, labels) => {
    const groups = new Map();
    for (const g of all) { const k = keyFn(g); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(g); }
    return [...groups].sort((a, b) => b[1].length - a[1].length).map(([k, gs]) => {
      const score = avg(gs.map((g) => ({ win: 1, draw: 0.5, loss: 0 }[resultFor(g, colorOf(g))] ?? 0.5)));
      const a = avg(gs.filter((g) => g.analysis).map(myAcc).filter((x) => x != null));
      return `<tr><td>${esc(labels ? labels[k] || k : k)}</td><td class="num">${gs.length}</td><td class="num">${pct(score)}</td>
        <td><div class="hbar"><div class="track"><i style="width:${a ?? 0}%;background:${accColor(a)}"></i></div><b>${a != null ? a.toFixed(1) : '–'}</b></div></td></tr>`;
    }).join('');
  };

  // phases
  const phaseAvg = (p) => avg(an.map((g) => g.analysis.summary[colorOf(g)].phases[p]).filter((x) => x != null));
  const phases = [['opening', 'Opening'], ['middlegame', 'Middlegame'], ['endgame', 'Endgame']].map(([k, label]) => ({ k, label, v: phaseAvg(k) }));
  const weakest = phases.filter((p) => p.v != null).sort((a, b) => a.v - b.v)[0];

  // openings (as each colour)
  const ops = new Map();
  for (const g of all) {
    const name = g.analysis?.summary.opening?.name || g._op || '';
    if (!name) continue;
    const family = name.split(':')[0];
    const key = (colorOf(g) === 'w' ? '♔ ' : '♚ ') + family;
    if (!ops.has(key)) ops.set(key, []);
    ops.get(key).push(g);
  }
  const opRows = [...ops].filter(([, gs]) => gs.length >= 2).sort((a, b) => b[1].length - a[1].length).slice(0, 12).map(([k, gs]) => {
    const score = avg(gs.map((g) => ({ win: 1, draw: 0.5, loss: 0 }[resultFor(g, colorOf(g))] ?? 0.5)));
    const a = avg(gs.filter((g) => g.analysis).map(myAcc).filter((x) => x != null));
    return `<tr><td>${esc(k)}</td><td class="num">${gs.length}</td><td class="num" style="color:${score >= 0.55 ? '#9fd36b' : score < 0.45 ? '#f0796d' : 'inherit'}">${pct(score)}</td><td class="num" style="color:${accColor(a)}">${a != null ? a.toFixed(1) : '–'}</td></tr>`;
  }).join('');

  // time pressure: blunder rate with low clock vs otherwise
  let lowN = 0, lowB = 0, hiN = 0, hiB = 0, fastN = 0, fastB = 0;
  for (const g of an) {
    const me = colorOf(g);
    const base = +((g.timeControl || '').split('+')[0]) || 0;
    if (!base || g.timeControl.includes('/')) continue;
    g.moves.forEach((m, i) => {
      if (m.color !== me || m.clock == null) return;
      const r = g.analysis.moves[i];
      if (['book', 'forced'].includes(r.cls)) return;
      const bad = ['mistake', 'blunder', 'miss'].includes(r.cls);
      const before = m.clock + (r.timeSpent || 0);
      if (before < base * 0.1) { lowN++; if (bad) lowB++; } else { hiN++; if (bad) hiB++; }
      if (r.timeSpent != null && r.timeSpent < 2 && before >= base * 0.1) { fastN++; if (bad) fastB++; }
    });
  }

  root.innerHTML = controls + `
    <div class="lib-stats">
      <div class="stat"><div class="k">Avg. accuracy</div><div class="v" style="color:${accColor(avg(accs))}">${avg(accs)?.toFixed(1) ?? '–'}</div></div>
      <div class="stat"><div class="k">Avg. est. Elo</div><div class="v">${elos.length ? Math.round(avg(elos) / 10) * 10 : '–'}</div></div>
      <div class="stat"><div class="k">Score</div><div class="v">${pct((w + d / 2) / Math.max(1, w + d + l))} <small>${w}W ${d}D ${l}L</small></div></div>
      <div class="stat"><div class="k">Accuracy in wins / losses</div><div class="v">${avg(accWins)?.toFixed(0) ?? '–'}<small> / </small>${avg(accLoss)?.toFixed(0) ?? '–'}</div></div>
      <div class="stat"><div class="k">${CLASSES.blunder.label}s · misses / game</div><div class="v">${perGame('blunder')?.toFixed(1)}<small> · </small>${perGame('miss')?.toFixed(1)}</div></div>
      <div class="stat"><div class="k">Brilliant + great / game</div><div class="v">${(perGame('brilliant') + perGame('great')).toFixed(2)}</div></div>
    </div>
    ${weaknessCard(an, who)}
    <div class="ins-card"><h3>Accuracy over time <span class="muted small" style="font-weight:400">· dots are games, line is the rolling average — click a dot to open the game</span></h3><div id="insTrend" class="trend"></div></div>
    <div class="ins-grid">
      <div class="ins-card"><h3>By time control</h3><table class="simple"><thead><tr><th>Type</th><th class="num">Games</th><th class="num">Score</th><th>Accuracy</th></tr></thead><tbody>${groupRows((g) => g.timeClass)}</tbody></table></div>
      <div class="ins-card"><h3>By colour</h3><table class="simple"><thead><tr><th>Colour</th><th class="num">Games</th><th class="num">Score</th><th>Accuracy</th></tr></thead><tbody>${groupRows((g) => colorOf(g), { w: 'White', b: 'Black' })}</tbody></table></div>
      <div class="ins-card"><h3>By game phase</h3>
        ${phases.map((p) => `<div class="hbar" style="margin:8px 0"><span style="width:96px">${p.label}</span><div class="track"><i style="width:${p.v ?? 0}%;background:${accColor(p.v)}"></i></div><b>${p.v != null ? p.v.toFixed(1) : '–'}</b></div>`).join('')}
        ${weakest ? `<div class="hint" style="margin-top:10px">${who}'s weakest phase is the <b>${weakest.label.toLowerCase()}</b>. ${weakest.k === 'endgame' ? 'Practising basic endgames (king activity, rook endings) pays off quickly.' : weakest.k === 'opening' ? 'Reviewing the first 10 moves of the most-played openings would help.' : 'Most mistakes happen in tactical middlegames — the Fix mistakes puzzles in the Practice tab target exactly those.'}</div>` : ''}
      </div>
      <div class="ins-card"><h3>Time pressure</h3>
        <table class="simple"><tbody>
          <tr><td>Mistake rate with &lt;10% of the clock left</td><td class="num"><b>${lowN ? pct(lowB / lowN) : '–'}</b> <span class="muted small">${lowN} moves</span></td></tr>
          <tr><td>Mistake rate otherwise</td><td class="num"><b>${hiN ? pct(hiB / hiN) : '–'}</b> <span class="muted small">${hiN} moves</span></td></tr>
          <tr><td>Mistake rate on moves played in under 2s</td><td class="num"><b>${fastN ? pct(fastB / fastN) : '–'}</b> <span class="muted small">${fastN} moves</span></td></tr>
        </tbody></table>
        ${lowN >= 10 && hiN && lowB / lowN > 1.5 * (hiB / hiN) ? `<div class="hint" style="margin-top:10px">${who} makes far more mistakes when low on time — budgeting time earlier in the game could save points.</div>` : ''}
      </div>
      <div class="ins-card"><h3>Openings <span class="muted small" style="font-weight:400">· ♔ as White, ♚ as Black, 2+ games</span></h3>
        ${opRows ? `<table class="simple"><thead><tr><th>Opening</th><th class="num">Games</th><th class="num">Score</th><th class="num">Acc.</th></tr></thead><tbody>${opRows}</tbody></table>` : '<div class="muted small">Play a few more games to see opening stats.</div>'}
      </div>
    </div>`;
  bindControls();
  requestAnimationFrame(() => {
    trendChart($('#insTrend'), an.filter((g) => myAcc(g) != null).map((g) => ({
      x: g.date, y: myAcc(g), id: g.id,
      label: `${fmtDate(g.date)} · vs ${esc(colorOf(g) === 'w' ? g.black : g.white)} · ${esc(g.timeClass)}`,
    })), { onClick: (p) => { location.hash = '#/game/' + encodeURIComponent(p.id); } });
  });
}

function weaknessCard(an, who) {
  const BADS = ['mistake', 'blunder', 'miss'];
  const mine = {}, theirs = {};
  for (const g of an) {
    const me = colorOf(g);
    g.analysis.moves.forEach((r, i) => {
      if (!BADS.includes(r.cls) || !r.tags) return;
      const bucket = g.moves[i].color === me ? mine : theirs;
      for (const t of r.tags) bucket[t] = (bucket[t] || 0) + 1;
    });
  }
  const per10 = (n) => (n || 0) / an.length * 10;
  const keys = Object.keys(THEMES).filter((t) => mine[t] || theirs[t]).sort((a, b) => (mine[b] || 0) - (mine[a] || 0));
  if (!keys.length) return '';
  const max = Math.max(...keys.map((t) => Math.max(per10(mine[t]), per10(theirs[t]))), 0.1);
  // the biggest problem relative to their opponents (ignore the catch-all and context tags)
  const worst = keys.filter((t) => !['positional', 'time-trouble'].includes(t) && (mine[t] || 0) >= 2)
    .sort((a, b) => ((mine[b] || 0) - (theirs[b] || 0)) - ((mine[a] || 0) - (theirs[a] || 0)))[0];
  return `<div class="ins-card"><h3>Weakness profile <span class="muted small" style="font-weight:400">· why ${who}'s mistakes, blunders and misses happened, per 10 games — compared with their opponents in the same games</span></h3>
    ${worst ? `<div class="hint" style="margin-bottom:10px"><b>Biggest gap: ${THEMES[worst].label.toLowerCase()}</b> (${per10(mine[worst]).toFixed(1)} vs their opponents' ${per10(theirs[worst]).toFixed(1)} per 10 games). ${THEMES[worst].tip}</div>` : ''}
    <table class="simple weak"><thead><tr><th>Theme</th><th>${who}</th><th>Opponents</th><th></th></tr></thead><tbody>
    ${keys.map((t) => `<tr><td title="${esc(THEMES[t].tip)}">${THEMES[t].label}</td>
      <td><div class="hbar"><div class="track"><i style="width:${per10(mine[t]) / max * 100}%;background:#ff8f89"></i></div><b>${per10(mine[t]).toFixed(1)}</b></div></td>
      <td><div class="hbar"><div class="track"><i style="width:${per10(theirs[t]) / max * 100}%;background:#6f798d"></i></div><b>${per10(theirs[t]).toFixed(1)}</b></div></td>
      <td>${THEMES[t].kind !== 'context' && mine[t] ? `<button class="btn ghost small-btn" data-practice="${t}">Practice →</button>` : ''}</td></tr>`).join('')}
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
