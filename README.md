# Centipawn

A free, private, chess.com-style **Game Review** that runs entirely on your own computer.
No accounts, no API keys, no uploads — Stockfish 19 runs locally in your browser.

## Start it

**Open https://mountaindewsalesman.github.io/centipawn/** — nothing to install. Stockfish runs in your browser
and your library is stored in that browser (IndexedDB).

### Publishing the site (repo owner, once)

1. Push to `main`. The workflow in `.github/workflows/pages.yml` deploys the repo root.
2. On GitHub: **Settings → Pages → Source: GitHub Actions**.
3. After the first run the site is live at `https://<user>.github.io/centipawn/`.

### Run it locally

```
python3 -m http.server
```

then open <http://localhost:8000>. Opening `index.html` straight from the file system does not work (browsers block
ES modules and workers on `file://`); the app tells you so.

### Moving data from the old launcher version

Older versions kept a copy of your library in `~/.chess-analyzer`. Zip that folder (it contains `games/` and `kv/`),
open the site, then **Settings → Your data → Import save file** and pick the zip (or **Import folder…** and pick the
folder itself). Choose Merge or Replace.

### chess.com import on filtered networks

Some school and work networks run a web filter (Securly and the like) that reroutes the browser's requests to
`api.chess.com`. The filter allows the data, but the browser can't read the rerouted reply, so **Fetch games** says it
couldn't reach chess.com. The fix is a free relay that runs under your own Google account:

1. Go to [script.google.com](https://script.google.com) → **New project**, and replace everything in `Code.gs` with
   [`tools/chess-relay.gs`](tools/chess-relay.gs).
2. **Deploy → New deployment →** type **Web app**. Set *Execute as*: **Me** and *Who has access*: **Anyone**, then click
   **Deploy**. The first time, Google asks you to authorize it: **Advanced → Go to project → Allow**.
3. Copy the **Web app URL** (it ends in `/exec`) into Centipawn under **⚙ Settings → chess.com relay**, then click
   **Save**.

The relay only fetches public chess.com and lichess game data, keeps nothing, and is used only when the direct request
fails. If you don't want to set one up, use chess.com's own archive page (*Download* → PGN), then **Open file…**.

## Share it with friends

Send them the link. Each person's games and analyses live in their own browser; use **Export save file** to move or
back them up.

## What it does

**Import**
- **chess.com**: type a username and the number of days → pulls those games from the public API.
- **lichess**: username + days, or paste a single lichess game link.
- **PGN** (one or many games), **FEN** positions, or **files** — paste, use *Open file…*, or drag & drop anywhere.
  You can also just press ⌘V/Ctrl+V on the page.
- **A screenshot of a board** (chess.com, lichess, a book diagram…): paste it (⌘V/Ctrl+V on the Games or Analysis
  page), drop the image, or use *From screenshot…* (Games tab, and the ⋯ menu on the Analysis page). The board is
  found and every square recognized in your browser — nothing is uploaded — then a dialog shows the position on an
  editable board (click a square, then a piece; right-click empties it; squares the reader wasn't sure about are
  outlined), with the side to move (White by default: a screenshot can't show it), *Flip board*, castling rights
  guessed from the king and rook squares, a legality check and the FEN. *Open in analysis* opens it on the board.
  The recognizer is a tiny network (~125 KB, loaded only when used) trained on synthetic boards drawn with
  open-licensed piece sets; see [`tools/train-board-reader/`](tools/train-board-reader/README.md).

**Review** (per game)
- Accuracy % per player, estimated Elo for the game, average centipawn loss, accuracy by game phase.
- Every move classified: **Brilliant !!, Great !, Best ★, Excellent, Good, Book, Inaccuracy ?!, Mistake ?, Miss ✕, Blunder ??, Forced**.
- **Move judgement** — three styles (Settings → *Move judgement*, or the *Re-analyze…* dialog). Every analysis keeps
  what all three need, so switching is instant (a re-score, no new engine work), and the explanations are written the
  same way in all three; only the verdicts differ.
  - **Objective** (default): Stockfish's verdict, with one exception — a better move, or an engine refutation, that
    needs a move even **2700-rated players** play less than 1 time in 100 is *engine-only* and doesn't count against
    you. "How often 2700-rated players play it" comes from **Maia** (a network trained on millions of human games,
    running locally) at the top of its reliable range (above ~3000 its predictions fall apart). Lines short enough
    for anyone to calculate (winning material within 3 plies, mate in 1–2) always count. Same bar for every game and
    every rating, so the same move always gets the same verdict and your counts stay comparable over time.
  - **Relative to the players' ratings**: every candidate is weighed by how often players *at the rating of whoever
    has to find it* play it (Maia at that rating), so an error counts less when the better move — or the punishment —
    is something players at that level rarely see. Gentler, but the same move can be judged differently at different
    ratings.
  - **Engine-strict**: like chess.com — every engine preference counts (the explanations still describe the line a
    human would play, and mention the engine's own line).
  Softened moves get a small ⚙ marker and their own list in the summary. "Great" also needs the move not to be
  automatic (for strong players in Objective, for players at that rating in Relative). Accuracy, ACPL and estimated
  Elo are pure engine in every style.
- **How hard it was at your level** is reported separately and never changes a verdict: "within reach (39% of players
  around 500 find it)", "a stretch", or "hard at this level, but 40% of 2700-rated players find it — a pattern worth
  learning".
- A plain-English **coach** explanation for each move: what the opponent was **threatening** (and whether your move
  dealt with it), what it hangs, what tactic it allows or misses (forks, pins, skewers, discovered attacks, mate
  threats — also a few moves deep into a line), what material the better line wins, structural consequences when
  there's no tactic (king stuck in the center, doubled/isolated pawns, a passed pawn for the opponent, falling behind
  in development…), and what the better move was. Lines are only shown as far as they matter — to where they win
  their material or mate — and when the engine's own line is engine-only, the explanation uses the line a strong
  human would actually play (and says so).
- Under the explanation: up to three **lines** (Punishment / Better / Threat / Engine-only…) — click one to play it
  through on the mini board, which stops at the point where it pays off — and **what players around your rating play
  here**, with your move and the engine's marked and how often 2700-rated players play them.
- **The review column**: game info at the top, then the evaluation graph, then three tabs — **Review**, **In depth**,
  **Explorer** — whose content scrolls in the space below (the tab bar never moves).
- **Review** is the main tab. At the start position it is the **summary of the game**: accuracy, estimated Elo and
  ACPL, the **lessons from this game** (your two or three costliest kinds of error — e.g. "Ignored a threat: 9.f3,
  39.a4" — with what they cost and a tip, and a *Drill these positions* button that opens them in Practice), how many
  moves of each kind, how the game went, the turning points (click to jump), what to work on, accuracy
  by phase, the clock, all key moments and any engine-only moments. On a move it is that move's **explanation**, then
  a short *More about this move* list with what the explanation doesn't already say — the numbers behind its label,
  whether only one move worked, what happened next, the clock if it mattered, and the lesson.
- **In depth** (the second tab, or *Full breakdown ▸* under a move's explanation), with a
  *This move / Whole game* switch: everything about the move on the board —
  why it got its label (winning chances, expected points, centipawns, the thresholds and which special rule applied,
  and what all three judgement styles say), the position before it (material, both kings, development, pawn
  structure, hanging / undefended / pinned pieces, the opponent's threat, whether it was a critical moment), what the
  move does (everything it attacks, defends, gives up; castling rights; how popular it is at your level and among
  2700-rated players; the time spent against your average), every candidate move with its evaluation and how often
  people play it, each line move by move (what every move does, and where it ends up), what happened next (was it
  punished, was an opponent's error punished), its place in the game (trend, how many errors so far, turning points),
  opening-explorer statistics, endgame notes and a takeaway. *Whole game* (also *Full game report ▸* in the game summary, and
  what it shows at the start position) is the **game report**: overview, opening, who was better when, turning points, errors by phase, errors
  that went unpunished, what the errors had in common (with tips), the clock, and how it ended.
- Older reviews are updated automatically when you open them (Maia plus a few engine searches per mistake; the engine
  pass is kept), or all at once with *Update older reviews* on the Games tab. Until then they keep their old verdicts.
- **Re-analyze…** (Games tab, also for selected games): pick the games (selected / shown / all), the judgement style,
  and either *refresh the human data and explanations* (keeps the engine analysis, ~5 s a game) or a *full
  re-analysis* at a depth of your choice. It runs in the background; *Stop* in the top bar cancels.
- Board overlays you can toggle: best-move arrow, threat/refutation arrows, hanging pieces, pins, undefended
  pieces, pieces attacked by cheaper ones, and live engine lines (top 3). Press **Space** to play the engine's best move.
- **Explorer** (the third tab):
  - In the opening it shows what Lichess players chose in this position — how often each move was played and how
    White / draw / Black scored — filterable by rating band. Click a move to play it. This works offline: it's a
    built-in tree from millions of rated Lichess games.
  - With 7 or fewer pieces on the board it switches to the **endgame tablebase**: the exact result with perfect play
    (win / draw / loss, and mate-in-N) for every move. The coach also says when a game move threw away a win or a
    draw. This part needs internet (it asks the free Lichess tablebase; no account).
- Clickable evaluation graph, eval bar, clocks and time spent per move (from chess.com / lichess clock data).
- **Click any line in an explanation** (e.g. “7...Nd7 8.Nf3 Bxf3…”) to open it on a floating mini board: step
  through it, see the engine's evaluation and best continuation, and play your own moves there (each one is
  evaluated and labeled). *Open on main board* continues it as a variation. *See the better move* and
  *Why it's bad* open the same mini board.
- Play any move on the main board to explore — your move is instantly evaluated and explained. The move list is a
  **tree**: one half-move per row, and every line you try branches off the move it starts from, nested like folders
  in a file explorer (branches can branch again, and several can leave the same move). Each move gets its badge and
  eval. ← goes back up the tree, → follows the line you're on (side branches are entered by clicking). Every move
  has a ✕ (delete it and everything after it), and **Delete / Backspace** or *✕ Delete line* removes the whole line
  you're on and takes you back to the line it branched from.
- **Find it yourself**: on any mistake, try to find the better move on your own (with hint / solution).
- Right-click (drag) to draw your own arrows and circles (Shift = red, Ctrl/⌘ = blue, Alt = green).
- Keyboard: ← → step, ↑ ↓ start/end, F flip, Space plays the best move (as on chess.com), Esc leave a variation.

**Library**
- Filter by time control (bullet/blitz/rapid/classical/daily), period (last 7/30/90/365 days), result, colour, search,
  and by move type: only games where you played a **Brilliant**, **Great**, **Blunder** or **Miss** move. The
  *Highlights* column shows your !! and ! moves — click one to jump straight to it.
- Click any column header to sort (click again to reverse): date, opponent rating, result, type, opening, moves,
  accuracy, opponent accuracy, estimated Elo, blunders. Tick games (Shift-click for a range) to analyze, export or delete just those.
- *Analyze unanalyzed* runs the whole list in the background, using all CPU cores.
- *Practice these games*: opens the Practice tab for the games shown.
- chess.com's own accuracy (when the game was reviewed there) is shown next to ours for comparison.

**Play** — play against **Maia**, a neural network trained on millions of human games that plays like a person at
the rating you pick, mistakes included. Ratings are on the **chess.com rapid** scale (400–2500), converted to the Lichess
ratings Maia was trained on with the [ChessGoals survey](https://chessgoals.com/rating-comparison/) (July 2026).
The same bot plays worse with less time, like people do: in blitz and bullet it plays about 180 Lichess points weaker
(the typical gap between the same person's blitz and rapid ratings), and when its own clock runs low it gets weaker
again — scaled from a [study of 336 million chess.com blitz moves](https://www.chess.com/blog/Jordi641/hunting-for-context-in-336-million-blitz-moves),
where blunder rates rise sharply below 30 seconds and again below 10 (a 2000 blunders like an ~900 in the last 10 s).
Styles: *Natural*, *Steady* (sticks to the most typical moves), *Wild* (more erratic), *Aggressive* (checks, captures,
king attacks) and *Solid* (castles, trades, keeps it simple). Optional clock (1+0 up to 30+0, with increment); the bot
either takes human-like thinking time or, with *Bot moves instantly*, replies right away. Optional live Stockfish
analysis (eval bar, best line, arrow — switch it on or off mid-game), **premoves** (queue as many moves as you like
while Maia thinks — the board shows your pieces where they'll end up, squares tinted red; each is played the moment
Maia moves if it's legal, otherwise the chain is cancelled; right-click or Esc cancels), take-backs in untimed games, draw offers (Maia
accepts when it isn't better) and resigning. When the game ends, *Analyze this game* saves it to your library (with
clock times) and opens the full review. Maia runs on your computer (a 20 MB model, no account).

**Practice** — training built from analyzed games, on its own board. Pick the **player** whose games to use; a header
always shows both players, ratings, result, date, time control and opening. Wrong moves are always explained
(what they hang, what they allow, what they cost) without giving away the answer.
- *Fix mistakes*: positions where the player made a mistake or blunder. The move played is a dashed red arrow and
  the puzzle explains why it was bad; find a better one (any good move counts). Filter by theme.
- *Missed wins*: the opponent erred and the player let it slip. Find the whole winning line — at least a few moves,
  continuing until the win is clear — while the opponent defends with fresh engine searches.
  "Move 2 of 3" shows how far along you are, and you can pick how well the opponent defends (Full strength by
  default; the lower levels play like a person and can overlook your tactics).
- *Spot the threat*: your opponent has just moved. Before you move, show what they threaten (play their most
  dangerous move on the board), then find a move that deals with it. Built from the review's threat searches, and
  from positions where the last move attacked one of your pieces or threatened mate (checked by the engine first).
  Missed threats and hanging pieces are behind most club-level blunders.
- *Only move*: a tough position where exactly one move holds and everything else loses.
- *Find the win*: a position where only one or two moves win — often quiet and well hidden.
  (These two aren't built from blunders; every candidate is re-checked with a deeper 3-line search before it's shown,
  and positions that are just "save your attacked piece" or "take the free piece" are skipped.)
- *Openings*: where the player leaves theory, and drills that replay the opening up to that moment. In the drills
  the opponent picks replies the way real players do (weighted by popularity), and you see how often your move is
  played and how it scores.
- *Play it out*: middlegame positions where the player was clearly winning but didn't win (**convert**), or was
  worse and lost (**defend**). Play on against Maia or Stockfish; every move is graded and can be taken back. After 20 of
  your moves the engine judges the result: still clearly winning (convert) or no worse off than at the start
  (defend). Twenty moves without an inaccuracy also counts.
- In *Play it out*, *Endgames* and *Missed wins* you pick the **opponent**: **Maia** at chess.com 600–2400 (a neural
  network trained on human games, so it plays — and blunders — like a person at that rating) or **Stockfish** at full strength.
  Your own moves are always graded by Stockfish at full strength, and a move that gives away material is flagged even
  when the position is already lost (or won).
- *Endgames*: play the endgames from these games against Stockfish — convert or hold. Moves are graded. Once 7 or
  fewer pieces are left, the tablebase takes over: Stockfish defends perfectly, only moves that actually change the
  result count as errors, and *Stop & judge* gives the exact result.
- **Lesson drills**: *Drill these positions* in a game's summary opens exactly the positions behind that game's lessons —
  spot-the-threat where a threat was missed, find-a-better-move otherwise.
- *Smart mix* (the wide button at the bottom): all puzzle types mixed together, weighted toward the categories
  (puzzle types and mistake themes) you solve least often on the first try. Failed puzzles come back sooner; ones
  you've solved cleanly show up less. The card shows your current weakest areas.
- **Everything / Skip solved / New only** (next to the time filters): leave out what you've already done, in every
  mode. *Skip solved* (the default) hides puzzles you solved but keeps the ones you got wrong; *New only* shows only
  ones you haven't tried.
- Pick any number of accounts in the *Players* box (your own Settings usernames are marked "(you)"), and tick
  *Also puzzles from the opponents' side* to practise their positions too.
- ← → step through the moves; once solved, the eval bar and best line appear. *Open in Analysis* opens the whole
  game at that position. Results are remembered.

**Think first** (Analysis tab button): step through a game and the review stops at your key moments — upcoming
moves and the graph are blurred — so you guess the move first. When the opponent's last move threatened something,
it first asks *what does your opponent threaten?* — show it by playing their move — and then for your move. Your
picks are graded and compared with the game move and the engine, and you get a running score (threats spotted too).

**Scout** — enter any chess.com or lichess username. Their recent games are analyzed on your computer and turned into
a report: ratings, openings as White and Black (and how they answer 1.e4 / 1.d4), accuracy by phase, when their first
serious mistake usually comes, the tactics they fall for and the chances they miss, clock management and how their
games end, plus a "game plan" and "be careful of" summary. Reports are cached, and you can open any of their games in
the review or add it to your library.

**Insights** — a weakness profile (why your mistakes happen — hanging pieces, ignored threats, allowed forks,
missed tactics… — per 10 games, next to your opponents' rate, each with a *Practice →* link), accuracy trend over time, by time control, by colour, by game phase, your openings
(score + accuracy), and how often you blunder under time pressure.

**Saving** (the ⋯ menu in a game's header)
- *Save PGN*: annotated PGN with `[%eval]`, `[%clk]`, classification symbols, coach comments and better lines —
  opens in any chess program (and imports back here).
- *Save analysis*: JSON with the full engine analysis.
- *Export save file* / *Import save file*: everything in one JSON file.

**Settings** (gear icon): your own usernames (optional — only used to say "you" in game reviews), analysis depth, engine threads,
board colours, move sounds (put your own `move` / `capture` files in `assets/sounds/`), auto-analysis.

## About the explanations

Small language models that run on a laptop are bad at chess — they invent moves and tactics. So the coach is
rule-based and grounded: every sentence comes from the engine's actual lines plus concrete board geometry
(attack maps, exchange evaluation, pins, forks…). It's instant, free and never hallucinates.

## Whose games are these?

When you fetch an account's games, that account is the game's **main player**: the library shows them first (bold),
results and accuracy are from their side, the Analysis board puts their side at the bottom, and Practice and Insights
let you pick which player's games to use. Fetching someone's games never makes them "you" — reviews only say "you"
for names you enter yourself in Settings.

## Where your data lives

Games, analyses, settings and practice results are stored **only in your browser** (IndexedDB, per site address).
The app asks the browser to keep it persistent, but clearing site data, a different browser or another address
(e.g. `localhost` vs the hosted site) means an empty library. So:

- **Export save file** (Games tab, or Settings → Your data) writes everything to one JSON file; a small hint shows
  when you last did it.
- **Import save file** reads that file, a `.zip` of an old `~/.chess-analyzer` folder, or the folder itself
  (**Import folder…**), and merges or replaces.

## Notes on the numbers

- **Labels** follow chess.com's published rules. Best/Excellent/Good/Inaccuracy/Mistake/Blunder: winning chances
  (expected points) lost — under 2 · 2–5 · 5–10 · 10–20 · 20 or more. **Brilliant**: a real piece sacrifice (left en
  prise or given up in an exchange, by static exchange evaluation; not a desperado, not a promotion, not a "sacrifice"
  that is won straight back if accepted — the fork trick, Bxf7+ … Nxe4), the best or practically the best move, not
  worse than about −0.5 after it, and the next-best move wasn't already completely winning (≈ +6). **Great**: the
  best move when the next best loses at least 10% winning chances (it turns losing into equal, equal into winning, or
  is the only move that keeps the advantage), not clearly losing after it, the next best not completely winning
  anyway, and not a recapture, a free piece, a queen promotion, the mating move itself or a near-forced reply. The
  rules live in `js/special.js`; `node tests/classify.mjs` checks them against a set of famous sacrifices, rule
  cases and lichess puzzles (only-move positions), and `node tests/calibrate.mjs` compares accuracies with chess.com's
  on real games from its public API (which has no per-move labels).
- **Accuracy** uses the published lichess formula (win-probability loss per move, volatility-weighted).
  chess.com's CAPS formula is private, so expect differences of a few points either way.
- **Estimated Elo** uses [Chesskit](https://github.com/GuillaumeSD/Chesskit)'s open-source formula: your average
  centipawn loss compared with the ACPL typical at your rating (−100·ln(rating/3100)), scaling your rating by
  e^(−0.005 × difference). Without ratings in the game it falls back to 3100·e^(−ACPL/100). Because it is anchored on
  your rating *in that time control*, a bullet game is judged against your bullet rating.
- The engine is the "lite" WebAssembly build of Stockfish 19 (much stronger than any human, small enough to
  share). Default depth is 14 (same as Chesskit, so estimated Elo lines up); change it in Settings.
  *Re-analyze* on a game goes deeper.

## Files

```
index.html, css/, js/       the app (plain HTML/JS modules, no build step)
vendor/stockfish/           Stockfish 19 lite (WebAssembly)
vendor/maia3/               Maia-3 5M (human-like play and the human-aware review): model weights + plain-JS inference
vendor/chess.js             move generation / PGN parsing
data/openings.json          opening names + book positions (built by tools/build-openings.mjs)
data/explorer.json          opening tree: move popularity + results (built by tools/build-explorer.mjs)
vendor/fflate.js            zip reader for importing old data
.github/workflows/pages.yml GitHub Pages deploy
```

## Credits & licences

- [Stockfish](https://stockfishchess.org) — GPL v3, WebAssembly build by [Stockfish.js](https://github.com/nmrugg/stockfish.js) (licence in `vendor/stockfish/COPYING.txt`).
- [chess.js](https://github.com/jhlywa/chess.js) — BSD-2-Clause (`vendor/chess.js.LICENSE`).
- Chess pieces by Colin M.L. Burnett (cburnett), CC BY-SA 3.0, via [cm-chessboard](https://github.com/shaack/cm-chessboard).
- Screenshot reader (`assets/board-reader.bin`): a network trained by us on images drawn with these piece sets from
  [lichess-org/lila](https://github.com/lichess-org/lila/tree/master/public/piece) (licences per its
  [COPYING.md](https://github.com/lichess-org/lila/blob/master/COPYING.md)); the sets themselves are not shipped.
  cburnett, merida (Armando Hernandez Marroquin) — GPLv2+; chessnut (Alexis Luengas) — Apache-2.0;
  shapes (flugsio) — CC BY-SA 4.0; rhosgfx (RhosGFX) — CC0; fantasy, celtic, spatial (Maurizio Monge) — MIT;
  mpchess (Maxime Chupin) — GPLv3+; firi (James Faure), totoy (Kosal Sen), papercut (Nikolay Anzarov) — CC BY 4.0;
  pixel (therealqtpi), governor, kosal, letter (usolando), pirouetti (pirouetti) — AGPLv3+; plus this site's own
  cburnett pieces (CC BY-SA 3.0). kosal and spatial are used only for testing. Board detection follows the
  gradient-projection idea of [tensorflow_chessbot](https://github.com/Elucidation/tensorflow_chessbot) (MIT);
  no code taken. No chess.com piece art is used.
- Opening names: [lichess-org/chess-openings](https://github.com/lichess-org/chess-openings), CC0.
- Opening explorer data: rated games from the [Lichess database](https://database.lichess.org), CC0.
- Endgame tablebase: the [Lichess tablebase API](https://tablebase.lichess.ovh) (Syzygy tables), free, no account.
- [Maia-3](https://github.com/CSSLab/maia3) by the CSSLab, University of Toronto ([paper](https://arxiv.org/abs/2605.19091)) —
  AGPL-3.0. Weights: Maia3-5M. Inference code hand-vendored from [maia3-ts](https://github.com/dmallory42/maia3-ts)
  (AGPL-3.0-or-later) into `vendor/maia3/maia3.js` (licence in `vendor/maia3/LICENSE-AGPL-3.0.txt`).
- Move-label rules cross-checked against the open-source Game Review reimplementations
  [WintrChess](https://github.com/WintrCat/wintrchess) (GPL-3.0) and [Freechess](https://github.com/WintrCat/freechess)
  (CC BY-NC-SA 4.0) — as references only, no code taken. Test positions include [lichess puzzles](https://database.lichess.org/#puzzles) (CC0).
- Accuracy formula: [lichess](https://lichess.org/page/accuracy). Estimated-Elo formula: [Chesskit](https://github.com/GuillaumeSD/Chesskit) (AGPL-3.0).
