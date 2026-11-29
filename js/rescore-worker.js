// Background thread for the CPU-heavy part of a review (classifying moves, explanations, scoring), so the page
// never freezes — used after engine analysis and when saved reviews need re-scoring after an app update.
import { buildReview } from './analyzer.js';
import { loadOpenings } from './openings.js';

const ready = loadOpenings();

self.onmessage = async (e) => {
  const { id, game, positions, depth, analyzedAt } = e.data;
  await ready;
  try {
    const analysis = buildReview(game, positions, depth);
    if (analyzedAt) analysis.analyzedAt = analyzedAt;
    self.postMessage({ id, analysis });
  } catch (err) {
    self.postMessage({ id, error: String(err && err.message || err) });
  }
};
