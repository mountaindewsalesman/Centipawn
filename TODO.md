# Centipawn (formerly Chess Analyzer) — work tracker

Living to-do list for the current round of changes. Updated as agents report in.
Legend: ☐ not started · ◐ in progress · ☑ done (merged into `claude/gifted-faraday-vag5h0`)

| # | Task | Agent (model) | Status | Notes |
|---|------|---------------|--------|-------|
| 1 | Analysis: pin the best-moves bar so it doesn't scroll; show best moves in the Explorer tab; move the Maia "stretch at your level" note out of the spotlight (into Explorer) | A (haiku) | ☑ | Pinned the strip above the move list. Best lines and the Maia note now show in Explorer. Old saved comments have the note stripped. |
| 2 | Clean up the Scout and Insights tabs (cut hard) | B (sonnet) | ☑ | Insights: top-5 weaknesses with example positions, one accuracy trend, costly openings. Scout: openings by colour, tendencies, how to play them. About 250 lines cut. |
| 3 | Practice: only generate puzzles a human can solve (short, forcing, one clear answer) | C (sonnet) | ☑ | New `js/puzzlefilter.js`: ≤3 player moves, a ≥15% win-chance gap to the 2nd-best move, forced replies, no already-decided positions. Results cached. To do: Spot-the-threat and Only-move puzzles don't use the new filter yet. |
| 4 | Move classification parity with chess.com (brilliant / great / best, etc.) | D (opus) | ☑ | New `js/special.js`. **Brilliant:** real sacrifices only. A piece that is won straight back doesn't count; neither do desperado captures, check escapes or the mating move. Up to about −0.5 for the mover is allowed. **Great:** the next-best move must lose ≥10% win chance (was 15%). The 74-case test set (`node tests/classify.mjs`) went from 65 to 74 agreeing. Old reviews are re-scored automatically. chess.com has no public per-move labels; calibrated on rules, accuracies and known examples. To do: calibrate on games below 1500. |
| 5 | New **Puzzles & Board Vision** tab (lichess open puzzle DB + blindfold/"reconstruct the board" drills) | E (sonnet) | ☑ | New **Puzzles** tab with 3 modes. **Puzzles:** 6,000 lichess puzzles (0.66 MB) rated 600–2600, rating band and theme filters, local rating and streak, hint, solution. **Board Vision:** 4–16+ ply lines played in your head, then rebuild the board or answer questions; scored square by square with a diff. **Drills:** square colours, knight routes. Rebuild the data with `tools/build-puzzles.mjs`. |
| 6 | Packaging: static GitHub Pages site (no Python), data in browser storage, import/export save file (migrates the old `~/.chess-analyzer` data); fix chess.com import for fresh installs | F (sonnet) | ☑ | Static site; the Python launchers are removed. `js/backup.js` exports/imports a save file and also takes the old `~/.chess-analyzer` data as a zip or folder. Pages workflow added. chess.com: fetches directly with a retry on rate limits, clear error messages, profile links accepted. file:// opens show a warning. |
| 7 | Answer: where does the save data live? | me | ☑ | See below |
| 9 | Rebrand to **Centipawn**: round dark-blue pawn logo (`assets/logo.svg`) used for the header and favicon, deeper blue accent, renamed in the UI | me | ☑ | UI done. README updated. **You:** rename the repo on GitHub (Settings → General). |
| 8 | Merge agent branches, test, push | me | ☑ | All merged. Tested end to end on a GitHub-Pages-style path: import, analysis, Explorer, Scout, Puzzles. Also fixed the header overflow, Explorer best moves with the engine off, and Scout on accounts with no recent games. |

## Where your data lives (answer to #7)

- **It's not in the repo, and you didn't push it.** The committed `data/openings.json` and `data/explorer.json` are
  static opening tables that ship with the app. They hold none of your games.
- The old launcher (`server.py`) mirrors your library to **`~/.chess-analyzer/`** in your home folder:
  `games/*.json` for games and `kv/*.json` for settings, repertoire and practice progress. It also keeps a copy in the
  browser's IndexedDB for `http://localhost:8765`.
- So the data stays on each machine. Different copies of the folder on the same computer share it, but a friend's
  machine starts empty. After #6, the app keeps data in browser storage and offers **Export / Import save file**. Import
  accepts the old `~/.chess-analyzer` data, so you can move it across.
- Small fix: a macOS `.DS_Store` file got committed. It's harmless, but it's being removed and gitignored.

## Agent progress log
(newest last)
- A done: best-moves strip pinned, Explorer shows best lines + Maia note (merged)
- B done: Scout/Insights decluttered (merged)
- C done: practice puzzle filter (merged)
- E done: Puzzles & Board Vision tab (merged, screenshots checked)
- F done: static site + save files (merged)
- D done: classification parity (merged, 74/74 on test set)
- All merged & tested. Next: PR into main → Pages goes live.

## Follow-ups (not started)
- Practice: apply the new filter to "Spot the threat" and "Only move" puzzles
- Classification: calibrate on games below 1500
- Board Vision: coordinates-only drill

## Round 2 (after the site went live)
| # | Task | Agent (model) | Status | Notes |
|---|------|---------------|--------|-------|
| 10 | chess.com import fails on the live site | me | ☑ | Cause: a Securly-style web filter on that device/network reroutes requests to api.chess.com, and the browser rejects the reply. Not a site bug. The app now explains this and links to your chess.com archive for a manual PGN download and import. No filter bypass was built. |
| 11 | Puzzles: a wrong move should play, show as wrong, then undo | G (haiku) | ☑ | Plays the move with sound and a red ✕ badge plus "Not the move: try again", then animates back after 0.8 s. Rating and streak logic are unchanged. |
| 12 | Board Vision redesign (clean, step-by-step flow, no layout jumps) | H (sonnet) | ☑ | Steps: Memorize → Calculate → Answer → Result, with a fixed layout. Pieces placed by clicking. Result shows ghost pieces for missing, red outlines for wrong, and lets you replay the line. Phone layout fixed. |
| 13 | chess.com relay for filtered networks | me | ☑ | `tools/chess-relay.gs`: a Google Apps Script under your own account, limited to chess.com/lichess. Set it in ⚙ Settings; used only after a direct request fails. Tested with a stand-in relay. **You:** deploy it (README → "chess.com import on filtered networks"). |

## Round 3
| # | Task | Status | Notes |
|---|------|--------|-------|
| 14 | Board Vision: no arrow drawing | ☑ | Right-click arrows only in Puzzles mode; drawings cleared when switching modes |
| 15 | A visible way out of a round | ☑ | **✕ Quit** button in Board Vision (Esc works too) and in Drills; replaces the faint "Setup" / "All drills" text links |
| 16 | In-app relay setup guide when chess.com is rerouted | ☑ | Opens automatically the first time Fetch games fails. Step-by-step dialog: Copy script, link to script.google.com, deploy settings, URL box, **Save & try again**. Also in ⚙ Settings → chess.com relay → *Step-by-step setup guide* |
| 17 | Remove the board overlay toggles/arrows in Analysis | ☑ | Best move, Threats, Hanging, Pins, Undefended and Attacked buttons removed and forced off for existing users; no engine arrow either. **Engine** (live lines) stays. Right-click drawing still works. |
| 18 | Space plays the engine's best move (like chess.com) | ☑ | Uses live lines, else the stored analysis. Disabled while solving a retry or Think-first question. Autoplay stays on its button. |
| 19 | Wider move list, no sideways scrolling | ☑ | The moves column on wide screens goes from 232 to 292 px; long variation lines wrap. |
| 20 | Remember the "last N days" number | ☑ | Saved separately for chess.com and lichess |
| 21 | **Fetch recent** button (above the days row) | ☑ | Fetches every game after the newest one already in your library for that site and username. If there are none yet, falls back to the last N days |
| 22 | Import filters: Won / Lost / Drawn · Bullet / Blitz / Rapid / Classical / Daily | ☑ | Shared by both cards and remembered. Unticked kinds aren't imported; the status line says how many were skipped |
| 23 | Remove the AI/LLM (Ollama) explanations entirely | ☑ | `js/llm.js` deleted. The Ask AI button, Ollama detection, the Settings section, `factsForLLM`, CSS and README text are all removed |

## Round 4
| # | Task | Agent (model) | Status | Notes |
|---|------|---------------|--------|-------|
| 24 | Open a position from a screenshot (paste, drop or pick an image) | I (opus) | ☑ | Runs in the browser: find the board, recognise pieces with a tiny model trained on open-licensed piece sets, then a confirm/edit dialog (side to move, flip, castling, FEN) before opening in Analysis |
| 25 | Restore the board overlays (Best move, Threats, Pins…); remove the playback buttons instead | me | ☑ | The earlier "remove arrows" request meant the ⏮ ◀ ▶▶ ▶ ⏭ buttons. Keyboard shortcuts stay, with a hint in their place |

Screenshot reader results: 99.98% of squares and 99.0% of positions exactly right on 500 held-out synthetic screenshots; 100% on 60 boards drawn in a real browser. The model is 124 KB and loads on first use. It hasn't been tried on real chess.com piece art (not licensed for training) or on 3D boards.
