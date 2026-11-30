// End-to-end test of "Open a position from a screenshot" in headless Chromium.
//   python3 -m http.server 8913   (in a folder where chess-analyzer/ is this repo)
//   node tests/screenshot-ui.mjs <lila>/public/piece <out-dir> [http://localhost:8913/chess-analyzer/]
// 1) renders lichess-style boards in the browser itself (HTML/CSS + held-out piece SVGs, held-out colours, page UI
//    around, device pixel ratio 1 or 2) and writes them as <out-dir>/browser/NNN.png + labels.json, for
//    tests/board-reader.mjs;
// 2) pastes one into the app (synthetic ClipboardEvent), checks the dialog, edits a square, opens it in analysis and
//    checks the board shows that FEN; also checks a dropped image and that a paste into a text field is ignored;
// 3) saves the dialog at 1400×900 to <out-dir>/dialog.png.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(import.meta.url)('playwright');
const here = path.dirname(fileURLToPath(import.meta.url));
const [pieceDir, outDir, appUrl = 'http://localhost:8913/chess-analyzer/'] = process.argv.slice(2);
if (!pieceDir || !outDir) { console.error('usage: node tests/screenshot-ui.mjs <lila public/piece> <out dir> [app url]'); process.exit(1); }
const N = +(process.env.N || 60);
const HELDOUT = JSON.parse(fs.readFileSync(path.join(here, '../tools/train-board-reader/sets.json'), 'utf8')).heldout.map((s) => s.name);
const THEMES = [['#efdab7', '#a87b55'], ['#e1e8ef', '#7895ab'], ['#f3f3df', '#6e9c52'], ['#e3c16f', '#b88b4a'], ['#d8d8d8', '#8a8a8a']];
const puzzles = JSON.parse(fs.readFileSync(path.join(here, '../data/puzzles.json'), 'utf8')).puzzles.map((p) => p[1]);

let seed = 12345;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const pick = (a) => a[Math.floor(rnd() * a.length)];
let failures = 0;
const check = (ok, msg) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) failures++; };

function grid(fen) {
  return fen.split(' ')[0].split('/').map((r) => [...r.replace(/\d/g, (d) => '.'.repeat(+d))]);
}
const svgUri = (set, l) => 'data:image/svg+xml;base64,' + fs.readFileSync(path.join(pieceDir, set, (l === l.toUpperCase() ? 'w' : 'b') + l.toUpperCase() + '.svg')).toString('base64');

/** a lichess-like page with a board; returns the HTML and the labels in screen order */
function boardPage(fen, { set, theme, size, flipped, coords, lastMove, dark }) {
  const g = grid(fen);
  const shown = flipped ? g.slice().reverse().map((r) => r.slice().reverse()) : g;
  const files = flipped ? 'hgfedcba' : 'abcdefgh', ranks = flipped ? '12345678' : '87654321';
  const sq = size / 8;
  let cells = '';
  for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
    const light = (r + c) % 2 === 0;
    const l = shown[r][c];
    const hl = lastMove.some(([a, b]) => a === r && b === c);
    cells += `<div style="position:absolute;left:${c * sq}px;top:${r * sq}px;width:${sq}px;height:${sq}px;background:${light ? theme[0] : theme[1]}">
      ${hl ? '<div style="position:absolute;inset:0;background:rgba(155,199,0,.41)"></div>' : ''}
      ${coords && c === 0 ? `<span style="position:absolute;left:2px;top:0;font:600 ${Math.round(sq * 0.2)}px sans-serif;color:${light ? theme[1] : theme[0]}">${ranks[r]}</span>` : ''}
      ${coords && r === 7 ? `<span style="position:absolute;right:3px;bottom:0;font:600 ${Math.round(sq * 0.2)}px sans-serif;color:${light ? theme[1] : theme[0]}">${files[c]}</span>` : ''}
      ${l !== '.' ? `<img src="${svgUri(set, l)}" style="position:absolute;inset:0;width:100%;height:100%">` : ''}</div>`;
  }
  const fg = dark ? '#bababa' : '#333';
  const html = `<html><body style="margin:0;background:${dark ? '#161512' : '#f0f0f0'};font:14px sans-serif;color:${fg}">
    <div style="height:44px;background:${dark ? '#262421' : '#fff'};display:flex;gap:20px;align-items:center;padding:0 16px">
      <b>lichess-ish</b><span>PLAY</span><span>PUZZLES</span><span>LEARN</span><span>WATCH</span></div>
    <div style="display:flex;gap:18px;padding:16px">
      <div style="width:220px;background:${dark ? '#262421' : '#fff'};padding:10px">Casual · Blitz<br>5+3<br><br>Player A (1820)<br>Player B (1795)</div>
      <div style="position:relative;width:${size}px;height:${size}px;flex:none">${cells}</div>
      <div style="width:240px;background:${dark ? '#262421' : '#fff'};padding:10px;line-height:1.9">
        <div style="font-size:28px">3:05</div>1. e4 c5 2. Nf3 d6<br>3. d4 cxd4 4. Nxd4 Nf6<br>5. Nc3 a6 6. Be3 e5<br><div style="font-size:28px">2:58</div></div>
    </div></body></html>`;
  return { html, labels: shown.flat().join('') };
}

const browser = await chromium.launch();
try {
  // ------------------------------------------------------------ 1) browser-rendered held-out boards
  const bdir = path.join(outDir, 'browser');
  fs.mkdirSync(bdir, { recursive: true });
  const meta = [];
  for (let i = 0; i < N; i++) {
    const dpr = rnd() < 0.4 ? 2 : 1;
    const ctx = await browser.newContext({ viewport: { width: 1300, height: 800 }, deviceScaleFactor: dpr });
    const page = await ctx.newPage();
    const fen = pick(puzzles);
    const size = 8 * Math.round((240 + rnd() * 440) / 8 + (rnd() < 0.5 ? 0.37 : 0));
    const o = { set: pick(HELDOUT), theme: pick(THEMES), size, flipped: rnd() < 0.3, coords: rnd() < 0.7, dark: rnd() < 0.7,
      lastMove: rnd() < 0.7 ? [[Math.floor(rnd() * 8), Math.floor(rnd() * 8)], [Math.floor(rnd() * 8), Math.floor(rnd() * 8)]] : [] };
    const { html, labels } = boardPage(fen, o);
    await page.setContent(html);
    await page.waitForTimeout(50);
    const file = String(i).padStart(3, '0') + '.png';
    await page.screenshot({ path: path.join(bdir, file) });
    meta.push({ file, labels, box: [(16 + 220 + 18 + 20) * dpr, (44 + 16) * dpr, size * dpr], set: o.set, flipped: o.flipped, fen });
    await ctx.close();
  }
  fs.writeFileSync(path.join(bdir, 'labels.json'), JSON.stringify(meta));
  console.log(`rendered ${N} browser boards into ${bdir} (run: node tests/board-reader.mjs ${bdir})`);

  // ------------------------------------------------------------ 2) the app
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(appUrl + '#/library');
  await page.waitForSelector('#fromShot');
  check(await page.isVisible('#fromShot'), '"From screenshot…" button on the Games tab');

  // the test position: a middlegame, White at the bottom
  const fen = 'r1bq1rk1/pp2bppp/2n1pn2/3p4/2PP4/2N1PN2/PP1B1PPP/R2QKB1R w KQ - 0 8';
  const { html } = boardPage(fen, { set: HELDOUT[0], theme: THEMES[0], size: 480, flipped: false, coords: true, dark: true, lastMove: [[6, 3], [5, 3]] });
  const rp = await ctx.newPage();
  await rp.setContent(html);
  await rp.waitForTimeout(50);
  const png = (await rp.screenshot()).toString('base64');
  await rp.close();

  const paste = (b64, target = 'window') => page.evaluate(({ b64, target }) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], 'shot.png', { type: 'image/png' }));
    const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
    (target === 'window' ? document.body : document.querySelector(target)).dispatchEvent(ev);
  }, { b64, target });

  // a paste into a text field is left alone
  await paste(png, '#pasteBox');
  await page.waitForTimeout(400);
  check(!(await page.$('dialog.shot-dlg')), 'image pasted into a text field is ignored');

  const t0 = Date.now();
  await paste(png);
  await page.waitForSelector('dialog.shot-dlg[open]');
  check(true, 'dialog opens on paste');
  await page.waitForSelector('dialog.shot-dlg #shotBoard:not(.busy)', { timeout: 20000 });
  const readMs = Date.now() - t0;
  const got = await page.inputValue('#shotFen');
  console.log(`     read in ${readMs} ms (incl. model load): ${got}`);
  check(got.split(' ')[0] === fen.split(' ')[0], 'recognized placement matches');
  check(got.split(' ')[1] === 'w', 'side to move defaults to White');
  check(got.split(' ')[2] === 'KQ', `castling guessed from king/rook squares (${got.split(' ')[2]})`);
  check(await page.isEnabled('#shotOpen'), 'Open in analysis is enabled for a legal position');

  // side to move toggle, flip, legality check
  await page.click('#shotTurn [data-t="b"]');
  check((await page.inputValue('#shotFen')).split(' ')[1] === 'b', 'side-to-move toggle');
  await page.click('#shotTurn [data-t="w"]');
  await page.click('#shotFlip');
  const flippedFen = await page.inputValue('#shotFen');
  check(flippedFen.split(' ')[0] === fen.split(' ')[0].split('').reverse().join(''), 'Flip board turns the position around');
  await page.click('#shotFlip');
  check((await page.inputValue('#shotFen')) === got, 'flipping back restores it');
  // legality: a second white king is flagged and blocks opening
  const idx0 = (sq) => (8 - +sq[1]) * 8 + 'abcdefgh'.indexOf(sq[0]);
  await page.click(`#shotBoard .ss[data-i="${idx0('a4')}"]`);
  await page.click('#shotPal [data-p="K"]');
  check(/2 kings/.test(await page.textContent('#shotLegal')) && await page.isDisabled('#shotOpen'), 'two white kings flagged, Open disabled');
  await page.click(`#shotBoard .ss[data-i="${idx0('a4')}"]`, { button: 'right' });

  // edit: a3 (empty) -> white queen via palette; h7 pawn cleared via right-click
  const idx = (sq) => (8 - +sq[1]) * 8 + 'abcdefgh'.indexOf(sq[0]);
  await page.click(`#shotBoard .ss[data-i="${idx('a3')}"]`);
  await page.click('#shotPal [data-p="Q"]');
  await page.click(`#shotBoard .ss[data-i="${idx('h7')}"]`, { button: 'right' });
  const edited = await page.inputValue('#shotFen');
  const expect = 'r1bq1rk1/pp2bpp1/2n1pn2/3p4/2PP4/Q1N1PN2/PP1B1PPP/R2QKB1R';
  check(edited.split(' ')[0] === expect, `edits applied (${edited.split(' ')[0]})`);
  await page.click(`#shotBoard .ss[data-i="${idx('c6')}"]`);
  await page.waitForTimeout(100);
  fs.mkdirSync(outDir, { recursive: true });
  const dlgPng = path.join(outDir, 'dialog.png');
  await page.screenshot({ path: dlgPng });
  console.log(`     dialog screenshot: ${dlgPng}`);

  await page.click('#shotOpen');
  await page.waitForFunction(() => location.hash === '#/analysis');
  await page.waitForTimeout(500);
  const boardFen = await page.evaluate(() => {
    const pl = document.querySelector('#board').__board.placement;
    const rows = [];
    for (let r = 8; r >= 1; r--) {
      let row = '', e = 0;
      for (const f of 'abcdefgh') {
        const p = pl.get(f + r);
        if (!p) e++; else { row += (e || '') + (p[0] === 'w' ? p[1].toUpperCase() : p[1]); e = 0; }
      }
      rows.push(row + (e || ''));
    }
    return rows.join('/');
  });
  check(boardFen === expect, `analysis board shows the edited position (${boardFen})`);
  check(!(await page.$('dialog.shot-dlg')), 'dialog closed');

  // the ⋯ menu entry on the Analysis page, and paste on the Analysis page
  check(!!(await page.$('#gameHead [data-a="shot"]')), '"Open position from screenshot…" in the Analysis ⋯ menu');
  await paste(png);
  await page.waitForSelector('dialog.shot-dlg #shotBoard:not(.busy)', { timeout: 20000 });
  check(true, 'paste works on the Analysis page');
  await page.click('dialog.shot-dlg button[value="cancel"]');

  // drop an image file
  await page.evaluate((b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], 'board.png', { type: 'image/png' }));
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  }, png);
  await page.waitForSelector('dialog.shot-dlg #shotBoard:not(.busy)', { timeout: 20000 });
  check((await page.inputValue('#shotFen')).split(' ')[0] === fen.split(' ')[0], 'dropped image is read too');
  await page.click('dialog.shot-dlg button[value="cancel"]');

  // a non-board image: the dialog says so and leaves an empty editable board
  const blank = await page.evaluate(() => { const c = document.createElement('canvas'); c.width = 400; c.height = 300; const x = c.getContext('2d'); x.fillStyle = '#888'; x.fillRect(0, 0, 400, 300); x.fillStyle = '#222'; x.fillText('hello', 50, 50); return c.toDataURL('image/png').split(',')[1]; });
  await paste(blank);
  await page.waitForSelector('dialog.shot-dlg #shotBoard:not(.busy)', { timeout: 20000 });
  check(/No chessboard found/.test(await page.textContent('#shotMsg')), 'no board found message');
  await page.click('dialog.shot-dlg button[value="cancel"]');

  check(!errors.length, `no page errors${errors.length ? ': ' + errors.join(' | ') : ''}`);
} finally {
  await browser.close();
}
console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exitCode = failures ? 1 : 0;
