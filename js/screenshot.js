// "Open a position from a screenshot": paste, drop or pick an image of a board (chess.com, lichess, a book diagram…),
// read it in the browser (board-reader.js in a worker, no network), then confirm/correct it in an editable dialog
// before opening it on the analysis board.
import { $, $$, esc, toast } from './state.js';
import { Chess } from '../vendor/chess.js';
import { openBoard } from './review.js';

const FILES = 'abcdefgh';
const PALETTE = ['K', 'Q', 'R', 'B', 'N', 'P', 'k', 'q', 'r', 'b', 'n', 'p'];
const NAMES = { k: 'king', q: 'queen', r: 'rook', b: 'bishop', n: 'knight', p: 'pawn' };
const UNSURE = 0.85; // squares whose top class is below this probability get outlined
const MAX_SIDE = 2000; // larger screenshots are scaled down before reading (plenty for a board)

const pieceSvg = (l) => `<svg viewBox="0 0 40 40"><use href="assets/pieces.svg#${l === l.toUpperCase() ? 'w' : 'b'}${l.toLowerCase()}"></use></svg>`;
const pieceName = (l) => `${l === l.toUpperCase() ? 'White' : 'Black'} ${NAMES[l.toLowerCase()]}`;

export const isImage = (f) => !!f && (/^image\//.test(f.type || '') || /\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(f.name || ''));

// ---------------------------------------------------------------- reading (worker)

let worker = null, seq = 0;
const pending = new Map();
function getWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('./screenshot-worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = (e) => {
    const p = pending.get(e.data.id);
    if (!p) return;
    pending.delete(e.data.id);
    if (e.data.error) p.reject(new Error(e.data.error)); else p.resolve(e.data.res);
  };
  worker.onerror = (e) => {
    for (const p of pending.values()) p.reject(new Error(e.message || 'The board reader failed to start'));
    pending.clear();
    worker = null;
  };
  return worker;
}

function readInWorker(img) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    getWorker().postMessage({ id, img: { width: img.width, height: img.height, data: img.data } }, [img.data.buffer]);
  });
}

async function decode(blob) {
  const bmp = await createImageBitmap(blob);
  const f = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * f)), h = Math.max(1, Math.round(bmp.height * f));
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const cx = canvas.getContext('2d', { willReadFrequently: true });
  cx.drawImage(bmp, 0, 0, w, h);
  bmp.close?.();
  return { canvas, img: cx.getImageData(0, 0, w, h) };
}

// ---------------------------------------------------------------- entry points

/** read an image (File/Blob) and show the confirm dialog */
export async function openScreenshot(blob) {
  const dlg = editorDialog();
  let decoded;
  try {
    decoded = await decode(blob);
  } catch {
    dlg.fail('That image couldn\'t be opened. Try a PNG or JPEG screenshot.');
    return;
  }
  dlg.showSource(decoded.canvas, null);
  try {
    const res = await readInWorker(decoded.img);
    if (!res) dlg.fail('No chessboard found in this image. Set up the position by hand below, or try a screenshot of just the board.');
    else { dlg.showSource(decoded.canvas, res.box); dlg.setResult(res); }
  } catch (e) {
    dlg.fail(`Couldn't read the board (${e.message}). Set up the position by hand below.`);
  }
}

/** file picker for an image */
export function pickScreenshot() {
  const inp = document.createElement('input');
  inp.type = 'file';
  inp.accept = 'image/*';
  inp.addEventListener('change', () => { if (inp.files[0]) openScreenshot(inp.files[0]); });
  inp.click();
}

/** an image in a paste event, if any */
export function imageFromClipboard(e) {
  const dt = e.clipboardData;
  if (!dt) return null;
  for (const f of dt.files || []) if (isImage(f)) return f;
  for (const it of dt.items || []) if (it.kind === 'file' && /^image\//.test(it.type)) return it.getAsFile();
  return null;
}

// ---------------------------------------------------------------- the confirm/edit dialog

function editorDialog() {
  const st = {
    labels: Array(64).fill('.'), unsure: new Set(), flipped: false, turn: 'w', sel: null,
    castle: { K: true, Q: true, k: true, q: true }, ready: false,
  };
  const dlg = document.createElement('dialog');
  dlg.className = 'shot-dlg';
  dlg.innerHTML = `<form method="dialog" class="settings shot">
    <h2>Position from screenshot</h2>
    <div class="shot-msg muted small" id="shotMsg">Reading the board…</div>
    <div class="shot-main">
      <div class="shot-board-wrap">
        <div class="shot-board busy" id="shotBoard"></div>
        <div class="shot-files" id="shotFiles"></div>
      </div>
      <div class="shot-side">
        <div class="shot-src"><canvas id="shotSrc"></canvas><span class="muted small">Your screenshot</span></div>
        <div class="shot-palette" id="shotPal">
          ${PALETTE.map((l) => `<button type="button" data-p="${l}" title="${pieceName(l)} (key ${l})">${pieceSvg(l)}</button>`).join('')}
          <button type="button" data-p="." class="shot-clear" title="Empty square (Delete, or right-click a square)">✕</button>
        </div>
        <div class="shot-row"><span class="shot-lbl">To move</span>
          <div class="seg" id="shotTurn"><button type="button" data-t="w" class="on">White</button><button type="button" data-t="b">Black</button></div>
          <button type="button" class="btn small-btn" id="shotFlip" title="The screenshot was taken from the other side: turn the position around">⇅ Flip board</button>
        </div>
        <div class="shot-row"><span class="shot-lbl">Castling</span>
          <label class="check"><input type="checkbox" data-c="K"> White O-O</label>
          <label class="check"><input type="checkbox" data-c="Q"> O-O-O</label>
          <label class="check"><input type="checkbox" data-c="k"> Black O-O</label>
          <label class="check"><input type="checkbox" data-c="q"> O-O-O</label>
        </div>
        <div class="shot-legal" id="shotLegal"></div>
        <label class="shot-fen">FEN
          <div class="row"><input id="shotFen" readonly spellcheck="false"><button type="button" class="btn" id="shotCopy">Copy</button></div>
        </label>
      </div>
    </div>
    <div class="row end">
      <button class="btn" value="cancel">Cancel</button>
      <button class="btn primary" id="shotOpen" value="open" disabled>Open in analysis</button>
    </div>
  </form>`;
  document.body.appendChild(dlg);
  dlg.addEventListener('close', () => dlg.remove());
  const boardEl = $('#shotBoard', dlg);

  // geometry: screen index i (row r from the top, column c from the left) <-> square name
  const sqName = (i) => { const r = i >> 3, c = i & 7; return st.flipped ? FILES[7 - c] + (r + 1) : FILES[c] + (8 - r); };
  const at = (sq) => { const f = FILES.indexOf(sq[0]), r = +sq[1]; return st.flipped ? (r - 1) * 8 + (7 - f) : (8 - r) * 8 + f; };

  const placement = () => {
    const rows = [];
    for (let rank = 8; rank >= 1; rank--) {
      let row = '', e = 0;
      for (let f = 0; f < 8; f++) {
        const l = st.labels[at(FILES[f] + rank)];
        if (l === '.') e++; else { row += (e || '') + l; e = 0; }
      }
      rows.push(row + (e || ''));
    }
    return rows.join('/');
  };
  const possible = () => {
    const p = (sq) => st.labels[at(sq)];
    return { K: p('e1') === 'K' && p('h1') === 'R', Q: p('e1') === 'K' && p('a1') === 'R', k: p('e8') === 'k' && p('h8') === 'r', q: p('e8') === 'k' && p('a8') === 'r' };
  };
  const fen = () => {
    const ok = possible();
    const c = ['K', 'Q', 'k', 'q'].filter((k) => ok[k] && st.castle[k]).join('') || '-';
    return `${placement()} ${st.turn} ${c} - 0 1`;
  };

  /** blocking problems (can't open) and warnings */
  const check = () => {
    const errs = [], warns = [];
    const count = (l) => st.labels.filter((x) => x === l).length;
    for (const [l, who] of [['K', 'White'], ['k', 'Black']]) {
      const n = count(l);
      if (n !== 1) errs.push(n ? `${who} has ${n} kings` : `${who} has no king`);
    }
    const back = st.labels.some((l, i) => (l === 'P' || l === 'p') && /[18]/.test(sqName(i)[1]));
    if (back) errs.push('A pawn is on the first or last rank');
    if (!errs.length) {
      try {
        const other = new Chess(fen().replace(/ [wb] /, st.turn === 'w' ? ' b ' : ' w '));
        if (other.isCheck()) errs.push(`${st.turn === 'w' ? 'Black' : 'White'} is in check but it's ${st.turn === 'w' ? 'White' : 'Black'}'s move — switch the side to move?`);
        else new Chess(fen());
      } catch (e) { errs.push(e.message.replace(/^Invalid FEN: /, '')); }
    }
    for (const [side, up] of [['White', true], ['Black', false]]) {
      const own = st.labels.filter((l) => l !== '.' && (l === l.toUpperCase()) === up);
      if (own.filter((l) => l.toLowerCase() === 'p').length > 8) warns.push(`${side} has more than 8 pawns`);
      else if (own.length > 16) warns.push(`${side} has more than 16 pieces`);
    }
    return { errs, warns };
  };

  const render = () => {
    boardEl.innerHTML = st.labels.map((l, i) => {
      const r = i >> 3, c = i & 7;
      const cls = ['ss', (r + c) % 2 ? 'dk' : 'lt'];
      if (st.unsure.has(i)) cls.push('unsure');
      if (st.sel === i) cls.push('sel');
      const sq = sqName(i);
      return `<div class="${cls.join(' ')}" data-i="${i}" title="${sq}${st.unsure.has(i) ? ' — not sure about this one' : ''}">${l !== '.' ? pieceSvg(l) : ''}${c === 0 ? `<span class="rk">${sq[1]}</span>` : ''}</div>`;
    }).join('');
    $('#shotFiles', dlg).innerHTML = [...Array(8)].map((_, c) => `<span>${sqName(56 + c)[0]}</span>`).join('');
    $$('#shotTurn button', dlg).forEach((b) => b.classList.toggle('on', b.dataset.t === st.turn));
    const ok = possible();
    $$('[data-c]', dlg).forEach((b) => { b.disabled = !ok[b.dataset.c]; b.checked = ok[b.dataset.c] && st.castle[b.dataset.c]; });
    const f = fen();
    $('#shotFen', dlg).value = f;
    const { errs, warns } = check();
    $('#shotLegal', dlg).innerHTML = errs.length ? errs.map((e) => `<div class="bad">✕ ${esc(e)}</div>`).join('')
      : '<div class="good">✓ Legal position</div>' + warns.map((w) => `<div class="warn">! ${w}</div>`).join('');
    $('#shotOpen', dlg).disabled = !st.ready || errs.length > 0;
  };

  const setSquare = (i, l) => {
    if (i == null) return;
    st.labels[i] = l;
    st.unsure.delete(i);
    render();
  };

  boardEl.addEventListener('click', (e) => {
    const s = e.target.closest('.ss');
    if (!s || !st.ready) return;
    const i = +s.dataset.i;
    st.sel = st.sel === i ? null : i;
    render();
  });
  boardEl.addEventListener('contextmenu', (e) => {
    const s = e.target.closest('.ss');
    if (!s || !st.ready) return;
    e.preventDefault();
    st.sel = +s.dataset.i;
    setSquare(st.sel, '.');
  });
  $('#shotPal', dlg).addEventListener('click', (e) => {
    const b = e.target.closest('[data-p]');
    if (!b || !st.ready) return;
    if (st.sel == null) { toast('Click a square on the board first, then the piece to put there'); return; }
    setSquare(st.sel, b.dataset.p);
  });
  dlg.addEventListener('keydown', (e) => {
    if (!st.ready || st.sel == null || e.target.closest('input')) return;
    const k = e.key;
    if (/^[KQRBNPkqrbnp]$/.test(k)) setSquare(st.sel, k);
    else if (k === 'Delete' || k === 'Backspace' || k === ' ' || k === '.') setSquare(st.sel, '.');
    else if (k.startsWith('Arrow')) {
      const r = st.sel >> 3, c = st.sel & 7;
      const [dr, dc] = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[k];
      st.sel = Math.max(0, Math.min(7, r + dr)) * 8 + Math.max(0, Math.min(7, c + dc));
      render();
    } else return;
    e.preventDefault();
  });
  $('#shotTurn', dlg).addEventListener('click', (e) => { const b = e.target.closest('[data-t]'); if (b) { st.turn = b.dataset.t; render(); } });
  $('#shotFlip', dlg).addEventListener('click', () => { st.flipped = !st.flipped; render(); });
  $$('[data-c]', dlg).forEach((b) => b.addEventListener('change', () => { st.castle[b.dataset.c] = b.checked; render(); }));
  $('#shotCopy', dlg).addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(fen()); toast('FEN copied', 'ok'); } catch { $('#shotFen', dlg).select(); }
  });
  $('#shotOpen', dlg).addEventListener('click', (e) => {
    if (check().errs.length) { e.preventDefault(); return; }
    openBoard(fen(), { orientation: st.flipped ? 'b' : 'w' });
    location.hash = '#/analysis';
  });

  render();
  dlg.showModal();

  return {
    el: dlg,
    showSource(canvas, box) {
      const out = $('#shotSrc', dlg);
      const m = box ? box.w * 0.04 : 0;
      const sx = box ? Math.max(0, box.x - m) : 0, sy = box ? Math.max(0, box.y - m) : 0;
      const sw = box ? Math.min(canvas.width - sx, box.w + 2 * m) : canvas.width, sh = box ? Math.min(canvas.height - sy, box.h + 2 * m) : canvas.height;
      const f = Math.min(1, 480 / Math.max(sw, sh));
      out.width = Math.max(1, Math.round(sw * f)); out.height = Math.max(1, Math.round(sh * f));
      out.getContext('2d').drawImage(canvas, sx, sy, sw, sh, 0, 0, out.width, out.height);
    },
    setResult(res) {
      st.labels = [...res.labels];
      st.flipped = !!res.flipped;
      st.unsure = new Set();
      res.probs.forEach((p, i) => { if (Math.max(...p) < UNSURE) st.unsure.add(i); });
      st.castle = { K: true, Q: true, k: true, q: true };
      st.ready = true;
      boardEl.classList.remove('busy');
      const n = st.unsure.size;
      $('#shotMsg', dlg).innerHTML = `Check the position before opening it. To fix a square, click it, then pick a piece (or type K, Q, R, B, N, P — lowercase for Black); right-click empties it.${n ? ` <b>${n} square${n > 1 ? 's' : ''} the reader wasn't sure about ${n > 1 ? 'are' : 'is'} outlined.</b>` : ''} The side to move can't be seen in a screenshot: it's set to White.`;
      render();
    },
    fail(msg) {
      st.ready = true;
      boardEl.classList.remove('busy');
      $('#shotMsg', dlg).innerHTML = `<b class="bad">${esc(msg)}</b>`;
      render();
    },
  };
}
