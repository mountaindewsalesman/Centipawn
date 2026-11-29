// Save files: export / import the whole library (games + settings + other saved data) as one JSON file.
// Import also understands the old on-disk layout of ~/.chess-analyzer (games/*.json + kv/*.json), given as a .zip
// of that folder or as the picked folder / files. Everything stays in the browser.
import { Store, saveFile } from './storage.js';
import { S, toast } from './state.js';
import { unzipSync, strFromU8 } from '../vendor/fflate.js';

const FORMAT = 'chess-analyzer';
const VERSION = 2;
const LOCAL_ONLY = new Set(['lastExport', 'recoveredPorts']); // never part of a save file

/** prefer the copy with the deeper / newer analysis; never lose an analysis */
export function better(a, b) {
  if (!a) return b;
  if (!b) return a;
  const da = a.analysis ? (a.analysis.depth || 0) : -1, db = b.analysis ? (b.analysis.depth || 0) : -1;
  if (da !== db) return da > db ? a : b;
  const ta = a.analysis ? a.analysis.analyzedAt || 0 : a.importedAt || 0, tb = b.analysis ? b.analysis.analyzedAt || 0 : b.importedAt || 0;
  return tb > ta ? b : a;
}

// ---------------------------------------------------------------- export

export async function exportSave() {
  const games = await Store.allGames();
  const kv = await Store.allKv();
  for (const k of LOCAL_ONLY) delete kv[k];
  if (!games.length && !Object.keys(kv).length) { toast('Nothing to export yet'); return; }
  const d = new Date().toISOString().slice(0, 10);
  const ok = await saveFile(`centipawn-backup-${d}.json`, JSON.stringify({ format: FORMAT, version: VERSION, exportedAt: Date.now(), games, kv }), 'application/json');
  if (ok) {
    await Store.set('lastExport', Date.now());
    toast(`Saved ${games.length} game${games.length === 1 ? '' : 's'} to a save file`, 'ok');
    renderBackupHints();
  }
}

// ---------------------------------------------------------------- reading save files

const decodeKey = (name) => name.replace(/\.json$/i, '').replace(/~([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
const isGame = (g) => g && typeof g === 'object' && g.id && Array.isArray(g.moves);

function readJson(text, label) {
  try { return JSON.parse(text.replace(/^﻿/, '')); } catch { throw new Error(`${label} is not valid JSON.`); }
}

/** entries: [{ path, text }] from a zip, a picked folder or loose files → { games, kv } */
function collect(entries) {
  const games = [], kv = {};
  let sawLayout = false;
  for (const { path, text } of entries) {
    const p = path.replace(/\\/g, '/');
    if (!/\.json$/i.test(p) || /(^|\/)(__MACOSX\/|\.[^/]*$)/.test(p)) continue;
    const mk = /(?:^|\/)kv\/([^/]+)$/.exec(p), mg = /(?:^|\/)games\/([^/]+)$/.exec(p);
    if (mk || mg) {
      sawLayout = true;
      try {
        const v = readJson(text, p);
        if (mk) kv[decodeKey(mk[1])] = v; else if (isGame(v)) games.push(v);
      } catch (e) { console.warn(e.message); }
      continue;
    }
    // a one-file save (this app's format; version 1 = games only) or a single game
    const j = readJson(text, p);
    if (j && Array.isArray(j.games)) { games.push(...j.games.filter(isGame)); if (j.kv && typeof j.kv === 'object') Object.assign(kv, j.kv); sawLayout = true; }
    else if (isGame(j)) { games.push(j); sawLayout = true; }
  }
  if (!sawLayout || (!games.length && !Object.keys(kv).length)) {
    throw new Error('No games or settings found. Choose a save file exported from Centipawn, a .zip of your old ~/.chess-analyzer folder, or that folder itself.');
  }
  for (const k of LOCAL_ONLY) delete kv[k];
  return { games, kv };
}

async function entriesFromFile(f) {
  if (/\.zip$/i.test(f.name)) {
    let files;
    try { files = unzipSync(new Uint8Array(await f.arrayBuffer()), { filter: (e) => /\.json$/i.test(e.name) }); }
    catch { throw new Error(`${f.name} could not be opened as a zip file.`); }
    return Object.entries(files).map(([path, u8]) => ({ path, text: strFromU8(u8) }));
  }
  return [{ path: f.webkitRelativePath || f.name, text: await f.text() }];
}

export async function readSaveFiles(fileList) {
  const entries = [];
  for (const f of fileList) entries.push(...(await entriesFromFile(f)));
  return collect(entries);
}

// ---------------------------------------------------------------- applying

/** keep local settings unless they look untouched; union of practice results; other entries only if missing */
function mergeKv(local, incoming) {
  const out = {};
  for (const [k, v] of Object.entries(incoming)) {
    if (k === 'practiceResults') out[k] = { ...(v || {}), ...(local[k] || {}) };
    else if (k === 'settings') { if (!local.settings || (!local.settings.ccUser && !local.settings.liUser && !local.settings.names)) out[k] = v; }
    else if (local[k] === undefined) out[k] = v;
  }
  return out;
}

export async function applySave({ games, kv }, mode) {
  let changed = 0;
  if (mode === 'replace') {
    await Store.clearGames();
    await Store.clearKv();
    await Store.putGames(games);
    for (const [k, v] of Object.entries(kv)) await Store.set(k, v);
    changed = games.length;
  } else {
    const local = new Map((await Store.allGames()).map((g) => [g.id, g]));
    const put = [];
    for (const g of games) {
      const cur = local.get(g.id), pick = better(cur, g);
      if (pick !== cur) { put.push(pick); local.set(g.id, pick); }
    }
    if (put.length) await Store.putGames(put);
    changed = put.length;
    const add = mergeKv(await Store.allKv(), kv);
    for (const [k, v] of Object.entries(add)) await Store.set(k, v);
  }
  return changed;
}

// ---------------------------------------------------------------- UI

function choose(summary, haveLocal) {
  return new Promise((resolve) => {
    const dlg = document.createElement('dialog');
    dlg.id = 'importSaveDlg';
    dlg.innerHTML = `<form method="dialog" class="settings"><h2>Import save file</h2>
      <p>Found <b>${summary.games}</b> game${summary.games === 1 ? '' : 's'} and <b>${summary.kv}</b> saved setting${summary.kv === 1 ? '' : 's'}.</p>
      <p class="muted small"><b>Merge</b> adds what is missing and keeps the deeper analysis of each game${haveLocal ? ` (you have ${haveLocal} game${haveLocal === 1 ? '' : 's'} here now)` : ''}.
      <b>Replace</b> deletes everything in this browser first.</p>
      <div class="row end"><button class="btn" value="cancel">Cancel</button>
      <button class="btn" value="replace">Replace</button><button class="btn primary" value="merge">Merge</button></div></form>`;
    document.body.appendChild(dlg);
    dlg.addEventListener('close', () => { const v = dlg.returnValue; dlg.remove(); resolve(v === 'merge' || v === 'replace' ? v : null); });
    dlg.showModal();
  });
}

export async function importSave(fileList) {
  const files = [...fileList];
  if (!files.length) return;
  try {
    const data = await readSaveFiles(files);
    const mode = await choose({ games: new Set(data.games.map((g) => g.id)).size, kv: Object.keys(data.kv).length }, S.games.size);
    if (!mode) return;
    const n = await applySave(data, mode);
    toast(`${mode === 'replace' ? 'Replaced the library with' : 'Imported'} ${n} game${n === 1 ? '' : 's'}; reloading…`, 'ok');
    setTimeout(() => location.reload(), 900);
  } catch (e) {
    toast(e.message || String(e), 'err');
  }
}

function pick({ folder = false } = {}) {
  const inp = document.createElement('input');
  inp.type = 'file';
  inp.multiple = true;
  if (folder) inp.webkitdirectory = true; else inp.accept = '.json,.zip';
  inp.style.display = 'none';
  document.body.appendChild(inp); // stays attached so the change event is never lost
  inp.onchange = () => { importSave(inp.files); setTimeout(() => inp.remove(), 60000); };
  inp.click();
}

export const pickSaveFile = () => pick();
export const pickSaveFolder = () => pick({ folder: true });

// ---------------------------------------------------------------- persistence + backup reminder

let persisted = null;

export async function initBackup() {
  try { if (navigator.storage?.persist) persisted = (await navigator.storage.persisted()) || (await navigator.storage.persist()); } catch { /* optional */ }
  await renderBackupHints();
}

export async function renderBackupHints() {
  let last = null;
  try { last = await Store.get('lastExport'); } catch { /* ignore */ }
  let text;
  if (!last) text = S.games.size ? 'Never exported. Your library lives only in this browser, so export a save file now and then.' : 'Your library is stored in this browser. Export a save file now and then as a backup.';
  else {
    const days = Math.floor((Date.now() - last) / 86400000);
    text = `Last exported ${days <= 0 ? 'today' : days === 1 ? 'yesterday' : days + ' days ago'}.`;
    if (days >= 30) text += ' Time for a fresh backup?';
  }
  if (persisted === false) text += ' (The browser may clear this data when space runs low.)';
  document.querySelectorAll('.backup-hint').forEach((e) => { e.textContent = text; });
}
