// Builds data/explorer.json — an offline opening tree (move popularity + results per rating band)
// from a Lichess monthly database dump (CC0, https://database.lichess.org).
//
//   node tools/build-explorer.mjs lichess_db_standard_rated_YYYY-MM.pgn.zst [maxGames]
//
// Needs the `zstd` command line tool (brew install zstd / apt install zstd).
// Two passes keep memory small: pass 1 finds the common positions in a sample, pass 2 counts every game
// but only follows it while it stays inside that set.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { cpus } from 'node:os';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MAX_PLY = 16;
const SAMPLE = 400000; // games in pass 1
const MAX_POS = +process.env.MAX_POS || 30000; // positions in the output
// rating bands by average rating of the two players
const BANDS = [0, 1400, 1800, 2200];
const bandOf = (r) => (r >= 2200 ? 3 : r >= 1800 ? 2 : r >= 1400 ? 1 : 0);
const NB = BANDS.length;
const key = (fen) => fen.split(' ').slice(0, 4).join(' ');
const sum = (v) => { let n = 0; for (let i = 0; i < v.length; i++) n += v[i]; return n; };

if (isMainThread) await main();
else await work();

/** stream games through the workers; returns { games, parts } with each worker's table */
async function pass(file, maxGames, keep) {
  const nw = Math.max(1, cpus().length - 1);
  const workers = Array.from({ length: nw }, () => new Worker(fileURLToPath(import.meta.url), { workerData: { keep } }));
  const zstd = spawn('zstd', ['-dc', file], { stdio: ['ignore', 'pipe', 'inherit'] });
  const rl = createInterface({ input: zstd.stdout, crlfDelay: Infinity });
  let batch = [], games = 0, next = 0, inflight = 0, hdr = {};
  const t0 = Date.now();
  const waiters = [];
  const send = async () => {
    while (inflight >= nw * 4) await new Promise((r) => waiters.push(r));
    inflight++;
    workers[next++ % nw].postMessage(batch);
    batch = [];
  };
  for (const w of workers) w.on('message', (m) => { if (m === 'ok') { inflight--; waiters.shift()?.(); } });

  for await (const line of rl) {
    if (line.startsWith('[')) {
      const m = /^\[(\w+) "(.*)"\]$/.exec(line);
      if (m) hdr[m[1]] = m[2];
      continue;
    }
    if (!line.startsWith('1.')) continue;
    const ev = hdr.Event || '';
    const we = +hdr.WhiteElo, be = +hdr.BlackElo;
    const res = hdr.Result;
    hdr = {};
    if (!we || !be || !/^(1-0|0-1|1\/2-1\/2)$/.test(res) || /correspondence|ultrabullet/i.test(ev)) continue;
    batch.push([bandOf((we + be) / 2), res === '1-0' ? 0 : res === '0-1' ? 2 : 1, line]);
    if (batch.length >= 2000) await send();
    if (++games >= maxGames) break;
    if (games % 500000 === 0) console.log(`  ${games} games, ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  }
  zstd.kill();
  if (batch.length) await send();
  while (inflight) await new Promise((r) => waiters.push(r));
  const parts = [];
  for (const w of workers) {
    parts.push(await new Promise((r) => { w.once('message', r); w.postMessage('dump'); }));
    w.terminate();
  }
  return { games, parts };
}

async function main() {
  const [file, maxArg] = process.argv.slice(2);
  if (!file) { console.error('usage: node tools/build-explorer.mjs <dump.pgn.zst> [maxGames]'); process.exit(1); }
  const maxGames = +maxArg || Infinity;

  // pass 1: which positions are common?
  console.log(`pass 1: sampling ${Math.min(SAMPLE, maxGames)} games`);
  const p1 = await pass(file, Math.min(SAMPLE, maxGames), null);
  const posCount = new Map();
  for (const part of p1.parts) for (const [k, v] of part) {
    const fen = k.slice(0, k.lastIndexOf(' '));
    posCount.set(fen, (posCount.get(fen) || 0) + sum(v));
  }
  // keep a margin over MAX_POS so the final ranking is decided by the full counts
  const keep = [...posCount].sort((a, b) => b[1] - a[1]).slice(0, Math.round(MAX_POS * 1.6)).map(([f]) => f);
  console.log(`pass 1: ${posCount.size} positions seen, following the top ${keep.length}`);

  // pass 2: count every game, inside the kept positions only
  console.log('pass 2: all games');
  const p2 = await pass(file, maxGames, keep);
  const total = new Map();
  for (const part of p2.parts) for (const [k, v] of part) {
    const t = total.get(k);
    if (!t) total.set(k, v);
    else for (let i = 0; i < v.length; i++) t[i] += v[i];
  }
  const byPos = new Map();
  for (const [k, v] of total) {
    const i = k.lastIndexOf(' ');
    const fen = k.slice(0, i);
    if (!byPos.has(fen)) byPos.set(fen, []);
    byPos.get(fen).push([k.slice(i + 1), v]);
  }
  const ranked = [...byPos].map(([fen, moves]) => [fen, moves, moves.reduce((s, [, v]) => s + sum(v), 0)])
    .sort((a, b) => b[2] - a[2]).slice(0, MAX_POS);
  const minMove = Math.max(8, Math.round(p2.games / 500000));
  const pos = {};
  for (const [fen, moves, n] of ranked) {
    const kept = moves.filter(([, v]) => sum(v) >= minMove && sum(v) >= n * 0.005).sort((a, b) => sum(b[1]) - sum(a[1]));
    if (kept.length) pos[fen] = kept.map(([u, v]) => [u, ...v]);
  }
  const out = {
    source: `Lichess rated games (${path.basename(file)}), CC0 — database.lichess.org`,
    games: p2.games,
    bands: BANDS,
    // per position (FEN without clocks): [[uci, then for each band: whiteWins, draws, blackWins], …] most played first
    pos,
  };
  mkdirSync(path.join(HERE, '../data'), { recursive: true });
  const dest = path.join(HERE, '../data/explorer.json');
  const json = JSON.stringify(out);
  writeFileSync(dest, json);
  console.log(`${p2.games} games → ${Object.keys(pos).length} positions, ${(json.length / 1e6).toFixed(1)} MB → ${dest}`);
}

async function work() {
  const { Chess } = await import('../vendor/chess.js');
  const keep = workerData.keep ? new Set(workerData.keep) : null;
  const acc = new Map();
  parentPort.on('message', (msg) => {
    if (msg === 'dump') { parentPort.postMessage([...acc].filter(([, v]) => keep || sum(v) >= 2).map(([k, v]) => [k, [...v]])); return; }
    for (const [band, res, line] of msg) {
      const toks = line.replace(/\{[^}]*\}/g, ' ').replace(/\d+\.(\.\.)?/g, ' ').split(/\s+/).filter((t) => t && !/^(1-0|0-1|1\/2-1\/2|\*)$/.test(t));
      const c = new Chess();
      for (let p = 0; p < MAX_PLY && p < toks.length; p++) {
        const k0 = key(c.fen());
        if (keep && !keep.has(k0)) break; // left the common positions: nothing more to count in this game
        let m;
        try { m = c.move(toks[p]); } catch { break; }
        const k = k0 + ' ' + m.from + m.to + (m.promotion || '');
        let v = acc.get(k);
        if (!v) acc.set(k, (v = new Uint32Array(NB * 3)));
        v[band * 3 + res]++;
      }
    }
    // pass 1 only: keep memory bounded by dropping one-offs once the table gets big
    if (!keep && acc.size > 1_000_000) for (const [k, v] of acc) if (sum(v) < 2) acc.delete(k);
    parentPort.postMessage('ok');
  });
}
