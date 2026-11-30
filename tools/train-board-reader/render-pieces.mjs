// Rasterizes piece sets to transparent PNGs with headless Chromium (the same renderer a browser uses).
//   node tools/train-board-reader/render-pieces.mjs <lila>/public/piece <out-dir>
// Reads sets.json next to this file; writes <out-dir>/<set>/<wK|...>.png at 256×256. The "app" set comes from
// assets/pieces.svg (the sprite the site itself uses).
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const { chromium } = createRequire(import.meta.url)('playwright'); // globally installed (NODE_PATH)
const [pieceDir, outDir] = process.argv.slice(2);
if (!pieceDir || !outDir) { console.error('usage: render-pieces.mjs <lila public/piece dir> <out dir>'); process.exit(1); }
const sets = JSON.parse(fs.readFileSync(path.join(here, 'sets.json'), 'utf8'));
const sprite = fs.readFileSync(path.join(here, '../../assets/pieces.svg'), 'utf8').replace(/<\?xml[^>]*>/, '');
const PIECES = ['wK', 'wQ', 'wR', 'wB', 'wN', 'wP', 'bK', 'bQ', 'bR', 'bB', 'bN', 'bP'];
const SIZE = 256;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: SIZE, height: SIZE } });
for (const s of [...sets.train, ...sets.heldout]) {
  fs.mkdirSync(path.join(outDir, s.name), { recursive: true });
  for (const p of PIECES) {
    let body;
    if (s.name === 'app') {
      body = `<div style="display:none">${sprite}</div><svg width="${SIZE}" height="${SIZE}" viewBox="0 0 40 40"><use href="#${p[0]}${p[1].toLowerCase()}"/></svg>`;
    } else {
      const f = path.join(pieceDir, s.name, p + '.svg');
      const uri = 'data:image/svg+xml;base64,' + fs.readFileSync(f).toString('base64');
      body = `<img src="${uri}" width="${SIZE}" height="${SIZE}">`;
    }
    await page.setContent(`<html><body style="margin:0;background:transparent">${body}</body></html>`);
    await page.waitForTimeout(30);
    await page.screenshot({ path: path.join(outDir, s.name, p + '.png'), omitBackground: true, clip: { x: 0, y: 0, width: SIZE, height: SIZE } });
  }
  console.log('rendered', s.name);
}
await browser.close();
