// Opening names + book detection from the lichess chess-openings database (CC0).
let db = null;
let loading = null;

export const epd = (fen) => fen.split(' ').slice(0, 4).join(' ');

export function loadOpenings() {
  if (db) return Promise.resolve(db);
  if (!loading) {
    // relative to this file, so it also works inside the background worker
    loading = fetch(new URL('../data/openings.json', import.meta.url))
      .then((r) => r.json())
      .then((j) => { db = { named: j.named, book: new Set(j.book) }; return db; })
      .catch(() => { db = { named: {}, book: new Set() }; return db; });
  }
  return loading;
}

export const isBook = (fen) => !!db && db.book.has(epd(fen));
export const openingAt = (fen) => (db && db.named[epd(fen)]) || null;

/** deepest named opening reached along a list of FENs → { eco, name, ply } */
export function identifyOpening(fens) {
  let found = null;
  for (let i = 0; i < fens.length && i < 40; i++) {
    const o = openingAt(fens[i]);
    if (o) found = { eco: o[0], name: o[1], ply: i };
  }
  return found;
}
