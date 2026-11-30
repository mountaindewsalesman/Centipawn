# Screenshot board reader: training

`assets/board-reader.bin` is a tiny CNN (about 125k parameters, int8, ~130 KB) that classifies one board square
(32×32 grayscale) as empty or one of the 12 pieces. `js/board-reader.js` finds the board in a screenshot, crops the
64 squares exactly as `synth.py` does, and runs the network in plain JavaScript (in `js/screenshot-worker.js`).
Nothing is sent anywhere; the model is fetched only when someone opens a screenshot.

The network never sees a real screenshot: it is trained on synthetic ones. Boards are drawn with 16 open-licensed
piece sets (see `sets.json`), many board colours (plus random ones and wood/noise textures), real game positions
(from `data/puzzles.json` and `data/explorer.json`) and random placements, last-move highlights, check glows, move
dots, arrows, coordinates printed on the squares, frames and fake app UI around the board; then rescaled
(0.5×–2×), blurred and JPEG-compressed. Squares are cropped with a few percent of jitter, as the board finder is never
pixel-perfect. Two piece sets (`kosal`, `spatial`) and five board colour schemes are held out for testing.

chess.com's own piece art is not open-licensed and is not used. The model generalizes from the open sets.

## Regenerate the weights

Needs Python 3 with numpy, Pillow and PyTorch (CPU is fine: ~1 h on 4 cores), Node and Playwright (for rendering SVGs).

```sh
# 1. piece sets: lichess-org/lila public/piece (sparse clone, ~3 MB)
git clone --depth 1 --filter=blob:none --sparse https://github.com/lichess-org/lila.git /tmp/lila
git -C /tmp/lila sparse-checkout set public/piece

# 2. rasterize them (256 px PNGs) with headless Chromium
node tools/train-board-reader/render-pieces.mjs /tmp/lila/public/piece /tmp/pieces

# 3. training crops (12000 screenshots ≈ 470k squares) and held-out validation crops
cd tools/train-board-reader
python3 make_data.py /tmp/pieces /tmp/train.npz 12000 1
HELDOUT=1 python3 make_data.py /tmp/pieces /tmp/val.npz 1000 2

# 4. train and export (int8, per-channel scales); prints held-out accuracy and a confusion matrix
python3 train.py /tmp/train.npz /tmp/val.npz ../../assets/board-reader.bin 7
```

## Test

```sh
# held-out screenshots drawn by synth.py (other piece sets and colours, UI around, 0.5×–2×)
python3 tools/train-board-reader/make_eval.py /tmp/pieces /tmp/eval 200
node tests/board-reader.mjs /tmp/eval

# the whole flow in headless Chromium (serve the repo first); also renders lichess-style boards with HTML/CSS
# into /tmp/shot-ui/browser, which board-reader.mjs can score too
node tests/screenshot-ui.mjs /tmp/lila/public/piece /tmp/shot-ui http://localhost:8913/chess-analyzer/
node tests/board-reader.mjs /tmp/shot-ui/browser
```

## Files

- `sets.json`: piece sets used for training / held out, with authors and licences
- `render-pieces.mjs`: SVG → PNG with Chromium
- `synth.py`: synthetic screenshots and the square cropper (mirrors `cropSquares()` in `js/board-reader.js`)
- `make_data.py`, `make_eval.py`: training crops; held-out test screenshots
- `train.py`: the network, training, int8 export (the file format is described at the top)
