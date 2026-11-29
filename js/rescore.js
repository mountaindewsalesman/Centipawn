// Runs buildReview off the main thread (module worker), with an in-page fallback that yields between games.
import { buildReview, REVIEW_VERSION } from './analyzer.js';
import { Store } from './storage.js';
import { S, emit, youColorOf } from './state.js';

let worker = null;
let seq = 0;
const waiting = new Map();

function getWorker() {
  if (worker === null) {
    try {
      worker = new Worker(new URL('./rescore-worker.js', import.meta.url), { type: 'module' });
      worker.onmessage = (e) => {
        const w = waiting.get(e.data.id);
        if (!w) return;
        waiting.delete(e.data.id);
        if (e.data.error) w.reject(new Error(e.data.error)); else w.resolve(e.data.analysis);
      };
      worker.onerror = () => { worker = false; for (const w of waiting.values()) w.fallback(); waiting.clear(); };
    } catch { worker = false; }
  }
  return worker || null;
}

// the review needs to know which side (if any) is *you* for its wording
// (and whether to judge moves human-aware or engine-strict)
const strip = (g) => ({ ...g, analysis: null, _op: undefined, youColor: youColorOf(g), reviewStyle: S.settings.reviewStyle });

/** classify + score a game from engine data without blocking the page */
export function buildReviewAsync(game, positions, depth, analyzedAt) {
  const w = getWorker();
  const local = () => new Promise((res, rej) => setTimeout(() => {
    try { const a = buildReview(strip(game), positions, depth); if (analyzedAt) a.analyzedAt = analyzedAt; res(a); } catch (e) { rej(e); }
  }, 0));
  if (!w) return local();
  return new Promise((resolve, reject) => {
    const id = ++seq;
    waiting.set(id, { resolve, reject, fallback: () => local().then(resolve, reject) });
    w.postMessage({ id, game: strip(game), positions, depth, analyzedAt });
  });
}

let running = false;
let rerunAll = false;
const rerunIds = new Set();
/**
 * re-score saved reviews made by an older version, in the background, one game at a time — or every review (all),
 * or these games (ids: e.g. the ones whose "you" side changed)
 */
export async function rescoreStale(games, { all = false, ids = null } = {}) {
  if (running) { if (all) rerunAll = true; if (ids) for (const id of ids) rerunIds.add(id); return; }
  running = true;
  try {
    const stale = [...games.values()].filter((g) => g.analysis && g.analysis.positions && (all || g.analysis.version !== REVIEW_VERSION || (ids && ids.has(g.id))));
    let batch = [];
    for (let i = 0; i < stale.length; i++) {
      const g = stale[i];
      try {
        const before = g.analysis;
        const next = await buildReviewAsync(g, before.positions, before.depth, before.analyzedAt);
        // a re-analysis (or the human-aware update) may have replaced it meanwhile — keep that one
        if (g.analysis === before) { g.analysis = next; batch.push(g); }
      } catch (e) { console.warn('re-score failed', g.id, e); }
      if (batch.length >= 20 || i === stale.length - 1) {
        if (batch.length) await Store.putGames(batch);
        batch = [];
        emit('games-changed');
      }
    }
  } finally {
    running = false;
    if (rerunAll) { rerunAll = false; rerunIds.clear(); rescoreStale(games, { all: true }); }
    else if (rerunIds.size) { const ids = new Set(rerunIds); rerunIds.clear(); rescoreStale(games, { ids }); }
  }
}
