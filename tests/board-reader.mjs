// Accuracy of the screenshot reader (js/board-reader.js) on held-out synthetic screenshots.
//   python3 tools/train-board-reader/make_eval.py <pieces-dir> <dir> 200     (held-out piece sets + board themes)
//   node tests/board-reader.mjs <dir>
// Reports board-detection hits, square accuracy, exact positions and orientation guesses.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePng } from './png.mjs';
import { findBoard, toGray, cropSquares, classify, loadModel, decodeLabels, guessFlipped } from '../js/board-reader.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = process.argv[2];
if (!dir) { console.error('usage: node tests/board-reader.mjs <dir with labels.json>'); process.exit(1); }

const meta = JSON.parse(fs.readFileSync(path.join(dir, 'labels.json'), 'utf8'));
const modelPath = path.join(here, '..', 'assets', 'board-reader.bin');
const model = fs.existsSync(modelPath) ? loadModel(new Uint8Array(fs.readFileSync(modelPath)).buffer) : null;
let found = 0, sqOk = 0, sqN = 0, exact = 0, orientOk = 0, orientN = 0, ms = 0;
const fails = [];
for (const m of meta) {
  const img = decodePng(fs.readFileSync(path.join(dir, m.file)));
  const t0 = performance.now();
  const g = toGray(img);
  const box = findBoard(g, img.width, img.height);
  const [bx, by, bs] = m.box;
  const ok = box && Math.abs(box.x - bx) < bs / 32 && Math.abs(box.y - by) < bs / 32 && Math.abs(box.w - bs) < bs / 24 && Math.abs(box.h - bs) < bs / 24;
  if (ok) found++;
  if (!model) { if (!ok) fails.push(`${m.file}: box ${box ? [box.x, box.y, box.w, box.h].map((v) => v.toFixed(1)) : 'none'} vs ${[bx, by, bs].map((v) => v.toFixed(1))}`); continue; }
  let labels = '.'.repeat(64);
  if (box) {
    const probs = classify(model, cropSquares(g, img.width, img.height, box));
    labels = decodeLabels(probs).join('');
  }
  ms += performance.now() - t0;
  let n = 0;
  for (let i = 0; i < 64; i++) if (labels[i] === m.labels[i]) n++;
  sqOk += n; sqN += 64;
  if (n === 64) exact++;
  else fails.push(`${m.file} (${m.set}${box ? '' : ', no board'}): ${64 - n} wrong — ${[...labels].map((l, i) => (l !== m.labels[i] ? `${'abcdefgh'[i % 8]}${8 - Math.floor(i / 8)}:${m.labels[i]}→${l}` : '')).filter(Boolean).join(' ')}`);
  // orientation, only meaningful for real game positions with both kings
  if ([...m.labels].filter((l) => l === 'K').length === 1 && [...m.labels].filter((l) => l === 'k').length === 1 && n === 64) {
    orientN++;
    if (guessFlipped([...labels]) === m.flipped) orientOk++;
  }
}
const pct = (a, b) => (b ? ((a / b) * 100).toFixed(2) + '%' : 'n/a');
console.log(`screenshots: ${meta.length}`);
console.log(`board found: ${found}/${meta.length} (${pct(found, meta.length)})`);
if (model) {
  console.log(`squares:     ${sqOk}/${sqN} (${pct(sqOk, sqN)})`);
  console.log(`exact:       ${exact}/${meta.length} (${pct(exact, meta.length)})`);
  console.log(`orientation: ${orientOk}/${orientN} (${pct(orientOk, orientN)}) of the correctly read boards with one king each`);
  console.log(`time:        ${(ms / meta.length).toFixed(0)} ms per screenshot (detection + 64 squares, single thread)`);
}
if (fails.length) console.log('\n' + fails.slice(0, 25).join('\n'));
const sqAcc = sqOk / Math.max(1, sqN), exAcc = exact / meta.length;
if (model && (sqAcc < 0.99 || exAcc < 0.9)) process.exitCode = 1;
