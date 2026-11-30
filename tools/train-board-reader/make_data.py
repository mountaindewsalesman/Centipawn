"""Generate square crops from synthetic screenshots.
   python3 make_data.py <pieces-dir> <out.npz> <n-boards> [seed]
Each board contributes its piece squares and ~35% of its empty squares, cropped with a little jitter (as the board
finder in the browser is never pixel-perfect)."""
import json
import os
import random
import sys
from multiprocessing import Pool

import numpy as np

import synth

HERE = os.path.dirname(os.path.abspath(__file__))


def work(args):
    pieces_dir, seed, count = args
    rng = random.Random(seed)
    np.random.seed(seed % (1 << 31))
    held = os.environ.get('HELDOUT') == '1'  # held-out piece sets and board themes, for validation
    sets = [s['name'] for s in json.load(open(os.path.join(HERE, 'sets.json')))['heldout' if held else 'train']]
    X, Y = [], []
    for _ in range(count):
        im, labels, box, _ = synth.render_screenshot(rng, pieces_dir, sets, synth.THEMES_HELDOUT if held else synth.THEMES_TRAIN,
                                                     heldout_themes=held, train=not held)
        g = synth.to_gray(im)
        jit = rng.choice([0, 0.015, 0.03, 0.05])
        crops = synth.crop_squares(g, box, jitter=jit, rng=rng)
        for k in range(64):
            if labels[k] == 0 and rng.random() > 0.35:
                continue
            X.append(np.clip(crops[k] + 0.5, 0, 255).astype(np.uint8))
            Y.append(labels[k])
    return np.array(X), np.array(Y, np.uint8)


if __name__ == '__main__':
    pieces_dir, out, n = sys.argv[1], sys.argv[2], int(sys.argv[3])
    seed = int(sys.argv[4]) if len(sys.argv) > 4 else 1
    chunk = 50
    jobs = [(pieces_dir, seed * 100003 + i, chunk) for i in range(n // chunk)]
    with Pool(os.cpu_count()) as p:
        res = p.map(work, jobs)
    X = np.concatenate([r[0] for r in res])
    Y = np.concatenate([r[1] for r in res])
    np.savez_compressed(out, X=X, Y=Y)
    print(out, X.shape, np.bincount(Y, minlength=13))
