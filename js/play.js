// Play tab: games against Maia-3 bots (human-like, any rating 500–2900, several playstyles), with an optional
// clock, optional live Stockfish analysis while you play, and one click to review the finished game.
import { Chess } from '../vendor/chess.js';
import { S, $, $$, esc, toast, myNames, isMe, saveSettings, playSound, playMoveSound } from './state.js';
import { Board } from './board.js';
import { capturedBy } from './review.js';
import { addGames } from './library.js';
import { enqueue } from './jobs.js';
import { gameFromPgn } from './games.js';
import { fromEngine, winW, formatEval } from './evals.js';
import { sanLine, numberedLine } from './coach.js';
import { maiaMove, maiaHistory, warmMaia, MAIA_STYLES, CC_MIN, CC_MAX, maiaElo, ccBlitzOf, ccFromMaia, poolOf, clockPenalty } from './maia.js';

const TCS = [
  ['none', 'No clock'], ['1+0', '1+0'], ['3+0', '3+0'], ['3+2', '3+2'], ['5+0', '5+0'],
  ['10+0', '10+0'], ['15+10', '15+10'], ['30+0', '30+0'],
];
const QUICK = [400, 800, 1200, 1600, 2000, 2400];
const DEFAULTS = { elo: 1200, style: 'natural', color: 'w', tc: '5+0', live: false, instant: false, scale: 'cc' };

let board = null;
const G = { phase: 'setup', token: 0, timer: null, view: null, premoves: [] };
/** the Play settings (one object, filled in with defaults) */
function opts() {
  const o = S.settings.play || (S.settings.play = {});
  if (o.scale !== 'cc') { o.elo = DEFAULTS.elo; o.scale = 'cc'; } // older versions stored Lichess ratings
  for (const k in DEFAULTS) if (!(k in o)) o[k] = DEFAULTS[k];
  return o;
}

// ---------------------------------------------------------------- init

export function initPlay() {
  board = new Board($('#playBoard'), {
    onMove: onUserMove,
    legalDests: (sq) => {
      if (G.phase !== 'playing' || G.view != null) return [];
      if (G.chess.turn() !== G.me) return premoveDests(sq); // Maia is thinking: premove
      if (G.busy) return [];
      try { return G.chess.moves({ square: sq, verbose: true }).map((m) => m.to); } catch { return []; }
    },
    turnColor: () => G.me || 'w',
  });
  $$('#view-play [data-ph]').forEach((b) => b.addEventListener('click', () => nav(b.dataset.ph)));
  // right-click on the board cancels a premove
  $('#playBoard').addEventListener('contextmenu', () => { if (G.premoves && G.premoves.length) clearPremoves(); });
  document.addEventListener('keydown', (e) => {
    if ($('#view-play').classList.contains('hidden')) return;
    if (e.target.closest && e.target.closest('input, textarea, select, dialog')) return;
    if (G.premoves && G.premoves.length) {
      // with premoves queued: ← takes back the last one, Esc clears them all (like chess.com)
      if (e.key === 'Escape') { e.preventDefault(); clearPremoves(); return; }
      if (e.key === 'ArrowLeft') { e.preventDefault(); undoPremove(); return; }
    }
    const map = { ArrowLeft: 'prev', ArrowRight: 'next', ArrowUp: 'start', ArrowDown: 'end', f: 'flip', F: 'flip' };
    if (!map[e.key]) return;
    e.preventDefault();
    nav(map[e.key]);
  });
}

export function showPlay() {
  warmMaia(); // load the model in the background
  if (G.phase === 'setup') { board.setPosition(new Chess().fen(), { animate: false }); renderBars(); }
  render();
}

// ---------------------------------------------------------------- game flow

function parseTc(tc) {
  if (!tc || tc === 'none') return null;
  const [m, i] = tc.split('+').map(Number);
  return { base: m * 60000, inc: i * 1000 };
}

function newGame() {
  const o = opts();
  stopClock();
  G.token++;
  G.chess = new Chess();
  G.startFen = G.chess.fen();
  G.me = o.color === 'random' ? (Math.random() < 0.5 ? 'w' : 'b') : o.color;
  G.bot = { elo: o.elo, style: o.style, instant: !!o.instant }; // elo: chess.com rapid
  G.tc = parseTc(o.tc);
  G.clock = G.tc ? { w: G.tc.base, b: G.tc.base } : null;
  G.moves = []; // { san, uci, from, to, before, after, color, captured, clock }
  G.view = null;
  G.result = null; G.why = null;
  G.busy = false;
  G.botValue = null;
  G.startedAt = Date.now();
  G.premoves = []; board.setPremove(null);
  board.noAnim = poolOf(G.tc) === 'bullet'; // no sliding pieces in bullet
  G.phase = 'playing';
  board.setOrientation(G.me);
  board.setPosition(G.startFen, { animate: false });
  board.setLastMove(null); board.setCheck(null); board.setArrows([]);
  board.setInteractive(true);
  render();
  startClock();
  if (G.chess.turn() !== G.me) botTurn();
}

const fenNow = () => G.chess.fen();
const ucis = () => G.moves.map((m) => m.uci);

function applyMove(m, { animate = true } = {}) {
  const before = fenNow();
  const r = G.chess.move(m);
  const mv = { san: r.san, uci: r.lan, from: r.from, to: r.to, before, after: r.after, color: r.color, captured: r.captured || null, piece: r.piece };
  if (G.clock) {
    G.clock[r.color] += G.moves.length >= 2 ? G.tc.inc : 0; // increment once the clocks are running
    mv.clock = G.clock[r.color] / 1000;
  }
  G.moves.push(mv);
  G.view = null;
  board.setPosition(r.after, { animate });
  board.setLastMove({ from: r.from, to: r.to });
  board.setCheck(G.chess.inCheck() ? kingSquare(G.chess.turn()) : null);
  board.setInteractive(true);
  playMoveSound(mv);
  G.lastTick = performance.now();
  if (checkOver()) return mv;
  render();
  return mv;
}

function kingSquare(color) {
  for (const row of G.chess.board()) for (const x of row) if (x && x.type === 'k' && x.color === color) return x.square;
  return null;
}

// ---------------------------------------------------------------- premoves
// Like chess.com: you can queue any number of moves while Maia thinks. The board shows your pieces where the queued
// moves put them, and each new premove starts from there. After each Maia move the next premove is played at once if
// it's legal; if it isn't, the whole chain is cancelled.

/** the board with your queued premoves applied (ignoring legality), as a chess.js position with you to move */
function premoveBoard() {
  const f = fenNow().split(' ');
  f[1] = G.me; f[3] = '-';
  let c;
  try { c = new Chess(f.join(' '), { skipValidation: true }); } catch { return null; }
  for (const pm of G.premoves) {
    const p = c.get(pm.from);
    if (!p) break;
    c.remove(pm.from);
    // castling: bring the rook along
    if (p.type === 'k' && Math.abs(pm.to.charCodeAt(0) - pm.from.charCodeAt(0)) === 2) {
      const r = pm.from[1], [rf, rt] = pm.to[0] === 'g' ? ['h', 'f'] : ['a', 'd'];
      const rook = c.get(rf + r);
      if (rook) { c.remove(rf + r); c.put(rook, rt + r); }
    }
    const promo = p.type === 'p' && (pm.to[1] === '8' || pm.to[1] === '1');
    c.put(promo ? { type: pm.promotion || 'q', color: p.color } : p, pm.to);
  }
  return c;
}
const previewFen = () => { const c = premoveBoard(); return c ? c.fen() : fenNow(); };

/** squares a piece could premove to (from the preview board): its moves as if it were your turn, plus pawn captures that may appear */
function premoveDests(sq) {
  const c = premoveBoard();
  const p = c && c.get(sq);
  if (!p || p.color !== G.me) return [];
  let out = [];
  try { out = new Chess(c.fen(), { skipValidation: true }).moves({ square: sq, verbose: true }).map((m) => m.to); } catch { /* odd position */ }
  if (p.type === 'p') {
    const dir = G.me === 'w' ? 1 : -1, file = sq.charCodeAt(0), rank = +sq[1] + dir;
    for (const df of [-1, 1]) {
      const t = String.fromCharCode(file + df) + rank;
      if (rank >= 1 && rank <= 8 && file + df >= 97 && file + df <= 104 && !out.includes(t)) out.push(t);
    }
  }
  return out;
}

/** show the queued premoves: pieces on their premoved squares, the squares tinted */
function showPremoves() {
  board.setPremove(G.premoves.length ? G.premoves : null);
  board.setPosition(G.premoves.length ? previewFen() : fenNow(), { animate: false }); // premoves never animate
}

function addPremove(pm) {
  G.premoves.push(pm);
  showPremoves();
  render();
}
/** take back the most recent premove */
function undoPremove() {
  if (!G.premoves.length) return;
  G.premoves.pop();
  showPremoves();
  render();
}

function clearPremoves() {
  if (!G.premoves || !G.premoves.length) return;
  G.premoves = [];
  board.setPremove(null);
  board.setPosition(fenNow(), { animate: false });
  render();
}

/** after Maia's move: play the next queued premove if it's legal now, otherwise drop the chain */
function runPremove() {
  if (!G.premoves.length) return false;
  if (G.phase !== 'playing' || G.chess.turn() !== G.me) { clearPremoves(); return false; }
  const pm = G.premoves.shift();
  const legal = G.chess.moves({ verbose: true }).find((m) => m.from === pm.from && m.to === pm.to);
  if (!legal) { G.premoves = []; board.setPremove(null); board.setPosition(fenNow(), { animate: false }); render(); return false; }
  applyMove({ from: pm.from, to: pm.to, promotion: legal.promotion ? pm.promotion || 'q' : undefined }, { animate: false });
  if (G.phase !== 'playing') { G.premoves = []; board.setPremove(null); return true; }
  showPremoves(); // the rest of the chain (or none: clears the red squares)
  botTurn();
  return true;
}

async function onUserMove(from, to, promotion) {
  if (G.phase === 'playing' && G.view == null && G.chess.turn() !== G.me) { addPremove({ from, to, promotion }); return; }
  if (G.phase !== 'playing' || G.chess.turn() !== G.me || G.view != null || G.busy) { render(); return; }
  try { applyMove({ from, to, promotion: promotion || 'q' }); } catch { board.setPosition(fenNow()); return; }
  if (G.phase === 'playing') botTurn();
}

/** Maia's move, with a human-ish thinking time (from its clock when there is one) */
async function botTurn() {
  const token = ++G.token;
  G.busy = true;
  render();
  const started = performance.now();
  const n = G.moves.length;
  let think;
  if (G.bot.instant) think = 0; // moves as soon as Maia has picked one
  else if (G.clock) {
    const left = G.clock[G.chess.turn()];
    think = Math.min(left / 30 + G.tc.inc * 0.7, 12000) * (0.45 + Math.random() * 1.1);
    if (n < 8) think = Math.min(think, 600 + Math.random() * 900); // openings go fast
    think = Math.max(250, Math.min(think, left * 0.25));
  } else think = 350 + Math.random() * 700;
  let res;
  try {
    // the same "person" plays weaker in faster time controls (their Lichess blitz/bullet rating is lower than
    // their rapid one) and weaker again when their own clock runs low
    // (the clock penalty comes from chess.com data, so it's applied on the chess.com scale before converting)
    const pool = poolOf(G.tc);
    const base = maiaElo(G.bot.elo, pool);
    const effCc = Math.max(100, G.bot.elo - clockPenalty(G.clock ? G.clock[G.chess.turn()] / 1000 : null));
    const elo = maiaElo(effCc, pool);
    G.botElo = Math.round(elo);
    res = await maiaMove({ fen: fenNow(), history: maiaHistory(G.startFen, ucis()), elo, oppElo: base, style: G.bot.style });
  } catch (e) {
    if (token !== G.token) return;
    G.busy = false;
    toast('Maia could not move: ' + e.message, 'err');
    render();
    return;
  }
  const wait = think - (performance.now() - started);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  if (token !== G.token || G.phase !== 'playing') return;
  G.busy = false;
  G.botValue = res.value; // from Maia's side
  applyMove({ from: res.move.slice(0, 2), to: res.move.slice(2, 4), promotion: res.move[4] });
  runPremove();
}

function checkOver() {
  const c = G.chess;
  if (!c.isGameOver()) return false;
  if (c.isCheckmate()) return finish(c.turn() === 'w' ? '0-1' : '1-0', 'checkmate');
  return finish('1/2-1/2', c.isStalemate() ? 'stalemate' : c.isInsufficientMaterial() ? 'insufficient material'
    : c.isThreefoldRepetition() ? 'threefold repetition' : c.isDrawByFiftyMoves() ? 'the 50-move rule' : 'a draw');
}

function finish(result, why) {
  G.token++;
  G.premoves = []; board.setPremove(null);
  G.busy = false;
  G.phase = 'over';
  G.result = result;
  G.why = why;
  stopClock();
  board.setInteractive(false);
  playSound('capture');
  render();
  return true;
}

function resign() { if (G.phase === 'playing') finish(G.me === 'w' ? '0-1' : '1-0', 'resignation'); }

function offerDraw() {
  if (G.phase !== 'playing') return;
  // Maia takes the draw when it doesn't think it's better (its own win/draw/loss estimate)
  const v = G.botValue;
  if (G.moves.length >= 20 && v && v.win < 0.35 && v.draw + v.loss > 0.6) finish('1/2-1/2', 'agreement');
  else toast(G.moves.length < 20 ? 'Maia wants to play on — it is too early for a draw' : 'Maia declines the draw');
}

function takeBack() {
  if (G.phase !== 'playing' || G.clock) return;
  G.token++;
  G.busy = false;
  G.premoves = []; board.setPremove(null);
  // back to your last move
  while (G.moves.length) {
    const m = G.moves.pop();
    G.chess.undo();
    if (m.color === G.me) break;
  }
  const last = G.moves[G.moves.length - 1];
  G.view = null;
  board.setPosition(fenNow());
  board.setLastMove(last ? { from: last.from, to: last.to } : null);
  board.setCheck(G.chess.inCheck() ? kingSquare(G.chess.turn()) : null);
  if (G.chess.turn() !== G.me) botTurn(); else render();
}

// ---------------------------------------------------------------- clock

function startClock() {
  stopClock();
  if (!G.clock) return;
  G.lastTick = performance.now();
  G.timer = setInterval(tick, 100);
}
function stopClock() { if (G.timer) clearInterval(G.timer); G.timer = null; }

function tick() {
  const now = performance.now();
  const dt = now - G.lastTick;
  G.lastTick = now;
  if (G.phase !== 'playing' || G.moves.length < 2) { renderClocks(); return; } // clocks start after the first move each
  const side = G.chess.turn();
  G.clock[side] = Math.max(0, G.clock[side] - dt);
  if (G.clock[side] <= 0) {
    // out of time: a loss, unless the other side can't possibly mate
    const other = side === 'w' ? 'b' : 'w';
    const theirs = G.chess.board().flat().filter((x) => x && x.color === other && x.type !== 'k');
    const canMate = theirs.some((x) => 'pqr'.includes(x.type)) || theirs.length >= 2;
    finish(canMate ? (side === 'w' ? '0-1' : '1-0') : '1/2-1/2', canMate ? 'time' : 'timeout vs insufficient material');
    return;
  }
  renderClocks();
}

const fmtMs = (ms) => {
  const s = ms / 1000;
  if (s < 10) return `0:0${s.toFixed(1)}`;
  const m = Math.floor(s / 60), r = Math.floor(s % 60);
  return `${m}:${String(r).padStart(2, '0')}`;
};

function renderClocks() {
  if (!G.clock) return;
  for (const col of ['w', 'b']) {
    const el = $(`#view-play .pl-clock[data-c="${col}"]`);
    if (!el) continue;
    el.textContent = fmtMs(G.clock[col]);
    el.classList.toggle('active', G.phase === 'playing' && G.chess.turn() === col && G.moves.length >= 2);
    el.classList.toggle('low', G.clock[col] < 20000);
  }
}

// ---------------------------------------------------------------- browsing moves (← →)

function nav(what) {
  if (what === 'flip') { board.flip(); renderBars(); return; }
  if (what === 'prev' && G.view == null && G.premoves.length) { undoPremove(); return; } // ◀ takes back a premove first
  if (!G.moves || !G.moves.length) return;
  const last = G.moves.length;
  let v = G.view ?? last;
  if (what === 'prev') v = Math.max(0, v - 1);
  else if (what === 'next') v = Math.min(last, v + 1);
  else if (what === 'start') v = 0;
  else if (what === 'end') v = last;
  G.view = v === last ? null : v;
  const m = v > 0 ? G.moves[v - 1] : null;
  if (G.view == null && G.premoves.length) showPremoves(); // back at the live position: show the queued premoves again
  else board.setPosition(v > 0 ? m.after : G.startFen);
  board.setLastMove(m ? { from: m.from, to: m.to } : null);
  board.setInteractive(G.view == null && G.phase === 'playing');
  if (m && (what === 'next' || what === 'end')) playMoveSound(m);
  render();
}

const shownFen = () => (G.view != null ? (G.view > 0 ? G.moves[G.view - 1].after : G.startFen) : fenNow());

// ---------------------------------------------------------------- live analysis

let liveFor = null;
function updateLive() {
  const on = !!opts().live && G.phase !== 'setup';
  $('#playEval').classList.toggle('hidden', !on);
  $('#playLine').classList.toggle('hidden', !on);
  if (!on) { if (liveFor) { S.live.stop(); liveFor = null; } board.setArrows([]); return; }
  const fen = shownFen();
  if (liveFor === fen) return;
  liveFor = fen;
  $('#playLine').innerHTML = '<span class="muted">Stockfish is thinking…</span>';
  S.live.start(fen, {
    multipv: 1, depth: 20,
    onInfo: (lines, depth) => {
      if (liveFor !== fen || !lines[0]) return;
      const e = fromEngine(lines[0], fen.split(' ')[1]);
      const w = winW(e);
      const bar = $('#playEval');
      const flipped = board.orientation === 'b';
      bar.classList.toggle('flipped', flipped);
      const decided = e.mate !== undefined;
      $('.evalbar-fill', bar).style.height = (decided ? (w >= 50 ? 100 : 0) : 5 + w * 0.9) + '%';
      const lab = $('.evalbar-label', bar);
      lab.textContent = formatEval(e, { short: true }).replace('+', '');
      lab.className = 'evalbar-label ' + ((w >= 50) !== flipped ? 'bottom' : 'top');
      lab.style.color = w >= 50 ? '#333' : '#eee';
      const sans = sanLine(fen, lines[0].pv, 6);
      $('#playLine').innerHTML = `Stockfish <b>${formatEval(e)}</b> <span class="muted">depth ${depth}</span> · ${esc(numberedLine(fen, sans))}`;
      const b = lines[0].pv[0];
      board.setArrows(b ? [{ from: b.slice(0, 2), to: b.slice(2, 4), color: 'rgba(79,156,255,1)', opacity: 0.55 }] : []);
    },
  }).catch(() => {});
}

// ---------------------------------------------------------------- review the game

function gamePgn() {
  const c = new Chess();
  const you = [...myNames()][0] ? (S.settings.names.split(',')[0] || '').trim() : 'You';
  const bot = botName();
  const white = G.me === 'w' ? you : bot, black = G.me === 'w' ? bot : you;
  const d = new Date(G.startedAt);
  c.setHeader('Event', `Game vs ${bot}`);
  c.setHeader('Site', 'Chess Analyzer');
  c.setHeader('Date', `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`);
  c.setHeader('White', white);
  c.setHeader('Black', black);
  // the bot's chess.com rating in this game's time control
  const pool = poolOf(G.tc);
  c.setHeader(G.me === 'w' ? 'BlackElo' : 'WhiteElo', String(pool === 'rapid' ? G.bot.elo : ccBlitzOf(G.bot.elo)));
  c.setHeader('TimeControl', G.tc ? `${G.tc.base / 1000}+${G.tc.inc / 1000}` : '-');
  c.setHeader('Result', G.result || '*');
  c.setHeader('Termination', resultText());
  for (const m of G.moves) {
    c.move(m.uci.length > 4 ? { from: m.from, to: m.to, promotion: m.uci[4] } : { from: m.from, to: m.to });
    if (m.clock != null) {
      const s = m.clock, h = Math.floor(s / 3600), mi = Math.floor((s % 3600) / 60), se = (s % 60).toFixed(1);
      c.setComment(`[%clk ${h}:${String(mi).padStart(2, '0')}:${se.padStart(4, '0')}]`);
    }
  }
  return c.pgn();
}

async function analyzeGame() {
  if (!G.moves.length) return;
  const g = gameFromPgn(gamePgn(), { source: 'maia', date: G.startedAt });
  g.userColor = G.me;
  await addGames([g]);
  enqueue([g.id], { depth: S.settings.depth, front: true });
  location.hash = '#/game/' + encodeURIComponent(g.id);
}

// ---------------------------------------------------------------- rendering

const botName = () => `Maia ${G.bot ? G.bot.elo : opts().elo}${G.bot && G.bot.style !== 'natural' ? ` (${MAIA_STYLES[G.bot.style].label})` : ''}`;

function resultText() {
  if (!G.result) return '';
  if (G.result === '1/2-1/2') return `Draw by ${G.why}`;
  const youWon = (G.result === '1-0') === (G.me === 'w');
  const how = G.why === 'time' ? 'on time' : `by ${G.why}`;
  return youWon ? `You won ${how}` : `Maia won ${how}`;
}

function renderBars() {
  const o = opts();
  const me = G.phase === 'setup' ? (o.color === 'b' ? 'b' : 'w') : G.me;
  const you = [...myNames()][0] ? (S.settings.names.split(',')[0] || '').trim() : 'You';
  const bar = (col) => {
    const isYou = col === me;
    const name = isYou ? you : botName();
    const clock = G.phase !== 'setup' && G.clock ? `<span class="pl-clock" data-c="${col}"></span>` : '';
    return `<span class="pc ${col}"></span><span class="pz-bar-name ${isYou ? 'me' : ''}">${esc(name)}</span>${isYou && isMe(name) ? '<span class="you">(you)</span>' : ''}
<span class="caps" data-caps="${col}"></span>${clock}`;
  };
  const bottom = board.orientation;
  $('#playBottom').innerHTML = bar(bottom);
  $('#playTop').innerHTML = bar(bottom === 'w' ? 'b' : 'w');
  renderMaterial();
  renderClocks();
}

function renderMaterial() {
  const fen = G.phase === 'setup' ? new Chess().fen() : shownFen();
  const { caps, diff } = capturedBy(fen, G.startFen || fen);
  for (const col of ['w', 'b']) {
    const el = $(`#view-play .caps[data-caps="${col}"]`);
    if (!el) continue;
    const d = col === 'w' ? diff : -diff;
    el.innerHTML = caps[col].map((p) => `<svg viewBox="0 0 40 40"><use href="assets/pieces.svg#${p}"></use></svg>`).join('') + (d > 0 ? `<span>+${d}</span>` : '');
  }
}

function render() {
  renderBars();
  const panel = $('#playPanel');
  const nav = $('#playNavInfo');
  if (nav) nav.textContent = G.view != null ? `Viewing move ${G.view} of ${G.moves.length} — press → to come back` : '';
  if (G.phase === 'setup') {
    const o = opts();
    const me = o.color === 'b' ? 'b' : 'w';
    if (board.orientation !== me) { board.setOrientation(me); renderBars(); }
    panel.innerHTML = setupHtml(); bindSetup(panel); updateLive(); return;
  }
  const o = opts();
  const yourTurn = G.phase === 'playing' && G.chess.turn() === G.me;
  let status;
  if (G.phase === 'over') {
    const youWon = G.result !== '1/2-1/2' && (G.result === '1-0') === (G.me === 'w');
    status = `<div class="pl-result ${G.result === '1/2-1/2' ? 'draw' : youWon ? 'win' : 'loss'}">${esc(resultText())}</div>`;
  } else status = `<div class="pl-status">${G.busy ? `<span class="pl-dots">${esc(botName())} is thinking</span>` : yourTurn ? '<b>Your move</b>' : ''}${G.premoves && G.premoves.length ? ` <span class="pl-pre">${G.premoves.length === 1 ? 'Premove' : `${G.premoves.length} premoves`} <b>${esc(G.premoves.map((p) => p.from + '→' + p.to).join(', '))}</b> <span class="muted small">— ← undoes the last one, right-click or Esc cancels all</span></span>` : ''}</div>`;
  const rows = [];
  for (let i = 0; i < G.moves.length; i += 2) {
    const n = i / 2 + 1, a = G.moves[i], b = G.moves[i + 1];
    const cell = (m, k) => (m ? `<span class="pl-m ${G.view === k + 1 || (G.view == null && k === G.moves.length - 1) ? 'cur' : ''}" data-k="${k + 1}">${esc(m.san)}</span>` : '<span></span>');
    rows.push(`<span class="pl-n">${n}.</span>${cell(a, i)}${cell(b, i + 1)}`);
  }
  panel.innerHTML = `<div class="pl-head">
      <div><b>${esc(botName())}</b> <span class="muted small">· ${esc(G.tc ? TCS.find(([k]) => k === o.tc)?.[1] || '' : 'no clock')} · you are ${G.me === 'w' ? 'White' : 'Black'}</span></div>
      <label class="pz-toggle small"><input type="checkbox" data-pl="live" ${o.live ? 'checked' : ''}> Engine analysis</label>
    </div>
    ${status}
    <div class="pl-moves">${rows.join('') || '<span class="muted small pl-empty">No moves yet.</span>'}</div>
    <div class="pz-actions">
      ${G.phase === 'playing' ? `${!G.clock ? '<button class="btn" data-pl="takeback" title="Take back your last move">Take back</button>' : ''}<button class="btn" data-pl="draw">Offer draw</button><button class="btn ghost" data-pl="resign">Resign</button>` : ''}
      ${G.phase === 'over' ? `<button class="btn primary" data-pl="analyze" ${G.moves.length ? '' : 'disabled'}>Analyze this game</button><button class="btn" data-pl="rematch">Rematch</button><button class="btn ghost" data-pl="setup">New opponent</button>` : ''}
    </div>
    <div class="muted small pl-note">Maia plays like a person rated ${G.bot.elo} in chess.com rapid${poolOf(G.tc) !== 'rapid' ? ` — in ${poolOf(G.tc)} it plays like that same person would, i.e. weaker` : ''}, and it gets worse when its clock runs low${G.botElo && poolOf(G.tc) !== 'rapid' || G.botElo && G.clock ? ` — right now it's playing like a chess.com ${ccFromMaia(G.botElo)} rapid player` : ''}. It runs on your computer.</div>`;
  $$('[data-pl]', panel).forEach((el) => el.addEventListener(el.tagName === 'INPUT' ? 'change' : 'click', () => {
    const a = el.dataset.pl;
    if (a === 'live') { opts().live = el.checked; saveSettings(); liveFor = null; updateLive(); }
    else if (a === 'takeback') takeBack();
    else if (a === 'draw') offerDraw();
    else if (a === 'resign') { if (confirm('Resign this game?')) resign(); }
    else if (a === 'analyze') analyzeGame();
    else if (a === 'rematch') newGame();
    else if (a === 'setup') { G.phase = 'setup'; board.setInteractive(true); render(); }
  }));
  $$('.pl-m', panel).forEach((el) => el.addEventListener('click', () => { G.view = +el.dataset.k; nav('goto'); }));
  const list = $('.pl-moves', panel);
  if (list && G.view == null) list.scrollTop = list.scrollHeight;
  updateLive();
}

/** what the chosen rating means in the chosen time control */
function eloNote(o) {
  const pool = poolOf(parseTc(o.tc));
  const blitz = ccBlitzOf(o.elo);
  return pool === 'rapid'
    ? `Plays like a typical chess.com ${o.elo} rapid player (about ${blitz} in blitz).`
    : `In ${pool} it plays like that same person would: weaker than in rapid (they'd typically be about ${blitz} on chess.com blitz), and worse again as its clock runs low${pool === 'bullet' ? ' — which in bullet is most of the game' : ''}.`;
}

function setupHtml() {
  const o = opts();
  return `<div class="pl-setup">
    <h3>Play Maia</h3>
    <p class="muted small">Maia-3 is a neural network trained on millions of human games. It plays like a person at the rating you choose — including the kind of mistakes people make at that level — and runs entirely on your computer.</p>
    <div class="pl-field"><div class="pl-label">Rating <b id="plEloV">${o.elo}</b> <span class="muted small">chess.com rapid</span></div>
      <input type="range" id="plElo" min="${CC_MIN}" max="${CC_MAX}" step="50" value="${o.elo}">
      <div class="pl-quick">${QUICK.map((q) => `<button class="btn ghost small-btn ${q === o.elo ? 'on' : ''}" data-q="${q}">${q}</button>`).join('')}</div>
      <div class="muted small" id="plEloNote">${eloNote(o)}</div></div>
    <div class="pl-field"><div class="pl-label">Style</div>
      <div class="seg" id="plStyle">${Object.entries(MAIA_STYLES).map(([k, v]) => `<button data-v="${k}" class="${k === o.style ? 'on' : ''}">${v.label}</button>`).join('')}</div>
      <div class="muted small">${esc(MAIA_STYLES[o.style].desc)}</div></div>
    <div class="pl-field"><div class="pl-label">You play</div>
      <div class="seg" id="plColor">${[['w', 'White'], ['random', 'Random'], ['b', 'Black']].map(([k, l]) => `<button data-v="${k}" class="${k === o.color ? 'on' : ''}">${l}</button>`).join('')}</div></div>
    <div class="pl-field"><div class="pl-label">Time control</div>
      <div class="seg pl-tcs" id="plTc">${TCS.map(([k, l]) => `<button data-v="${k}" class="${k === o.tc ? 'on' : ''}">${l}</button>`).join('')}</div></div>
    <div class="pl-field"><label class="pz-toggle"><input type="checkbox" id="plInstant" ${o.instant ? 'checked' : ''}> Bot moves instantly</label>
      <div class="muted small">Off: Maia takes human-like time to think (using its clock when there is one). On: it replies right away.</div></div>
    <div class="pl-field"><label class="pz-toggle"><input type="checkbox" id="plLive" ${o.live ? 'checked' : ''}> Show Stockfish analysis while playing</label>
      <div class="muted small">Eval bar, best line and an arrow. You can switch it on or off during the game.</div></div>
    <button class="btn primary big" id="plStart">Play</button>
  </div>`;
}

function bindSetup(panel) {
  // read the settings when clicked: they can be reloaded (e.g. from the disk copy) after this panel was drawn
  const save = () => { saveSettings(); render(); };
  $('#plElo', panel).addEventListener('input', (e) => { opts().elo = +e.target.value; $('#plEloV', panel).textContent = e.target.value; $('#plEloNote', panel).innerHTML = eloNote(opts()); renderBars(); });
  $('#plElo', panel).addEventListener('change', save);
  $$('[data-q]', panel).forEach((b) => b.addEventListener('click', () => { opts().elo = +b.dataset.q; save(); }));
  for (const [id, key] of [['plStyle', 'style'], ['plColor', 'color'], ['plTc', 'tc']]) {
    $('#' + id, panel).addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; opts()[key] = b.dataset.v; save(); });
  }
  $('#plLive', panel).addEventListener('change', (e) => { opts().live = e.target.checked; saveSettings(); });
  $('#plInstant', panel).addEventListener('change', (e) => { opts().instant = e.target.checked; saveSettings(); });
  $('#plStart', panel).addEventListener('click', newGame);
}
