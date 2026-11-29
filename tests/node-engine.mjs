// Node stand-in for js/engine.js's EnginePool: runs the same vendored Stockfish 19 lite build as child processes
// (it doubles as a UCI command-line program under Node), with an optional JSON cache so test runs are repeatable
// and need no engine at all once the cache is filled. No dependencies beyond Node itself.
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENGINE = join(ROOT, 'vendor/stockfish/stockfish-19-lite-single.js');

function parseInfo(line) {
  const t = line.split(' ');
  const info = { multipv: 1, depth: 0, pv: [] };
  for (let i = 1; i < t.length; i++) {
    switch (t[i]) {
      case 'depth': info.depth = +t[++i]; break;
      case 'multipv': info.multipv = +t[++i]; break;
      case 'score':
        if (t[i + 1] === 'cp') info.cp = +t[i + 2];
        else if (t[i + 1] === 'mate') info.mate = +t[i + 2];
        i += 2;
        break;
      case 'pv': info.pv = t.slice(i + 1); i = t.length; break;
    }
  }
  if (info.cp === undefined && info.mate === undefined) return null;
  return info;
}

class NodeEngine {
  constructor() {
    this.p = spawn(process.execPath, [ENGINE], { stdio: ['pipe', 'pipe', 'ignore'] });
    this.buf = '';
    this.listeners = new Set();
    this.p.stdout.on('data', (d) => {
      this.buf += d.toString();
      let k;
      while ((k = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, k).trim();
        this.buf = this.buf.slice(k + 1);
        for (const fn of [...this.listeners]) fn(line);
      }
    });
    this.ready = (async () => {
      const ok = this.waitFor((l) => l === 'uciok');
      this.send('uci');
      await ok;
      this.send('setoption name Hash value 32');
      const r = this.waitFor((l) => l === 'readyok');
      this.send('isready');
      await r;
    })();
  }
  send(c) { this.p.stdin.write(c + '\n'); }
  waitFor(pred) {
    return new Promise((res) => {
      const fn = (l) => { if (pred(l)) { this.listeners.delete(fn); res(l); } };
      this.listeners.add(fn);
    });
  }
  async analyse(job) {
    await this.ready;
    const lines = [];
    const onLine = (line) => {
      if (!line.startsWith('info ') || !line.includes(' pv ') || line.includes('lowerbound') || line.includes('upperbound')) return;
      const info = parseInfo(line);
      if (info) lines[info.multipv - 1] = info;
    };
    this.listeners.add(onLine);
    const done = this.waitFor((l) => l.startsWith('bestmove'));
    this.send('ucinewgame');
    this.send('setoption name MultiPV value ' + (job.multipv || 1));
    this.send('position fen ' + job.fen + (job.moves && job.moves.length ? ' moves ' + job.moves.join(' ') : ''));
    this.send('go depth ' + (job.depth || 16));
    const best = await done;
    this.listeners.delete(onLine);
    return { lines: lines.filter(Boolean), bestmove: best.split(' ')[1] };
  }
  quit() { try { this.send('quit'); } catch {} setTimeout(() => this.p.kill(), 200); }
}

/** EnginePool-compatible: analyse(job) → { lines, bestmove }. cacheFile: JSON cache path (read + written). */
export class NodePool {
  constructor({ size = Math.max(1, Math.min(os.cpus().length, 8)), cacheFile = null, offline = false } = {}) {
    this.size = size;
    this.workers = [];
    this.queue = [];
    this.cacheFile = cacheFile;
    this.offline = offline;
    this.cache = cacheFile && existsSync(cacheFile) ? JSON.parse(readFileSync(cacheFile, 'utf8')) : {};
    this.dirty = false;
    this.misses = 0;
  }
  key(job) {
    return `${job.fen}|${(job.moves || []).join(' ')}|d${job.depth || 16}|m${job.multipv || 1}`;
  }
  analyse(job) {
    const k = this.key(job);
    if (this.cache[k]) return Promise.resolve(structuredClone(this.cache[k]));
    if (this.offline) return Promise.reject(new Error('not in engine cache (run without --offline): ' + k));
    this.misses++;
    return new Promise((resolve, reject) => {
      this.queue.push({ job, k, resolve, reject });
      this.pump();
    });
  }
  pump() {
    while (this.workers.length < this.size) this.workers.push({ e: new NodeEngine(), busy: false });
    for (const w of this.workers) {
      if (w.busy || !this.queue.length) continue;
      const t = this.queue.shift();
      w.busy = true;
      w.e.analyse(t.job).then((r) => {
        // keep cached lines compact, like the app does for stored reviews
        for (const l of r.lines) l.pv = l.pv.slice(0, 12);
        this.cache[t.k] = r;
        this.dirty = true;
        t.resolve(structuredClone(r));
      }, t.reject).finally(() => { w.busy = false; this.pump(); });
    }
  }
  save() {
    if (!this.cacheFile || !this.dirty) return;
    mkdirSync(dirname(this.cacheFile), { recursive: true });
    const sorted = Object.fromEntries(Object.keys(this.cache).sort().map((k) => [k, this.cache[k]]));
    writeFileSync(this.cacheFile, JSON.stringify(sorted));
    this.dirty = false;
  }
  close() { for (const w of this.workers) w.e.quit(); this.workers = []; }
}

/** make fetch() of the app's own data files (openings.json) work under Node */
export function patchFileFetch() {
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, ...rest) => {
    const u = String(url);
    if (u.startsWith('file:')) {
      const body = readFileSync(fileURLToPath(u), 'utf8');
      return { ok: true, status: 200, json: async () => JSON.parse(body), text: async () => body };
    }
    return orig(url, ...rest);
  };
}
