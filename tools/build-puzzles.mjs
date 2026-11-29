// Builds data/puzzles.json: a compact, rating-spread, theme-balanced subset of the Lichess open puzzle database (CC0).
// usage: node tools/build-puzzles.mjs [path/to/lichess_db_puzzle.csv.zst]   (downloads it if no path is given; needs `npm i --no-save fzstd`)
import fs from 'node:fs';
import readline from 'node:readline';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const URL_ = 'https://database.lichess.org/lichess_db_puzzle.csv.zst';
const OUT = fileURLToPath(new URL('../data/puzzles.json', import.meta.url));
const LO = 600, HI = 2600, BAND = 100, PER_BAND = 300, POOL = 1500;
const MIN_POP = 88, MIN_PLAYS = 1500, MAX_RD = 100;
const DROP = new Set(['short', 'long', 'veryLong', 'oneMove']);

let seed = 12345; const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;

const arg = process.argv[2];
let input;
if (arg) input = fs.createReadStream(arg);
else {
  // (fetch ignores HTTP proxies; pass a local file downloaded with curl if this fails)
  const res = await fetch(URL_);
  if (!res.ok) throw new Error('download failed ' + res.status);
  input = Readable.fromWeb(res.body);
}
// Node's built-in zstd rejects this file's skippable frames, so use the small pure-JS decoder:  npm i --no-save fzstd
const { Decompress } = await import('fzstd');
const text = new Readable({ read() {} });
const dec = new Decompress((chunk, final) => { text.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.length)); if (final) text.push(null); });
(async () => { for await (const c of input) dec.push(c); dec.push(new Uint8Array(0), true); })().catch((e) => text.destroy(e));
const rl = readline.createInterface({ input: text, crlfDelay: Infinity });

const pools = new Map(); // band -> {seen, items}
let n = 0, first = true;
for await (const line of rl) {
  if (first) { first = false; continue; }
  const [id, fen, moves, rating, rd, pop, plays, themes] = line.split(',');
  if (themes === undefined) continue;
  n++;
  const r = +rating;
  if (r < LO || r >= HI || +pop < MIN_POP || +plays < MIN_PLAYS || +rd > MAX_RD) continue;
  const b = Math.floor((r - LO) / BAND);
  let p = pools.get(b); if (!p) pools.set(b, p = { seen: 0, items: [] });
  const it = { id, fen, moves, r, th: themes.split(' ').filter((t) => t && !DROP.has(t)) };
  p.seen++;
  if (p.items.length < POOL) p.items.push(it);
  else { const j = Math.floor(rnd() * p.seen); if (j < POOL) p.items[j] = it; }
}
console.error('rows', n);

const out = [], themeList = [], themeIdx = new Map();
const ti = (t) => { if (!themeIdx.has(t)) { themeIdx.set(t, themeList.length); themeList.push(t); } return themeIdx.get(t); };
for (const b of [...pools.keys()].sort((a, c) => a - c)) {
  const items = pools.get(b).items;
  const cnt = new Map(), chosen = [];
  while (chosen.length < PER_BAND && items.length) {
    let best = -1, bs = -1;
    for (let i = 0; i < items.length; i++) {
      let s = 0; for (const t of items[i].th) s += 1 / (1 + (cnt.get(t) || 0)) ** 1.5;
      s += rnd() * 0.05;
      if (s > bs) { bs = s; best = i; }
    }
    const it = items.splice(best, 1)[0];
    for (const t of it.th) cnt.set(t, (cnt.get(t) || 0) + 1);
    chosen.push(it);
  }
  for (const it of chosen) out.push([it.id, it.fen.split(' ').slice(0, 4).join(' '), it.moves, it.r, it.th.map(ti)]);
  console.error('band', LO + b * BAND, chosen.length);
}
fs.writeFileSync(OUT, JSON.stringify({ v: 1, src: 'https://database.lichess.org/#puzzles (CC0)', themes: themeList, puzzles: out }));
console.error('wrote', out.length, 'puzzles', (fs.statSync(OUT).size / 1e6).toFixed(2) + 'MB');
