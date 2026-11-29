// Opening trainer: where do you leave opening theory, what does it cost, and drills to fix it.
// The drill replays the opening of one of your games: you play your own moves, the app plays your opponent's,
// and at the point where you left the book you have to find a book move.
import { Chess } from '../vendor/chess.js';
import { S, $, $$, esc, colorOf, isPlayer, practiceGame, practiceSides, fmtDate, playSound, playMoveSound, saveSettings, savePracticeResult, skipDone } from './state.js';
import { filterGames } from './library.js';
import { isBook, openingAt, epd } from './openings.js';
import { evalPosition } from './review.js';
import { judgeMove } from './analyzer.js';
import { resultFor } from './games.js';
import { badgeSvg, CLASSES } from './classes.js';
import { renderComment, bindLinks, openViewer } from './lineviewer.js';
import { loadExplorer, explorerMoves } from './explorer.js';

let ctx = null;
const T = { started: false, list: [], idx: 0, cur: null, timers: [], family: 'all' };

const later = (ms, fn) => T.timers.push(setTimeout(fn, ms));
const clearTimers = () => { T.timers.forEach(clearTimeout); T.timers = []; };

/** legal moves from fen that stay in the opening book */
const band = () => S.settings.explorerBand ?? 'all';
/** popularity of a move in the opening explorer (Lichess games): { pct, n, score } or null */
function popularity(fen, uci) {
  const rows = explorerMoves(fen, band());
  const r = rows && rows.find((x) => x.uci === uci);
  if (!r) return null;
  return { pct: r.pct, n: r.n, score: ((rows.turn === 'w' ? r.w : r.l) + r.d / 2) / r.n * 100 };
}
const pctTxt = (p) => (p ? ` (${p.pct < 1 ? '<1' : p.pct.toFixed(0)}%)` : '');

/** book moves, most popular first when the explorer knows the position */
function bookByPopularity(fen) {
  const opts = bookMoves(fen);
  const rows = explorerMoves(fen, band());
  if (!rows) return opts;
  const rank = new Map(rows.map((r, i) => [r.uci, i]));
  return opts.sort((a, b) => (rank.get(a.lan) ?? 99) - (rank.get(b.lan) ?? 99));
}

export function bookMoves(fen) {
  try {
    return new Chess(fen).moves({ verbose: true }).filter((m) => isBook(m.after));
  } catch { return []; }
}

function familyOf(name) { return (name || 'Unknown opening').split(':')[0]; }

/** deepest named opening reached in the first plies of a game */
function openingName(g, upto) {
  let name = null;
  for (let i = 0; i < Math.min(upto, g.moves.length); i++) {
    const o = openingAt(g.moves[i].after);
    if (o) name = o[1];
  }
  return name;
}

/** where each of your games left the book, and who left it */
export function repertoireData(filters) {
  const games = filterGames({ tc: filters.tc, period: filters.period, result: 'all', color: 'all', has: 'any', q: '' }, { sort: false })
    .filter((g) => practiceGame(g, filters) && g.moves.length >= 4 && g.startFen === new Chess().fen());
  const rows = [];
  for (const g of games) {
    let d = 0;
    while (d < g.moves.length && isBook(g.moves[d].after)) d++;
    if (d >= g.moves.length) continue;
    const mover = g.moves[d].color;
    const r = g.analysis ? g.analysis.moves[d] : null;
    for (const me of practiceSides(g, filters)) {
      rows.push({
        g, me, d, youLeft: mover === me,
        name: openingName(g, d) || 'Unknown opening',
        moveNo: Math.floor(d / 2) + 1,
        cls: r ? r.cls : null,
        cpLoss: r ? r.cpLoss : null,
        result: resultFor(g, me),
      });
    }
  }
  return rows;
}

function summary(rows) {
  const fam = new Map();
  for (const r of rows) {
    const k = (r.me === 'w' ? '♔ ' : '♚ ') + familyOf(r.name);
    if (!fam.has(k)) fam.set(k, []);
    fam.get(k).push(r);
  }
  return [...fam].map(([k, rs]) => {
    const mine = rs.filter((r) => r.youLeft);
    const costs = mine.map((r) => r.cpLoss).filter((x) => x != null);
    return {
      key: k,
      games: rs.length,
      score: rs.reduce((s, r) => s + ({ win: 1, draw: 0.5, loss: 0 }[r.result] ?? 0.5), 0) / rs.length,
      youLeftPct: mine.length / rs.length,
      avgMove: mine.length ? mine.reduce((s, r) => s + r.moveNo, 0) / mine.length : null,
      avgCost: costs.length ? costs.reduce((a, b) => a + b, 0) / costs.length : null,
      drills: mine.length,
    };
  }).sort((a, b) => b.games - a.games);
}

// ---------------------------------------------------------------- mode interface (used by practice.js)

export const OpeningTrainer = {
  init(c) { ctx = c; },
  started: () => T.started,
  stop() { clearTimers(); T.started = false; T.cur = null; },
  start(filters) {
    clearTimers();
    T.started = true;
    loadExplorer().then(() => { if (T.cur) render(); }); // popularity data (loads in the background)
    T.filters = filters;
    T.rows = repertoireData(filters);
    T.summary = summary(T.rows);
    buildDrills();
    startDrill(0);
  },
  onMove,
  legalDests(sq) {
    const c = T.cur;
    if (!c || c.state !== 'waiting') return [];
    try { return new Chess(c.fen).moves({ square: sq, verbose: true }).map((m) => m.to); } catch { return []; }
  },
  turnColor: () => (T.cur ? T.cur.me : 'w'),
};

/** drills for the given filters: spots where the player left theory and it cost something (for the home cards) */
/** results key for a drill (the spot where the player left theory) */
export const drillKey = (r) => `opening:${r.g.id}:${r.d}:${r.me}`;

export function drillList(filters) {
  const mine = repertoireData(filters).filter((r) => r.youLeft && !skipDone(drillKey(r), filters.skip));
  const costly = mine.filter((r) => ['inaccuracy', 'mistake', 'blunder', 'miss'].includes(r.cls) || (r.cpLoss ?? 0) >= 30);
  return costly.length ? costly : mine;
}

function buildDrills() {
  // spots where *you* left the book; costly ones first, then newest
  const mine = T.rows.filter((r) => r.youLeft && !skipDone(drillKey(r), T.filters && T.filters.skip) && (T.family === 'all' || ((r.me === 'w' ? '♔ ' : '♚ ') + familyOf(r.name)) === T.family));
  // leaving theory with a perfectly good move isn't worth drilling: focus on the ones that cost something
  const costly = mine.filter((r) => ['inaccuracy', 'mistake', 'blunder', 'miss'].includes(r.cls) || (r.cpLoss ?? 0) >= 30);
  T.list = (costly.length ? costly : mine).sort((a, b) => (b.cpLoss ?? 0) - (a.cpLoss ?? 0) || b.g.date - a.g.date);
  T.idx = 0;
}

function startDrill(i) {
  clearTimers();
  T.idx = i;
  const row = T.list[i];
  const board = ctx.board;
  ctx.resetHistory();
  board.setArrows([]); board.setCircles([]); board.setBadge(null); board.setLastMove(null);
  if (!row) { T.cur = null; ctx.setPlayers(null); board.setPosition(new Chess().fen(), { animate: false }); render(); return; }
  const full = !!(S.settings.practice && S.settings.practice.fullLine);
  T.cur = { row, g: row.g, me: row.me, fen: row.g.startFen, ply: 0, mode: full ? 'replay' : 'intro', state: 'auto', tries: 0, played: [], why: null, msg: '' };
  board.setOrientation(row.me);
  ctx.setPlayers(row.g, row.me);
  board.setPosition(T.cur.fen, { animate: false });
  render();
  if (full) step();
  else playIntro();
}

/** quick mode: play the game's opening moves automatically up to the moment you left the book */
function playIntro() {
  const c = T.cur;
  const d = c.row.d;
  for (let k = 0; k < d; k++) {
    later(120 + k * 260, () => {
      if (T.cur !== c) return;
      play(c.g.moves[k].uci, false);
      if (k === d - 1) { c.mode = 'replay'; c.state = 'waiting'; render(); }
    });
  }
  if (d === 0) { c.mode = 'replay'; c.state = 'waiting'; render(); }
}

/** full-line mode: the app plays your opponent's moves until it's your turn */
function step() {
  const c = T.cur;
  if (!c) return;
  const turn = c.fen.split(' ')[1];
  if (turn === c.me) {
    if (c.mode === 'free' && !bookMoves(c.fen).length) return finish(true, 'You reached the end of known theory in this line.');
    c.state = 'waiting';
    render();
    return;
  }
  c.state = 'auto';
  render();
  let uci;
  if (c.mode === 'replay') uci = c.g.moves[c.ply].uci;
  else {
    const opts = bookMoves(c.fen);
    if (!opts.length) return finish(true, 'Your opponent is out of book — you played this line correctly.');
    // prefer a reply your opponents actually played against you, else a popular one (weighted by how often it's played)
    const seen = new Set(T.rows.flatMap((r) => r.g.moves.filter((m) => epd(m.before) === epd(c.fen)).map((m) => m.uci)));
    const rows = (explorerMoves(c.fen, band()) || []).filter((r) => r.pct >= 5 && opts.some((m) => m.lan === r.uci));
    let pick = opts.find((m) => seen.has(m.lan));
    if (!pick && rows.length) {
      let x = Math.random() * rows.reduce((s, r) => s + r.n, 0);
      const r = rows.find((r) => (x -= r.n) <= 0) || rows[0];
      pick = opts.find((m) => m.lan === r.uci);
    }
    uci = (pick || opts[0]).lan;
  }
  later(450, () => play(uci, true));
}

function play(uci, auto) {
  const c = T.cur;
  const m = new Chess(c.fen).move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
  c.played.push({ san: m.san, uci: m.lan, from: m.from, to: m.to, after: m.after, auto });
  c.fen = m.after;
  if (c.mode === 'replay' || c.mode === 'intro') c.ply++;
  ctx.board.setPosition(c.fen);
  ctx.board.setLastMove({ from: m.from, to: m.to });
  playMoveSound(m);
  if (auto) step();
}

async function onMove(from, to, promotion) {
  const c = T.cur;
  if (!c || c.state !== 'waiting') return;
  let m;
  try { m = new Chess(c.fen).move({ from, to, promotion: promotion || 'q' }); } catch { return; }
  const before = c.fen;
  const book = isBook(m.after);
  const atCritical = c.mode === 'replay' && c.ply === c.row.d;
  const gameMove = c.mode === 'replay' && !atCritical && c.g.moves[c.ply].uci === m.lan;
  ctx.board.setPosition(m.after);
  ctx.board.setLastMove({ from: m.from, to: m.to });
  ctx.board.setCircles([]);
  playMoveSound(m);
  c.why = null;
  c.msg = '';

  // the move you played in your own game (before you left the book) is always fine
  if (book && gameMove) return accept(m);

  // anything else is checked by the engine too: the opening list also names dubious sidelines
  c.state = 'checking';
  render();
  let j = null;
  try {
    const rootMoves = c.played.map((p) => p.uci);
    const [P, Q] = await Promise.all([
      evalPosition(before, c.g.startFen, rootMoves, 14),
      evalPosition(m.after, c.g.startFen, rootMoves.concat(m.lan), 14),
    ]);
    if (T.cur !== c) return;
    j = judgeMove(before, m.lan, P, Q, { userColor: c.me, noSpoiler: true });
  } catch { /* engine busy: fall back to the book check alone */ }
  const sound = !j || ['brilliant', 'great', 'best', 'excellent', 'good'].includes(j.cls);
  if (book && sound) {
    if (atCritical) {
      c.played.push({ san: m.san, uci: m.lan, from: m.from, to: m.to, after: m.after });
      c.fen = m.after;
      c.found = m.san;
      c.foundPop = popularity(before, m.lan);
      return finish(true, `${m.san} is theory.`);
    }
    if (c.mode === 'replay') c.mode = 'free'; // another good book move — keep going in theory
    return accept(m);
  }
  c.tries++;
  c.msg = book ? `${m.san} is a known line, but a dubious one.` : `${m.san} isn't a book move here.`;
  if (j) { c.why = { san: m.san, cls: j.cls, comment: j.comment }; ctx.board.setBadge({ sq: m.to, cls: j.cls }); }
  c.state = 'wrong';
  render();
  later(1300, () => {
    if (T.cur !== c) return;
    ctx.board.setPosition(c.fen);
    const last = c.played[c.played.length - 1];
    ctx.board.setLastMove(last ? { from: last.from, to: last.to } : null);
    ctx.board.setBadge(null);
    c.state = 'waiting';
    render();
  });
}

function accept(m) {
  const c = T.cur;
  c.played.push({ san: m.san, uci: m.lan, from: m.from, to: m.to, after: m.after });
  c.fen = m.after;
  if (c.mode === 'replay') c.ply++;
  return step();
}

/** how theory continues from a position: follow book moves, preferring ones that reach a named opening */
function theoryLine(fen, plies = 6) {
  const out = [];
  let f = fen;
  for (let i = 0; i < plies; i++) {
    const opts = bookByPopularity(f);
    if (!opts.length) break;
    // the most popular book move if the explorer knows the position, else one that reaches a named opening
    const pick = explorerMoves(f, band()) ? opts[0] : opts.find((m) => openingAt(m.after)) || opts[0];
    out.push(pick);
    f = pick.after;
  }
  return out;
}

function finish(ok, msg) {
  const c = T.cur;
  c.state = ok ? 'done' : 'failed';
  // remember it: solved only when found first time without hints
  savePracticeResult(drillKey(c.row), { status: ok && !c.tries && !c.hint && !c.reveal ? 'solved' : 'failed', at: Date.now() });
  c.msg = msg;
  let name = null;
  for (const p of c.played) { const o = openingAt(p.after); if (o) name = o[1]; }
  c.reached = name;
  const prevFen = c.played[c.played.length - 2]?.after || c.g.startFen;
  c.others = c.found ? bookByPopularity(prevFen).filter((m) => m.san !== c.found).map((m) => m.san + pctTxt(popularity(prevFen, m.lan))) : [];
  c.theory = theoryLine(c.fen);
  ctx.setEvalVisible(true);
  render();
}

function action(a) {
  const c = T.cur;
  if (a === 'hint' && c) {
    const opts = bookMoves(c.fen);
    c.hint = true;
    ctx.board.setCircles(opts.slice(0, 3).map((m) => ({ sq: m.from, color: '#3fae5b' })));
    render();
  } else if (a === 'show' && c) {
    c.reveal = bookByPopularity(c.fen).map((m) => m.san + pctTxt(popularity(c.fen, m.lan)));
    render();
  } else if (a === 'next') startDrill(T.idx + 1 < T.list.length ? T.idx + 1 : 0);
  else if (a === 'again') startDrill(T.idx);
  else if (a === 'analyze' && c) ctx.openAnalysis(c.g, 0, c.played.map((p) => p.uci));
  else if (a === 'theory' && c) openViewer({ fen: c.fen, ucis: c.theory.map((m) => m.lan), title: 'How theory continues', idx: 1 });
  else if (a === 'fullline') {
    S.settings.practice.fullLine = !S.settings.practice.fullLine;
    saveSettings();
    startDrill(T.idx);
  }
}

// ---------------------------------------------------------------- panel

function render() {
  const body = ctx.body();
  const c = T.cur;
  const fams = T.summary || [];
  const table = fams.length ? `<details class="rep-stats" ${c ? '' : 'open'}><summary><b>Openings</b> <span class="muted small">— where the player leaves theory (click one to drill only it)</span></summary>
    <table class="simple"><thead><tr><th>Opening</th><th class="num">Games</th><th class="num">Score</th><th class="num" title="How often the player (not the opponent) is the first to leave the book">Leaves first</th><th class="num" title="Average move number where you leave the book">Move</th><th class="num" title="Average centipawn loss of your first non-book move">Cost</th></tr></thead>
    <tbody>${fams.slice(0, 12).map((f) => `<tr class="${T.family === f.key ? 'sel' : ''}" data-fam="${esc(f.key)}" title="Drill only this opening"><td>${esc(f.key)}</td><td class="num">${f.games}</td>
      <td class="num">${(f.score * 100).toFixed(0)}%</td><td class="num">${(f.youLeftPct * 100).toFixed(0)}%</td>
      <td class="num">${f.avgMove ? f.avgMove.toFixed(1) : '–'}</td><td class="num" style="color:${f.avgCost > 60 ? '#ff8f89' : f.avgCost > 25 ? '#f0b72f' : 'inherit'}">${f.avgCost != null ? Math.round(f.avgCost) : '–'}</td></tr>`).join('')}</tbody></table>
    ${T.family !== 'all' ? '<button class="btn ghost" data-o="allfam">Show all openings</button>' : ''}</details>` : '';

  if (!c) {
    body.innerHTML = `${table}<div class="pz-empty"><h3>No opening drills here</h3><p class="muted">${T.rows && T.rows.length
      ? 'In the games matching these filters the player never left the book first — the opponents did. 🎉'
      : 'Fetch a player\'s games on the Games tab first.'}</p></div>`;
    ctx.turn().textContent = '';
    bindTable(body);
    return;
  }
  const g = c.g, row = c.row;
  const side = c.me === 'w' ? 'White' : 'Black';
  const opp = c.me === 'w' ? g.black : g.white;
  const gm = g.moves[row.d];
  const moveLabel = `${row.moveNo}${c.me === 'w' ? '.' : '...'}`;
  const name = esc(c.me === 'w' ? g.white : g.black);
  ctx.turn().innerHTML = `<span class="pc ${c.me}"></span><span>You're playing <b>${name}</b> (${side}) · opening drill</span>`;
  const atCritical = c.mode === 'replay' && c.ply === row.d;
  const nBook = atCritical ? bookMoves(c.fen).length : 0;
  const line = c.played.length ? `<div class="var-line">${esc(c.played.map((p, i) => (i % 2 === 0 ? `${i / 2 + 1}.` : '') + p.san).join(' '))}</div>` : '';
  const cost = row.cpLoss != null && row.cpLoss >= 10 ? ` (cost about ${(row.cpLoss / 100).toFixed(1)} pawns)` : '';
  const gameRef = `${name}'s game vs ${esc(opp)} on ${fmtDate(g.date)}`;

  let head, prompt;
  if (c.state === 'done') {
    head = `✓ ${esc(c.msg)}`;
    prompt = '';
  } else if (c.mode === 'intro' || c.state === 'auto' && !atCritical) {
    head = c.mode === 'intro' ? 'Replaying the opening…' : 'Your opponent is moving…';
    prompt = c.mode === 'intro' ? `These are the opening moves of ${gameRef}. Watch — you'll take over at the moment you left theory.` : '';
  } else if (atCritical) {
    head = `Your move: find a book move for ${side}`;
    prompt = `In ${gameRef}, ${name} played <b>${moveLabel}${esc(gm.san)}</b>${row.cls && CLASSES[row.cls] ? ` ${badgeSvg(row.cls, 15)}` : ''} here and left opening theory${cost}. There ${nBook === 1 ? 'is <b>1</b> book move' : `are <b>${nBook}</b> book moves`} in this position — play one.`;
  } else {
    // full-line mode, before the critical moment
    const next = c.mode === 'replay' ? g.moves[c.ply] : null;
    head = `Your move (${side})`;
    prompt = c.mode === 'replay'
      ? `Play the opening of ${gameRef} — the app plays ${esc(opp)}. ${next ? `In the game ${name} played <b>${esc(next.san)}</b> here.` : ''} You'll be tested on move ${row.moveNo}, where ${name} left theory.`
      : 'You chose a different book move — keep playing theory until the line ends.';
  }

  let status = '';
  if (c.state === 'checking') status = '<div class="muted small">Checking your move…</div>';
  else if ((c.state === 'wrong' || c.state === 'waiting') && c.msg) {
    status = `<div class="result-bad">✕ ${esc(c.msg)}</div>${c.why ? `<div class="pz-why wrong-why"><div class="lv-cls">${badgeSvg(c.why.cls, 18)}<b style="color:${CLASSES[c.why.cls].color}">What the engine thinks of ${esc(c.why.san)}</b></div><div class="coach-text">${renderComment(c.why.comment.replace(/^.*?\.\s/, ''), esc)}</div></div>` : ''}`;
  } else if (c.state === 'done') {
    const theory = c.theory && c.theory.length ? (() => {
      const [, turn, , , , full] = c.fen.split(' ');
      let n = +full, w = turn === 'w';
      return c.theory.map((m, i) => { const t = (w ? `${n}.` : i === 0 ? `${n}...` : '') + m.san; if (!w) n++; w = !w; return t; }).join(' ');
    })() : '';
    status = `${c.reached ? `<div class="coach-text">Opening: <b>${esc(c.reached)}</b></div>` : ''}
      ${c.foundPop ? `<div class="coach-text">On Lichess, players chose <b>${esc(c.found)}</b> in ${c.foundPop.pct < 1 ? 'under 1' : c.foundPop.pct.toFixed(0)}% of games from here (${c.foundPop.n.toLocaleString()} games) and scored ${c.foundPop.score.toFixed(0)}% with it.</div>` : ''}
      ${c.found && gm ? `<div class="coach-text">In the game ${name} played <b>${esc(gm.san)}</b> instead.</div>` : ''}
      ${c.others && c.others.length ? `<div class="coach-text">Other book moves here: ${esc(c.others.join(', '))}</div>` : ''}
      ${theory ? `<div class="coach-text">Theory continues: <b>${esc(theory)}</b></div>` : ''}`;
  }
  if (c.reveal && c.state !== 'done') status += `<div class="coach-text">Book moves here: <b>${esc(c.reveal.join(', '))}</b> <span class="muted small">(some sidelines may still be dubious)</span></div>`;
  const waiting = ['waiting', 'wrong'].includes(c.state);
  const fullOn = !!(S.settings.practice && S.settings.practice.fullLine);
  body.innerHTML = `<div class="pz-count"><span>Drill <b>${T.idx + 1}</b> of ${T.list.length}</span><label class="small muted pz-toggle"><input type="checkbox" data-o="fullline" ${fullOn ? 'checked' : ''}> Play my moves myself</label></div>
    ${ctx.playersHeader(g, c.me)}
    <div class="pz-title ${c.state === 'done' ? 'ok' : ''}">${head}</div>
    ${prompt ? `<div class="pz-prompt">${prompt}</div>` : ''}${line}
    <div class="pz-status">${status}</div>
    <div class="pz-actions">
      ${waiting ? '<button class="btn" data-o="hint">Hint</button><button class="btn" data-o="show">Show book moves</button><button class="btn ghost" data-o="next">Skip ▶</button>' : ''}
      ${c.state === 'done' ? `<button class="btn primary" data-o="next">Next drill ▶</button><button class="btn" data-o="again">Again</button>${c.theory && c.theory.length ? '<button class="btn ghost" data-o="theory">Theory on mini board</button>' : ''}` : ''}
      <span class="spacer"></span>
      <button class="btn ghost" data-o="analyze" title="Open the whole game in the Analysis tab, with this line as a variation">Open in Analysis ↗</button>
    </div>
    ${table}`;
  $$('[data-o]', body).forEach((b) => b.addEventListener(b.tagName === 'INPUT' ? 'change' : 'click', () => (b.dataset.o === 'allfam' ? pickFamily('all') : action(b.dataset.o))));
  bindTable(body);
  bindLinks(body);
}

function bindTable(body) {
  $$('tr[data-fam]', body).forEach((tr) => tr.addEventListener('click', () => pickFamily(tr.dataset.fam)));
  const all = $('[data-o="allfam"]', body);
  if (all) all.onclick = () => pickFamily('all');
}

function pickFamily(f) {
  T.family = f;
  buildDrills();
  startDrill(0);
}
