"""Held-out test screenshots for tests/board-reader.mjs.
   python3 make_eval.py <pieces-dir> <out-dir> [n] [seed]
Uses only the held-out piece sets and board themes (sets.json "heldout", synth.THEMES_HELDOUT), UI around the board,
and rescaling by 0.5×–2×. Writes <out-dir>/NNN.png and <out-dir>/labels.json."""
import json
import os
import random
import sys

import numpy as np

import synth

HERE = os.path.dirname(os.path.abspath(__file__))

if __name__ == '__main__':
    pieces_dir, out = sys.argv[1], sys.argv[2]
    n = int(sys.argv[3]) if len(sys.argv) > 3 else 200
    seed = int(sys.argv[4]) if len(sys.argv) > 4 else 7
    rng = random.Random(seed)
    np.random.seed(seed)
    sets = [s['name'] for s in json.load(open(os.path.join(HERE, 'sets.json')))['heldout']]
    os.makedirs(out, exist_ok=True)
    meta = []
    for i in range(n):
        im, labels, box, m = synth.render_screenshot(rng, pieces_dir, sets, synth.THEMES_HELDOUT, heldout_themes=True, train=False)
        name = '%03d.png' % i
        im.save(os.path.join(out, name))
        meta.append({'file': name, 'labels': ''.join(synth.CLASSES[k] for k in labels), 'box': box,
                     'set': m['set'], 'flipped': m['flipped'], 'size': im.size})
    json.dump(meta, open(os.path.join(out, 'labels.json'), 'w'))
    print('wrote', n, 'screenshots to', out)
