// Analysis job queue: one game at a time, each game spread across all engine workers.
import { S, emit, toast } from './state.js';
import { Store } from './storage.js';
import { analyzeGame, addHumanData } from './analyzer.js';

const queue = [];
let running = null;

export const jobState = () => ({ running, queued: queue.length });
export const isQueued = (id) => (running && running.id === id) || queue.some((q) => q.id === id);
/** 'analyze' or 'human' (adding human-aware data to an older review), for a queued or running game */
export const jobKind = (id) => (running && running.id === id ? running.kind : (queue.find((q) => q.id === id) || {}).kind) || null;

/**
 * add games to the analysis queue; `front` = the user is waiting on this one.
 * kind 'human' only adds the human-aware data (Maia + a few engine searches) to an existing review.
 */
export function enqueue(ids, { depth, front = false, kind = 'analyze' } = {}) {
  const d = depth || S.settings.batchDepth;
  const items = ids.filter((id) => !isQueued(id)).map((id) => ({ id, depth: d, front, kind }));
  if (front) {
    // re-queue at the front even if it was waiting in the batch
    for (const id of ids) { const i = queue.findIndex((q) => q.id === id); if (i >= 0) queue.splice(i, 1); }
    queue.unshift(...ids.filter((id) => !(running && running.id === id)).map((id) => ({ id, depth: d, front, kind })));
  } else queue.push(...items);
  emit('job');
  pump();
}

export function cancelJobs() {
  queue.length = 0;
  if (running) running.cancelled = true;
  S.pool.cancelAll();
  emit('job');
}

let pumping = false;
async function pump() {
  if (pumping) return;
  pumping = true;
  while (queue.length) {
    const { id, depth, front, kind } = queue.shift();
    const g = S.games.get(id);
    if (!g || !g.moves.length) continue;
    if (kind === 'human' && (!g.analysis || !g.analysis.positions)) continue;
    running = { id, progress: 0, depth, kind, label: `${g.white} vs ${g.black}` };
    emit('job');
    try {
      const onProgress = (p) => { if (running) { running.progress = p; emit('job-progress', { id, p }); } };
      const rev = kind === 'human'
        ? await addHumanData(g, S.pool, { priority: front, onProgress })
        : await analyzeGame(g, S.pool, { depth, priority: front, onProgress, human: true }); // human data for every style, so switching styles is instant
      if (running && running.cancelled) throw new Error('cancelled');
      g.analysis = rev;
      if (S.games.has(id)) await Store.putGame(g);
      emit('game-updated', g);
    } catch (e) {
      if (e.message !== 'cancelled') { console.error(e); toast(`Analysis failed for ${g.white} vs ${g.black}: ${e.message}`, 'err'); }
    }
    running = null;
    emit('job');
  }
  pumping = false;
}
