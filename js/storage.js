// Local persistence (IndexedDB) + saving/loading files on disk.
import { CLASSES } from './classes.js';
import { formatEval } from './evals.js';
import { plainComment } from './coach.js';

const DB_NAME = 'chess-analyzer';
let dbp = null;

function db() {
  if (!dbp) {
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('games')) d.createObjectStore('games', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbp;
}

function tx(store, mode, fn) {
  return db().then((d) => new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const s = t.objectStore(store);
    const out = fn(s);
    t.oncomplete = () => resolve(out && 'result' in out ? out.result : out);
    t.onerror = () => reject(t.error);
  }));
}

// every change is also passed to the disk mirror (see sync.js), when the launcher provides one
let mirrorFn = null;
export const setMirror = (fn) => { mirrorFn = fn; };
const mirror = (op, args) => { try { if (mirrorFn) mirrorFn(op, args); } catch (e) { console.warn('disk mirror', e); } };

export const Store = {
  allGames: () => tx('games', 'readonly', (s) => s.getAll()),
  getGame: (id) => tx('games', 'readonly', (s) => s.get(id)),
  putGame: (g) => tx('games', 'readwrite', (s) => { s.put(g); }).then((r) => { mirror('put', [g]); return r; }),
  putGames: (gs) => tx('games', 'readwrite', (s) => { for (const g of gs) s.put(g); }).then((r) => { mirror('put', gs); return r; }),
  deleteGame: (id) => tx('games', 'readwrite', (s) => { s.delete(id); }).then((r) => { mirror('delete', [id]); return r; }),
  clearGames: () => tx('games', 'readwrite', (s) => { s.clear(); }),
  get: (k) => tx('kv', 'readonly', (s) => s.get(k)),
  set: (k, v) => tx('kv', 'readwrite', (s) => { s.put(v, k); }).then((r) => { mirror('kv', [k, v]); return r; }),
  /** write without mirroring to disk (used when the data just came from disk) */
  putGamesLocal: (gs) => tx('games', 'readwrite', (s) => { for (const g of gs) s.put(g); }),
  setLocal: (k, v) => tx('kv', 'readwrite', (s) => { s.put(v, k); }),
};

// ------------------------------------------------------------------ files

/** save text to disk; uses the native "Save as" dialog where available */
export async function saveFile(name, text, type = 'text/plain') {
  if (window.showSaveFilePicker) {
    try {
      const ext = name.slice(name.lastIndexOf('.'));
      const handle = await window.showSaveFilePicker({
        suggestedName: name,
        types: [{ description: ext.toUpperCase().slice(1) + ' file', accept: { [type]: [ext] } }],
      });
      const w = await handle.createWritable();
      await w.write(text);
      await w.close();
      return true;
    } catch (e) {
      if (e.name === 'AbortError') return false;
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  return true;
}

export function pickFiles(accept = '.pgn,.txt,.json,.fen') {
  return new Promise((resolve) => {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = accept;
    inp.multiple = true;
    inp.onchange = async () => resolve(await Promise.all([...inp.files].map(async (f) => ({ name: f.name, text: await f.text() }))));
    inp.click();
  });
}

export function safeName(s) {
  return s.replace(/[^\w.-]+/g, '_').replace(/_+/g, '_').slice(0, 80);
}

export function gameFileBase(g) {
  const d = new Date(g.date);
  const ds = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return safeName(`${g.white}_vs_${g.black}_${ds}`);
}

// ------------------------------------------------------------------ annotated PGN export

function pgnHeaderValue(v) { return String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"'); }

/** PGN with evals ([%eval]), classification NAGs, coach comments and best-move variations */
export function annotatedPgn(game, { comments = true, variations = true } = {}) {
  const rev = game.analysis;
  const h = { ...game.headers };
  if (rev) {
    if (rev.summary.opening) { h.ECO = h.ECO || rev.summary.opening.eco; h.Opening = rev.summary.opening.name; }
    h.Annotator = `Chess Analyzer — ${rev.engine}, depth ${rev.depth}`;
    if (rev.summary.w.accuracy != null) h.WhiteAccuracy = rev.summary.w.accuracy.toFixed(1);
    if (rev.summary.b.accuracy != null) h.BlackAccuracy = rev.summary.b.accuracy.toFixed(1);
  }
  const order = ['Event', 'Site', 'Date', 'Round', 'White', 'Black', 'Result'];
  const keys = [...order.filter((k) => k in h), ...Object.keys(h).filter((k) => !order.includes(k))];
  let out = keys.map((k) => `[${k} "${pgnHeaderValue(h[k])}"]`).join('\n') + '\n\n';
  const toks = [];
  const [, turn, , , , full] = game.startFen.split(' ');
  let n = +full || 1, white = turn === 'w';
  game.moves.forEach((m, i) => {
    if (white) toks.push(`${n}.`);
    else if (i === 0) toks.push(`${n}...`);
    toks.push(m.san);
    const r = rev && rev.moves[i];
    if (r) {
      const c = CLASSES[r.cls];
      if (c && c.nag) toks.push(c.nag);
      const ev = rev.positions[i + 1].eval;
      const evStr = ev.mate !== undefined ? (ev.mate === 0 ? '' : `#${ev.mate}`) : (ev.cp / 100).toFixed(2);
      const parts = [];
      if (m.clock != null) parts.push(`[%clk ${fmtClk(m.clock)}]`);
      if (evStr) parts.push(`[%eval ${evStr}]`);
      if (comments && ['brilliant', 'great', 'inaccuracy', 'mistake', 'miss', 'blunder'].includes(r.cls)) parts.push(`${c.label}. ${plainComment(r.comment)}`);
      if (parts.length) toks.push(`{ ${parts.join(' ').replace(/[{}]/g, '')} }`);
      if (variations && r.bestSan && r.bestUci !== m.uci && ['inaccuracy', 'mistake', 'miss', 'blunder'].includes(r.cls) && r.bestLine.length) {
        const v = [];
        let vn = n, vw = white;
        r.bestLine.slice(0, 6).forEach((s, k) => {
          if (vw) v.push(`${vn}.`); else if (k === 0) v.push(`${vn}...`);
          v.push(s);
          if (!vw) vn++;
          vw = !vw;
        });
        toks.push(`( ${v.join(' ')} { ${formatEval(rev.positions[i].eval)} } )`);
      }
    } else if (m.clock != null) toks.push(`{ [%clk ${fmtClk(m.clock)}] }`);
    if (!white) n++;
    white = !white;
  });
  toks.push(game.result || '*');
  // wrap at ~80 columns
  let line = '';
  for (const t of toks) {
    if ((line + ' ' + t).length > 80 && line) { out += line + '\n'; line = t; } else line = line ? line + ' ' + t : t;
  }
  return out + line + '\n';
}

function fmtClk(s) {
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return `${h}:${String(m).padStart(2, '0')}:${sec.toFixed(1).padStart(4, '0')}`;
}
