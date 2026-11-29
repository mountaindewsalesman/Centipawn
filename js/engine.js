// Stockfish (WASM, runs locally in the browser) wrapped as a small worker pool.
// Each worker is a single-threaded engine; game analysis spreads positions across workers.

const ENGINE_URL = 'vendor/stockfish/stockfish-19-lite-single.js';

class EngineWorker {
  constructor() {
    this.worker = new Worker(ENGINE_URL);
    this.listeners = new Set();
    this.worker.onmessage = (e) => {
      const line = typeof e.data === 'string' ? e.data : String(e.data);
      for (const fn of this.listeners) fn(line);
    };
    this.busy = false;
    this.ready = this._init();
  }

  send(cmd) { this.worker.postMessage(cmd); }

  waitFor(predicate) {
    return new Promise((resolve) => {
      const fn = (line) => { if (predicate(line)) { this.listeners.delete(fn); resolve(line); } };
      this.listeners.add(fn);
    });
  }

  async _init() {
    const ok = this.waitFor((l) => l === 'uciok');
    this.send('uci');
    await ok;
    this.send('setoption name Hash value 32');
    this.send('setoption name UCI_ShowWDL value false');
    const ready = this.waitFor((l) => l === 'readyok');
    this.send('isready');
    await ready;
  }

  /**
   * Analyse one position.
   * job: { fen, moves?: [uci], depth?, movetime?, multipv?, searchmoves?: [uci], onInfo?(lines, depth) }
   * (searchmoves limits the search to those root moves — with multipv ≥ their number, each gets its own line)
   * resolves { lines: [{ multipv, depth, cp|mate (side-to-move POV), pv: [uci] }], bestmove }
   */
  async analyse(job) {
    await this.ready;
    this.busy = true;
    const multipv = job.multipv || 1;
    const lines = [];
    let lastDepth = 0;
    const onLine = (line) => {
      if (!line.startsWith('info ') || !line.includes(' pv ')) return;
      if (line.includes('lowerbound') || line.includes('upperbound')) return;
      const info = parseInfo(line);
      if (!info) return;
      lines[info.multipv - 1] = info;
      if (info.multipv === 1) lastDepth = info.depth;
      if (job.onInfo) job.onInfo(lines.filter(Boolean).map((l) => ({ ...l })), lastDepth);
    };
    this.listeners.add(onLine);
    const done = this.waitFor((l) => l.startsWith('bestmove'));
    this.send('setoption name MultiPV value ' + multipv);
    this.send('position fen ' + job.fen + (job.moves && job.moves.length ? ' moves ' + job.moves.join(' ') : ''));
    const only = job.searchmoves && job.searchmoves.length ? ' searchmoves ' + job.searchmoves.join(' ') : '';
    if (job.infinite) this.send('go infinite' + only);
    else if (job.movetime) this.send('go movetime ' + job.movetime + (job.depth ? ' depth ' + job.depth : '') + only);
    else this.send('go depth ' + (job.depth || 16) + only);
    const best = await done;
    this.listeners.delete(onLine);
    this.busy = false;
    const out = lines.filter(Boolean);
    return { lines: out, bestmove: best.split(' ')[1] };
  }

  stop() { this.send('stop'); }
  newGame() { this.send('ucinewgame'); }
  terminate() { this.worker.terminate(); }
}

function parseInfo(line) {
  const t = line.split(' ');
  const info = { multipv: 1, depth: 0, pv: [] };
  for (let i = 1; i < t.length; i++) {
    switch (t[i]) {
      case 'depth': info.depth = +t[++i]; break;
      case 'multipv': info.multipv = +t[++i]; break;
      case 'nodes': info.nodes = +t[++i]; break;
      case 'nps': info.nps = +t[++i]; break;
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

export class EnginePool {
  constructor(size) {
    this.size = Math.max(1, size);
    this.workers = [];
    this.queue = [];
    this.generation = 0;
  }

  static defaultSize() {
    const hc = navigator.hardwareConcurrency || 4;
    return Math.max(1, Math.min(hc - 1, 8));
  }

  _ensure() {
    while (this.workers.length < this.size) this.workers.push(new EngineWorker());
  }

  resize(n) {
    this.size = Math.max(1, n);
    while (this.workers.length > this.size) {
      const w = this.workers.pop();
      w.terminate();
    }
  }

  /** queue a job; resolves with the analysis result. priority jobs (interactive) jump the queue */
  analyse(job, { priority = false } = {}) {
    this._ensure();
    return new Promise((resolve, reject) => {
      const task = { job, resolve, reject, gen: this.generation, priority };
      if (priority) {
        const i = this.queue.findIndex((t) => !t.priority);
        this.queue.splice(i < 0 ? this.queue.length : i, 0, task);
      } else this.queue.push(task);
      this._pump();
    });
  }

  /** start the first engine so the UI can show it's ready */
  async warm() {
    this._ensure();
    await this.workers[0].ready;
  }

  _pump() {
    for (const w of this.workers) {
      if (w.busy || !this.queue.length) continue;
      const task = this.queue.shift();
      if (task.gen !== this.generation) { task.reject(new Error('cancelled')); this._pump(); return; }
      w.busy = true;
      w.current = task;
      const gen = task.gen;
      w.analyse(task.job).then((r) => {
        // a search stopped by cancelAll returns early with shallow results — don't use them
        if (gen !== this.generation && !task.priority) task.reject(new Error('cancelled'));
        else task.resolve(r);
      }, task.reject).finally(() => { w.current = null; this._pump(); });
    }
  }

  /** drop non-priority work waiting in the queue and stop running searches */
  cancelAll() {
    this.generation++;
    const q = this.queue;
    this.queue = q.filter((t) => t.priority);
    for (const t of this.queue) t.gen = this.generation;
    for (const t of q) if (!t.priority) t.reject(new Error('cancelled'));
    for (const w of this.workers) if (w.busy && !(w.current && w.current.priority)) w.stop();
  }
}

/** A dedicated engine for interactive "live" analysis of the current board position. */
export class LiveEngine {
  constructor() {
    this.w = null;
    this.token = 0;
    this.running = null;
  }

  async start(fen, { multipv = 3, depth = 22, onInfo }) {
    if (!this.w) this.w = new EngineWorker();
    const token = ++this.token;
    if (this.running) { this.w.stop(); await this.running.catch(() => {}); }
    if (token !== this.token) return null;
    const p = this.w.analyse({
      fen, multipv, depth,
      onInfo: (lines, d) => { if (token === this.token) onInfo(lines, d); },
    });
    this.running = p;
    const res = await p;
    if (this.running === p) this.running = null;
    return token === this.token ? res : null;
  }

  async stop() {
    this.token++;
    if (this.running && this.w) { this.w.stop(); await this.running.catch(() => {}); }
  }
}
