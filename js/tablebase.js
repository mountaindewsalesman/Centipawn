// Endgame tablebase lookups (positions with ≤ 7 pieces) via the free Lichess tablebase API.
// No account or key needed. Perfect information: win / draw / loss with best play, plus distance to mate.
// Requests go out one at a time and are cached; if the service is unreachable everything just returns null.

const API = 'https://tablebase.lichess.ovh/standard?fen=';
const MAX_PIECES = 7;
const cache = new Map(); // key → result | Promise
let chain = Promise.resolve();
let pausedUntil = 0;

/** number of pieces (incl. kings) in a FEN */
export function pieceCount(fen) {
  let n = 0;
  for (const ch of fen.split(' ')[0]) if (/[a-z]/i.test(ch)) n++;
  return n;
}

export const inTablebase = (fen) => pieceCount(fen) <= MAX_PIECES && !/[KQkq]/.test(fen.split(' ')[2] || '-');

/** 'win' | 'draw' | 'loss' for the side the category belongs to */
export function outcomeOf(category) {
  if (!category) return null;
  if (/^(win|syzygy-win|maybe-win)$/.test(category)) return 'win';
  if (/^(loss|syzygy-loss|maybe-loss)$/.test(category)) return 'loss';
  if (/^(draw|cursed-win|blessed-loss)$/.test(category)) return 'draw';
  return null;
}
// a move's dtm counts from after the move; +1 ply to count from before it
const afterMove = (dtm) => (dtm == null ? null : Math.abs(dtm) + 1);
const flip = (o) => (o === 'win' ? 'loss' : o === 'loss' ? 'win' : o);

/**
 * Probe a position. Returns null when it has too many pieces or the service can't be reached, else
 * { outcome, category, dtm, dtz, moves: [{ uci, san, outcome, dtm, dtz }] }
 * where `outcome` is for the side to move, and each move's outcome is for the side that plays it.
 */
export function probe(fen) {
  if (!inTablebase(fen)) return Promise.resolve(null);
  const key = fen.split(' ').slice(0, 4).join(' ');
  if (cache.has(key)) return Promise.resolve(cache.get(key));
  const p = (chain = chain.then(() => fetchOne(key), () => fetchOne(key))).then((r) => {
    cache.set(key, r);
    if (cache.size > 2000) cache.delete(cache.keys().next().value);
    return r;
  });
  cache.set(key, p);
  return p;
}

/** synchronous peek at an already-fetched result (or undefined) */
export function cached(fen) {
  const v = cache.get(fen.split(' ').slice(0, 4).join(' '));
  return v instanceof Promise ? undefined : v;
}

async function fetchOne(key, tries = 0) {
  if (Date.now() < pausedUntil) return null;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(API + encodeURIComponent(key + ' 0 1'), { signal: ctl.signal });
    if (r.status === 429) {
      // rate limited: Lichess asks clients to wait a minute
      if (tries) { pausedUntil = Date.now() + 60000; return null; }
      await new Promise((res) => setTimeout(res, 3000));
      return fetchOne(key, tries + 1);
    }
    if (!r.ok) return null;
    const d = await r.json();
    const outcome = outcomeOf(d.category);
    if (!outcome && !d.checkmate && !d.stalemate) return null;
    return {
      outcome: d.checkmate ? 'loss' : d.stalemate ? 'draw' : outcome,
      category: d.category,
      dtm: d.dtm ?? null,
      dtz: d.dtz ?? null,
      moves: (d.moves || []).map((m) => ({ uci: m.uci, san: m.san, outcome: m.checkmate ? 'win' : m.stalemate ? 'draw' : flip(outcomeOf(m.category)), dtm: m.checkmate ? 1 : afterMove(m.dtm ?? null), dtz: m.dtz ?? null })),
    };
  } catch {
    pausedUntil = Date.now() + 15000; // offline: don't hammer
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** a tablebase result as an eval from White's side: mate in N when known, else a decided win, or a draw */
export function tbEval(res, fen) {
  if (!res) return null;
  if (res.outcome === 'draw') return { cp: 0, draw: true, tb: true };
  const whiteWins = (res.outcome === 'win') === (fen.split(' ')[1] === 'w');
  const s = whiteWins ? 1 : -1;
  if (res.dtm) return { mate: s * Math.ceil(Math.abs(res.dtm) / 2), tb: true };
  return { cp: s * 2000, label: 'Win', decided: true, tb: true };
}

const RANK = { win: 2, draw: 1, loss: 0 };
/** how much worse is outcome b than a (for the same side)? 0 = same, 1 = one step (win→draw), 2 = win→loss */
export const drop = (a, b) => (a && b ? Math.max(0, RANK[a] - RANK[b]) : 0);

/** "mate in 12" / "winning" / "drawn" / "losing" — from the point of view of the side the result is for */
export function describe(outcome, dtm) {
  if (outcome === 'win') return dtm ? `mate in ${Math.ceil(Math.abs(dtm) / 2)}` : 'winning';
  if (outcome === 'loss') return dtm ? `mated in ${Math.ceil(Math.abs(dtm) / 2)}` : 'losing';
  return 'a draw';
}

/** the best moves (the ones that keep the best outcome); fastest win / slowest loss first */
export function bestMoves(res) {
  if (!res || !res.moves.length) return [];
  const top = res.moves[0].outcome;
  return res.moves.filter((m) => m.outcome === top);
}

/**
 * Judge one move with the tablebase. `res` is probe(fenBefore). Returns null if the move isn't covered, else
 * { before, after, drop, best, text } — outcomes for the mover, and a sentence explaining it.
 */
export function judgeWithTablebase(res, uci, san, { noSpoiler = false } = {}) {
  if (!res || !res.moves.length) return null;
  const mv = res.moves.find((m) => m.uci === uci);
  if (!mv) return null;
  const best = bestMoves(res);
  const b = best[0];
  const d = drop(res.outcome, mv.outcome);
    let text;
  if (d) {
    text = `The tablebase (perfect play) says ${san} throws away ${res.outcome === 'win' ? 'the win' : 'the draw'}: the position is now ${mv.outcome === 'draw' ? 'a draw' : 'lost'}.`;
    if (b && noSpoiler) text += ` There ${best.length === 1 ? 'is a move' : `are ${best.length} moves`} that still ${res.outcome === 'win' ? 'win' + (best.length === 1 ? 's' : '') : 'hold' + (best.length === 1 ? 's' : '') + ' the draw'} — find ${best.length === 1 ? 'it' : 'one'}.`;
    else if (b) text += ` ${b.san} ${res.outcome === 'win' ? `wins (${describe('win', b.dtm)})` : 'holds the draw'}${best.length > 1 ? `, as ${best.length === 2 ? 'does' : 'do'} ${best.slice(1, 3).map((x) => x.san).join(' and ')}` : ''}.`;
  } else if (mv.outcome === 'win') {
    const fastest = !noSpoiler && b && b.uci !== uci && b.dtm && mv.dtm && Math.abs(b.dtm) < Math.abs(mv.dtm) - 4;
    text = `The tablebase confirms it's still winning (${describe('win', mv.dtm)}).${fastest ? ` ${b.san} was quicker (${describe('win', b.dtm)}).` : ''}`;
  } else if (mv.outcome === 'draw') text = `The tablebase confirms it's still a draw with best play.`;
  else text = `The position was already lost with perfect play; ${san} doesn't change that.`;
  return { before: res.outcome, after: mv.outcome, drop: d, best, text };
}
