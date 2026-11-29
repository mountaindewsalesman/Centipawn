// Builds data/openings.json from the lichess chess-openings TSVs (CC0).
// Output: { named: {epd: [eco, name]}, book: [epd, ...] }  (book = every position on a named line)
import { Chess } from '../vendor/chess.js';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
const dir = fileURLToPath(new URL('.', import.meta.url));
const epd = (fen) => fen.split(' ').slice(0, 4).join(' ');
const named = {}, book = new Set();
for (const f of ['a', 'b', 'c', 'd', 'e']) {
  const rows = fs.readFileSync(dir + f + '.tsv', 'utf8').trim().split('\n').slice(1);
  for (const row of rows) {
    const [eco, name, pgn] = row.split('\t');
    const c = new Chess();
    for (const tok of pgn.split(/\s+/)) {
      if (/^\d+\./.test(tok)) continue;
      c.move(tok);
      book.add(epd(c.fen()));
    }
    const k = epd(c.fen());
    // prefer the shorter (more general) name if several lines transpose into the same position
    if (!named[k] || name.length < named[k][1].length) named[k] = [eco, name];
  }
}
fs.writeFileSync(dir + '../data/openings.json', JSON.stringify({ named, book: [...book] }));
console.log(Object.keys(named).length, 'named,', book.size, 'book positions');
