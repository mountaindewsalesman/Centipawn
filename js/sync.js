// Keeps the library safe outside the browser:
//  1. recovery — libraries left behind on other ports by older launcher copies are merged in (browsers keep a
//     separate IndexedDB per port, so each port looked like an empty library);
//  2. disk mirror — every game and setting is also written to ~/.chess-analyzer by the launcher, and loaded back
//     from there, so the library survives clearing browser data, switching browsers or replacing the app folder.
// Everything here is optional: on a static host without the launcher, the app simply works from IndexedDB.
import { Store, setMirror } from './storage.js';

let info = null; // launcher ping result
const pending = { put: new Map(), del: new Set(), kv: new Map() };
let flushTimer = null;

export const diskInfo = () => info;

async function ping() {
  try {
    const r = await fetch('__ca/ping', { cache: 'no-store' });
    if (!r.ok) return null;
    const j = await r.json();
    return j && j.app === 'chess-analyzer' ? j : null;
  } catch { return null; }
}

/** prefer the copy with the deeper / newer analysis; never lose an analysis */
export function better(a, b) {
  if (!a) return b;
  if (!b) return a;
  const da = a.analysis ? (a.analysis.depth || 0) : -1, db = b.analysis ? (b.analysis.depth || 0) : -1;
  if (da !== db) return da > db ? a : b;
  const ta = a.analysis ? a.analysis.analyzedAt || 0 : a.importedAt || 0, tb = b.analysis ? b.analysis.analyzedAt || 0 : b.importedAt || 0;
  return tb > ta ? b : a;
}

/** merge incoming games into IndexedDB; returns how many were new or improved */
async function mergeGames(incoming, local, { mirrorToDisk }) {
  const changed = [];
  for (const g of incoming) {
    if (!g || !g.id || !Array.isArray(g.moves)) continue;
    const cur = local.get(g.id);
    const pick = better(cur, g);
    if (pick !== cur) { changed.push(pick); local.set(g.id, pick); }
  }
  if (changed.length) await (mirrorToDisk ? Store.putGames(changed) : Store.putGamesLocal(changed));
  return changed.length;
}

function mergeKv(local, incoming) {
  const out = {};
  if (incoming.practiceResults) out.practiceResults = { ...(incoming.practiceResults || {}), ...(local.practiceResults || {}) };
  // settings: keep local ones unless they look untouched (no usernames entered yet)
  if (incoming.settings && (!local.settings || (!local.settings.ccUser && !local.settings.liUser && !local.settings.names))) out.settings = incoming.settings;
  for (const [k, v] of Object.entries(incoming)) if (k.startsWith('scout:') && !local[k]) out[k] = v;
  return out;
}

/** read another port's library through its recover.html */
function readPort(port) {
  return new Promise((resolve) => {
    const f = document.createElement('iframe');
    f.style.display = 'none';
    f.src = `${location.protocol}//${location.hostname}:${port}/recover.html`;
    const done = (v) => { window.removeEventListener('message', onMsg); f.remove(); resolve(v); };
    const onMsg = (e) => {
      if (!e.data || e.data.type !== 'ca-recover' || String(e.data.port) !== String(port)) return;
      if (!/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(e.origin)) return;
      done(e.data);
    };
    window.addEventListener('message', onMsg);
    setTimeout(() => done(null), 6000);
    document.body.appendChild(f);
  });
}

/**
 * Run once at startup, after the local library is loaded into S.games.
 * games: Map of the local library (updated in place). Returns { recovered, fromDisk }.
 */
export async function startSync(games, { onKv } = {}) {
  info = await ping();
  if (!info) return { recovered: 0, fromDisk: 0 };
  const res = { recovered: 0, fromDisk: 0 };

  // 1. libraries stranded on other ports
  const done = (await Store.get('recoveredPorts')) || {};
  const ports = (info.recovery || []).filter((p) => String(p) !== location.port && !done[p]);
  for (const p of ports) {
    const data = await readPort(p);
    if (!data) continue;
    res.recovered += await mergeGames(data.games || [], games, { mirrorToDisk: true });
    const localKv = { settings: await Store.get('settings'), practiceResults: await Store.get('practiceResults') };
    const kv = mergeKv(localKv, data.kv || {});
    for (const [k, v] of Object.entries(kv)) await Store.set(k, v);
    if (onKv && Object.keys(kv).length) onKv(kv);
    done[p] = Date.now();
  }
  if (ports.length) await Store.set('recoveredPorts', done);

  // 2. the copy on disk
  try {
    const r = await fetch('__ca/store/all', { cache: 'no-store' });
    const disk = await r.json();
    res.fromDisk = await mergeGames(disk.games || [], games, { mirrorToDisk: false });
    const localKv = { settings: await Store.get('settings'), practiceResults: await Store.get('practiceResults') };
    for (const k of Object.keys(disk.kv || {})) if (k.startsWith('scout:')) localKv[k] = await Store.get(k);
    const kv = mergeKv(localKv, disk.kv || {});
    for (const [k, v] of Object.entries(kv)) await Store.setLocal(k, v);
    if (onKv && Object.keys(kv).length) onKv(kv);
    // anything only in the browser goes to disk
    const onDisk = new Map((disk.games || []).map((g) => [g.id, g]));
    for (const g of games.values()) if (better(onDisk.get(g.id), g) === g && onDisk.get(g.id) !== g) queue('put', [g]);
    for (const k of ['settings', 'practiceResults']) { const v = await Store.get(k); if (v && !disk.kv?.[k]) queue('kv', [k, v]); }
  } catch (e) { console.warn('disk sync failed', e); }

  setMirror(queue);
  flush();
  return res;
}

function queue(op, args) {
  if (!info) return;
  if (op === 'put') for (const g of args) { pending.put.set(g.id, g); pending.del.delete(g.id); }
  else if (op === 'delete') for (const id of args) { pending.del.add(id); pending.put.delete(id); }
  else if (op === 'kv') {
    const [k, v] = args;
    if (k === 'settings' || k === 'practiceResults' || k.startsWith('scout:')) pending.kv.set(k, v);
  }
  clearTimeout(flushTimer);
  flushTimer = setTimeout(flush, 800);
}

async function flush() {
  const puts = [...pending.put.values()], dels = [...pending.del], kvs = [...pending.kv];
  pending.put.clear(); pending.del.clear(); pending.kv.clear();
  const send = (method, path, body) => fetch(path, { method, headers: { 'Content-Type': 'application/json' }, body });
  try {
    // a few at a time so a big first sync doesn't flood the little server
    for (let i = 0; i < puts.length; i += 8) {
      await Promise.all(puts.slice(i, i + 8).map((g) => send('PUT', `__ca/store/game/${encodeURIComponent(g.id)}`, JSON.stringify(g))));
    }
    await Promise.all(dels.map((id) => send('DELETE', `__ca/store/game/${encodeURIComponent(id)}`)));
    await Promise.all(kvs.map(([k, v]) => send('PUT', `__ca/store/kv/${encodeURIComponent(k)}`, JSON.stringify(v))));
  } catch (e) {
    // launcher gone (e.g. closed): keep the changes for the next attempt
    for (const g of puts) pending.put.set(g.id, g);
    for (const id of dels) pending.del.add(id);
    for (const [k, v] of kvs) pending.kv.set(k, v);
    clearTimeout(flushTimer);
    flushTimer = setTimeout(flush, 10000);
  }
}

// last-chance flush when the tab closes
window.addEventListener('pagehide', () => {
  if (!info) return;
  for (const g of pending.put.values()) fetch(`__ca/store/game/${encodeURIComponent(g.id)}`, { method: 'PUT', body: JSON.stringify(g), keepalive: true }).catch(() => {});
  for (const [k, v] of pending.kv) fetch(`__ca/store/kv/${encodeURIComponent(k)}`, { method: 'PUT', body: JSON.stringify(v), keepalive: true }).catch(() => {});
});
