#!/usr/bin/env node
// Move-classification parity test: runs the app's own review pipeline (js/analyzer.js — the same engine pass and
// classifier the browser uses) on hand-built cases with known / rule-derived chess.com Game Review labels, and
// prints the agreement.
//
//   node tests/classify.mjs              use the engine cache (tests/fixtures/engine-cache.json), run Stockfish for misses
//   node tests/classify.mjs --offline    cache only (fails on a miss) — fast, no engine
//   node tests/classify.mjs -v           print the numbers behind every verdict
//   node tests/classify.mjs --only great run the cases whose id or expected label contains "great"
//   node tests/classify.mjs --depth 18   engine depth (default 16; the cache is per depth)
//   node tests/classify.mjs --root DIR   classify with another checkout's js/ (e.g. an older version) for comparison
//
// Exit code 1 when agreement drops below --min (default 0, i.e. report only).
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { NodePool, patchFileFetch } from './node-engine.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const opt = (f, d) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : d; };
const depth = +opt('--depth', 16);
const only = opt('--only', null);
const verbose = flag('-v') || flag('--verbose');
const minAgree = +opt('--min', 0);

patchFileFetch();
const root = resolve(opt('--root', join(HERE, '..')));
const imp = (p) => import(pathToFileURL(join(root, p)).href);
const { Chess } = await import('../vendor/chess.js');
const { evaluatePositions, buildReview } = await imp('js/analyzer.js');
const { loadOpenings } = await imp('js/openings.js');
const { winFor } = await imp('js/evals.js');
await loadOpenings();

const cases = JSON.parse(readFileSync(join(HERE, 'classify-cases.json'), 'utf8')).cases
  .filter((c) => !only || c.id.includes(only) || [].concat(c.expect || []).some((e) => e.includes(only)));
const pool = new NodePool({ cacheFile: join(HERE, 'fixtures/engine-cache.json'), offline: flag('--offline') });

/** case → game record (same shape as js/games.js builds) */
function gameOf(c) {
  const chess = new Chess(c.fen || undefined);
  const startFen = chess.fen();
  const sans = c.moves.replace(/\d+\.(\.\.)?/g, ' ').trim().split(/\s+/).filter(Boolean);
  const moves = sans.map((san) => {
    const m = chess.move(san);
    return { san: m.san, uci: m.lan, from: m.from, to: m.to, color: m.color, piece: m.piece, captured: m.captured || null, before: m.before, after: m.after, clock: null };
  });
  return { id: c.id, startFen, moves, timeControl: '', reviewStyle: c.style || 'engine' };
}

const fmt = (e) => (e.mate !== undefined ? `M${e.mate}` : (e.cp / 100).toFixed(2));
let agree = 0, total = 0;
const byExpect = {};
const rows = [];
for (const c of cases) {
  const game = gameOf(c);
  const judge = (c.judge || game.moves.length) - 1;
  const g = { ...game, moves: game.moves.slice(0, judge + 1) };
  let positions;
  try { positions = await evaluatePositions(g, pool, { depth }); } catch (e) { console.error(c.id, e.message); process.exitCode = 2; continue; }
  const rev = buildReview(g, positions, depth);
  const r = rev.moves[judge];
  const expect = [].concat(c.expect);
  const ok = expect.includes(r.cls) && !(c.not || []).includes(r.cls);
  total++; if (ok) agree++;
  const key = expect.join('|');
  byExpect[key] = byExpect[key] || { n: 0, ok: 0 };
  byExpect[key].n++; if (ok) byExpect[key].ok++;
  const P = positions[judge];
  const m = g.moves[judge];
  const second = P.lines[1] ? winFor(P.lines[1].eval, m.color) : null;
  rows.push(`${ok ? 'ok  ' : 'FAIL'} ${c.id.padEnd(30)} ${m.san.padEnd(8)} got ${r.cls.padEnd(10)} want ${key}` +
    (verbose || !ok ? `\n       best ${r.bestUci} ${fmt(P.lines[0] ? P.lines[0].eval : P.eval)} (win ${r.bestWin.toFixed(1)})` +
      ` · 2nd ${P.lines[1] ? P.lines[1].pv[0] + ' ' + fmt(P.lines[1].eval) + ' (win ' + second.toFixed(1) + ')' : '–'}` +
      ` · played ${fmt(r.playedEval)} (win ${r.playedWin.toFixed(1)}) loss ${r.loss}` +
      (r.why ? ` · ${r.why}` : '') + (c.note ? `\n       ${c.note}` : '') : ''));
}
pool.save();
pool.close();

console.log(rows.join('\n'));
console.log('\nby expected label:');
for (const [k, v] of Object.entries(byExpect)) console.log(`  ${k.padEnd(22)} ${v.ok}/${v.n}`);
console.log(`\nagreement: ${agree}/${total} (${total ? (100 * agree / total).toFixed(1) : 0}%) at depth ${depth}${pool.misses ? ` — ${pool.misses} new engine searches cached` : ''}`);
if (total && 100 * agree / total < minAgree) process.exitCode = 1;
