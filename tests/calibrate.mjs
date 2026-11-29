#!/usr/bin/env node
// Calibration against real chess.com games, through the public API only (api.chess.com/pub — no login, no private
// endpoints). The API gives each reviewed game's overall accuracies, not per-move labels, so this compares
// accuracies and reports our label counts per game (for eyeballing Brilliant / Great frequency).
//
//   node tests/calibrate.mjs --users gothamchess,hikaru --month 2026/10 --n 24 [--depth 14] [--list] [--root DIR]
//
// --root DIR runs another checkout's classifier (e.g. the previous commit) on the same engine data for comparison.
// Games and engine results are cached under tests/.cache/ (not committed). Behind an HTTPS proxy, run with
// NODE_USE_ENV_PROXY=1 (Node 22.21+) so fetch() uses it.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { NodePool, patchFileFetch } from './node-engine.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (f, d) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : d; };
const users = opt('--users', 'gothamchess,hikaru').split(',');
const month = opt('--month', '2026/10');
const N = +opt('--n', 24);
const depth = +opt('--depth', 14);
const timeClass = opt('--time-class', 'blitz');
const root = resolve(opt('--root', join(HERE, '..')));
const CACHE = join(HERE, '.cache');
mkdirSync(CACHE, { recursive: true });

patchFileFetch();
const imp = (p) => import(pathToFileURL(join(root, p)).href);
const { evaluatePositions, buildReview } = await imp('js/analyzer.js');
const { loadOpenings } = await imp('js/openings.js');
const { gameFromPgn } = await import('../js/games.js');
await loadOpenings();

async function archive(user) {
  const f = join(CACHE, `${user}-${month.replace('/', '-')}.json`);
  if (existsSync(f)) return JSON.parse(readFileSync(f, 'utf8'));
  const r = await fetch(`https://api.chess.com/pub/player/${user}/games/${month}`, { headers: { 'User-Agent': 'chess-analyzer-calibration' } });
  if (!r.ok) throw new Error(`${user}: HTTP ${r.status}`);
  const j = await r.json();
  writeFileSync(f, JSON.stringify(j));
  return j;
}

// a spread of ratings: sort each user's reviewed games by the lower rating and take them evenly
let picked = [];
for (const u of users) {
  const gs = ((await archive(u)).games || []).filter((g) => g.accuracies && g.rules === 'chess' && g.time_class === timeClass && g.pgn)
    .sort((a, b) => Math.min(a.white.rating, a.black.rating) - Math.min(b.white.rating, b.black.rating));
  const k = Math.ceil(N / users.length);
  for (let i = 0; i < k && gs.length; i++) picked.push(gs[Math.floor(i * gs.length / k)]);
}
picked = picked.slice(0, N);

const pool = new NodePool({ cacheFile: join(CACHE, `engine-d${depth}.json`) });
const rows = [];
const diffs = [];
const tally = {};
for (const cg of picked) {
  const game = gameFromPgn(cg.pgn, { source: 'chesscom', url: cg.url });
  game.reviewStyle = 'engine';
  const positions = await evaluatePositions(game, pool, { depth });
  pool.save();
  const rev = buildReview(game, positions, depth);
  for (const c of ['w', 'b']) {
    const ours = rev.summary[c].accuracy, theirs = c === 'w' ? cg.accuracies.white : cg.accuracies.black;
    const elo = c === 'w' ? cg.white.rating : cg.black.rating;
    diffs.push({ ours, theirs, elo });
    for (const [k, v] of Object.entries(rev.summary[c].counts)) tally[k] = (tally[k] || 0) + v;
  }
  rows.push(`${cg.url.split('/').pop().padEnd(12)} ${String(cg.white.rating).padStart(4)}-${String(cg.black.rating).padEnd(4)} acc W ${rev.summary.w.accuracy.toFixed(1)}/${cg.accuracies.white.toFixed(1)} B ${rev.summary.b.accuracy.toFixed(1)}/${cg.accuracies.black.toFixed(1)}` +
    `  !!${(rev.summary.w.counts.brilliant || 0) + (rev.summary.b.counts.brilliant || 0)} !${(rev.summary.w.counts.great || 0) + (rev.summary.b.counts.great || 0)}`);
  if (args.includes('--list')) {
    rev.moves.forEach((r, i) => {
      if (r.cls === 'brilliant' || r.cls === 'great') {
        const m = game.moves[i];
        rows.push(`    ${r.cls.padEnd(9)} ${Math.floor(i / 2) + 1}${m.color === 'w' ? '.' : '...'}${m.san}  win ${r.bestWin.toFixed(0)}→${r.playedWin.toFixed(0)}  ${m.before}`);
      }
    });
  }
}
pool.close();

const n = diffs.length;
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const d = diffs.map((x) => x.ours - x.theirs);
const mx = mean(diffs.map((x) => x.ours)), my = mean(diffs.map((x) => x.theirs));
const cov = mean(diffs.map((x) => (x.ours - mx) * (x.theirs - my)));
const sd = (xs, m) => Math.sqrt(mean(xs.map((x) => (x - m) ** 2)));
const corr = cov / (sd(diffs.map((x) => x.ours), mx) * sd(diffs.map((x) => x.theirs), my));
console.log(rows.join('\n'));
console.log(`\n${picked.length} games, ${n} player-games, depth ${depth}`);
console.log(`accuracy ours − chess.com: mean ${mean(d).toFixed(2)}, mean |diff| ${mean(d.map(Math.abs)).toFixed(2)}, correlation ${corr.toFixed(3)}`);
console.log(`labels per game: ${Object.entries(tally).sort().map(([k, v]) => `${k} ${(v / picked.length).toFixed(2)}`).join(' · ')}`);
