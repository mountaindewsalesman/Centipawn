"""Synthetic chess-board screenshots for training and testing the screenshot reader.

render_screenshot(rng, sets, themes) draws a board (random position, theme, piece set, highlights, coordinates,
arrows, move dots) inside a fake app/browser UI, then degrades it (rescale, blur, JPEG). It returns the image, the
64 labels (rank 8 → 1, file a → h as seen on screen, i.e. already flipped when the board is flipped) and the board's
pixel box in the final image.

crop_squares(gray, box) cuts the 64 squares exactly the way js/screenshot.js does (area-averaged 32×32 grayscale),
so the network sees in training what it sees in the browser.
"""
import io
import json
import math
import os
import random

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, '..', '..'))
CROP = 32
CLASSES = ['.', 'P', 'N', 'B', 'R', 'Q', 'K', 'p', 'n', 'b', 'r', 'q', 'k']
PIECE_FILE = {'P': 'wP', 'N': 'wN', 'B': 'wB', 'R': 'wR', 'Q': 'wQ', 'K': 'wK',
              'p': 'bP', 'n': 'bN', 'b': 'bB', 'r': 'bR', 'q': 'bQ', 'k': 'bK'}

# light, dark — the first group is used for training, the second only for held-out tests
THEMES_TRAIN = [
    ('#f0d9b5', '#b58863'),  # lichess brown
    ('#dee3e6', '#8ca2ad'),  # lichess blue
    ('#ffffdd', '#86a666'),  # lichess green
    ('#eeeed2', '#769656'),  # common green
    ('#e8e9b7', '#7b9d61'),
    ('#ebecd0', '#779556'),
    ('#9f90b0', '#7d4a8d'),  # purple
    ('#d9d9d9', '#a6a6a6'),  # grey
    ('#e6d3a7', '#9f6c3d'),
    ('#f0f1f0', '#c4d8e4'),
    ('#ececec', '#c1c18e'),
    ('#d1c8b6', '#8b6b4f'),
    ('#e2ddcc', '#555c6b'),
    ('#ffd7a3', '#c86b3c'),
    ('#cad1d8', '#4f6175'),
    ('#f7c1c1', '#ec7c7c'),
    ('#c0c0c0', '#606060'),
    ('#fafafa', '#3c3c3c'),
]
THEMES_HELDOUT = [
    ('#efdab7', '#a87b55'),
    ('#e1e8ef', '#7895ab'),
    ('#f3f3df', '#6e9c52'),
    ('#e3c16f', '#b88b4a'),
    ('#d8d8d8', '#8a8a8a'),
]

_font_cache = {}


def font(size, bold=True):
    key = (size, bold)
    if key not in _font_cache:
        path = '/usr/share/fonts/truetype/dejavu/DejaVuSans%s.ttf' % ('-Bold' if bold else '')
        try:
            _font_cache[key] = ImageFont.truetype(path, size)
        except OSError:
            _font_cache[key] = ImageFont.load_default(size=size)
    return _font_cache[key]


def hex_rgb(h):
    h = h.lstrip('#')
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def random_theme(rng):
    """a random light/dark pair: a hue, a light tint and a darker shade with enough contrast"""
    import colorsys
    h = rng.random()
    s1, s2 = rng.uniform(0, 0.35), rng.uniform(0.05, 0.6)
    l1, l2 = rng.uniform(0.72, 0.97), rng.uniform(0.3, 0.62)
    h2 = (h + rng.uniform(-0.08, 0.08)) % 1
    a = colorsys.hls_to_rgb(h, l1, s1)
    b = colorsys.hls_to_rgb(h2, l2, s2)
    return tuple(int(x * 255) for x in a), tuple(int(x * 255) for x in b)


# ------------------------------------------------------------------------------------------------ positions

_fens = None


def load_fens():
    global _fens
    if _fens is None:
        fens = []
        with open(os.path.join(REPO, 'data', 'puzzles.json')) as f:
            fens += [p[1] for p in json.load(f)['puzzles']]
        with open(os.path.join(REPO, 'data', 'explorer.json')) as f:
            fens += list(json.load(f)['pos'].keys())
        _fens = fens
    return _fens


def fen_to_grid(fen):
    rows = fen.split()[0].split('/')
    g = []
    for r in rows:
        row = []
        for ch in r:
            if ch.isdigit():
                row += ['.'] * int(ch)
            else:
                row.append(ch)
        g.append(row)
    return g


def random_position(rng, real_only=False):
    k = rng.random()
    if k < 0.6 or real_only:
        return fen_to_grid(rng.choice(load_fens()))
    # random placement: any density, any pieces (incl. impossible ones; the reader must not rely on chess rules)
    n = rng.choice([rng.randint(2, 12), rng.randint(8, 32), rng.randint(20, 48)])
    g = [['.'] * 8 for _ in range(8)]
    cells = rng.sample(range(64), min(64, n))
    pieces = 'PNBRQKpnbrqk'
    for c in cells:
        g[c // 8][c % 8] = rng.choice(pieces)
    return g


# ------------------------------------------------------------------------------------------------ pieces

_piece_cache = {}


def piece_img(pieces_dir, set_name, p, size, resample):
    key = (set_name, p, size, resample)
    im = _piece_cache.get(key)
    if im is None:
        base = _piece_cache.get((set_name, p))
        if base is None:
            base = Image.open(os.path.join(pieces_dir, set_name, PIECE_FILE[p] + '.png')).convert('RGBA')
            _piece_cache[(set_name, p)] = base
        im = base.resize((size, size), resample)
        if len(_piece_cache) > 6000:
            _piece_cache.clear()
        _piece_cache[key] = im
    return im


# ------------------------------------------------------------------------------------------------ board

def board_texture(rng, n, light, dark):
    """light/dark per-pixel colour images, optionally with wood-like or noisy texture"""
    L = np.zeros((n, n, 3), np.float32) + np.array(light, np.float32)
    D = np.zeros((n, n, 3), np.float32) + np.array(dark, np.float32)
    t = rng.random()
    if t < 0.2:  # wood grain / marble: low-frequency stripes plus noise
        yy, xx = np.mgrid[0:n, 0:n].astype(np.float32)
        ang = rng.uniform(0, math.pi)
        f = rng.uniform(0.02, 0.15)
        ph = rng.uniform(0, 6)
        w = np.sin((xx * math.cos(ang) + yy * math.sin(ang)) * f + ph + 3 * np.sin(yy * 0.01 + xx * 0.013))
        amp = rng.uniform(4, 18)
        L += (w * amp)[..., None]
        D += (w * amp)[..., None]
    elif t < 0.35:
        amp = rng.uniform(2, 10)
        noise = np.array(Image.fromarray((np.random.RandomState(rng.randint(0, 1 << 30)).rand(n // 8 + 1, n // 8 + 1) * 255)
                                         .astype(np.uint8)).resize((n, n), Image.BILINEAR), np.float32) / 255 - 0.5
        L += (noise * amp * 2)[..., None]
        D += (noise * amp * 2)[..., None]
    return L, D


def draw_arrow(d, x0, y0, x1, y1, w, color):
    ang = math.atan2(y1 - y0, x1 - x0)
    hl = w * 2.2
    ex, ey = x1 - math.cos(ang) * hl, y1 - math.sin(ang) * hl
    d.line([(x0, y0), (ex, ey)], fill=color, width=int(w))
    px, py = -math.sin(ang), math.cos(ang)
    d.polygon([(x1, y1), (ex + px * w * 1.3, ey + py * w * 1.3), (ex - px * w * 1.3, ey - py * w * 1.3)], fill=color)


def render_board(rng, pieces_dir, set_name, theme, n, grid, opts):
    """the board alone, n×n pixels, RGB. grid is as seen on screen (row 0 at the top)."""
    light, dark = theme
    L, D = board_texture(rng, n, light, dark)
    edges = [round(i * n / 8) for i in range(9)]
    img = np.empty((n, n, 3), np.float32)
    light_top_left = opts.get('light_tl', True)
    for r in range(8):
        for c in range(8):
            y0, y1, x0, x1 = edges[r], edges[r + 1], edges[c], edges[c + 1]
            src = L if ((r + c) % 2 == 0) == light_top_left else D
            img[y0:y1, x0:x1] = src[y0:y1, x0:x1]
    # square highlights (last move, selection, premove), drawn under the pieces
    for _ in range(opts.get('highlights', 0)):
        r, c = rng.randrange(8), rng.randrange(8)
        col = np.array(rng.choice([(255, 255, 0), (205, 210, 106), (155, 199, 0), (20, 85, 30), (246, 246, 105),
                                   (186, 202, 43), (100, 160, 255), (255, 170, 60)]), np.float32)
        a = rng.uniform(0.25, 0.6)
        y0, y1, x0, x1 = edges[r], edges[r + 1], edges[c], edges[c + 1]
        img[y0:y1, x0:x1] = img[y0:y1, x0:x1] * (1 - a) + col * a
    if opts.get('check') is not None:
        r, c = opts['check']
        y0, y1, x0, x1 = edges[r], edges[r + 1], edges[c], edges[c + 1]
        yy, xx = np.mgrid[y0:y1, x0:x1].astype(np.float32)
        cy, cx, rad = (y0 + y1) / 2, (x0 + x1) / 2, (x1 - x0) / 2
        dist = np.sqrt((yy - cy) ** 2 + (xx - cx) ** 2) / (rad * 1.4)
        a = np.clip(1 - dist, 0, 1)[..., None] * rng.uniform(0.6, 1.0)
        img[y0:y1, x0:x1] = img[y0:y1, x0:x1] * (1 - a) + np.array((255, 0, 0), np.float32) * a
    im = Image.fromarray(np.clip(img, 0, 255).astype(np.uint8)).convert('RGBA')
    sq = n / 8
    # move dots on empty squares / rings on pieces (legal-move hints)
    if opts.get('dots'):
        ov = Image.new('RGBA', (n, n), (0, 0, 0, 0))
        od = ImageDraw.Draw(ov)
        col = rng.choice([(20, 85, 30, 120), (0, 0, 0, 40), (0, 0, 0, 25), (60, 60, 60, 90)])
        for _ in range(rng.randint(1, 8)):
            r, c = rng.randrange(8), rng.randrange(8)
            cx, cy = (c + 0.5) * sq, (r + 0.5) * sq
            if grid[r][c] == '.':
                rad = sq * rng.uniform(0.1, 0.18)
                od.ellipse([cx - rad, cy - rad, cx + rad, cy + rad], fill=col)
            else:
                rad = sq * 0.5
                od.ellipse([cx - rad, cy - rad, cx + rad, cy + rad], outline=col, width=max(1, int(sq * 0.08)))
        im = Image.alpha_composite(im, ov)
    # coordinates printed on the squares (lichess/chess.com style), in the other square colour
    if opts.get('coords'):
        d = ImageDraw.Draw(im)
        fs = max(7, int(sq * rng.uniform(0.17, 0.26)))
        f = font(fs, bold=rng.random() < 0.7)
        files = 'abcdefgh' if not opts.get('flipped') else 'hgfedcba'
        ranks = '87654321' if not opts.get('flipped') else '12345678'
        style = opts['coords']
        for i in range(8):
            # rank numbers in the left (or right) column, file letters along the bottom row
            r, c = i, 0 if style == 1 else 7
            on_light = ((r + c) % 2 == 0) == light_top_left
            colr = dark if on_light else light
            pad = sq * 0.06
            if style == 1:
                d.text((c * sq + pad, r * sq + pad * 0.5), ranks[i], font=f, fill=tuple(colr))
            else:
                d.text(((c + 1) * sq - pad, r * sq + pad * 0.5), ranks[i], font=f, fill=tuple(colr), anchor='ra')
            r, c = 7, i
            on_light = ((r + c) % 2 == 0) == light_top_left
            colr = dark if on_light else light
            d.text(((c + 1) * sq - pad, (r + 1) * sq - pad * 0.5), files[i], font=f, fill=tuple(colr), anchor='rd')
    # pieces
    scale = opts.get('piece_scale', 1.0)
    for r in range(8):
        for c in range(8):
            p = grid[r][c]
            if p == '.':
                continue
            ps = max(4, int(round(sq * scale * rng.uniform(0.97, 1.03))))
            pim = piece_img(pieces_dir, set_name, p, ps, opts.get('resample', Image.LANCZOS))
            jx = rng.uniform(-1, 1) * sq * opts.get('jitter', 0)
            jy = rng.uniform(-1, 1) * sq * opts.get('jitter', 0)
            x = int(round(c * sq + (sq - ps) / 2 + jx))
            y = int(round(r * sq + (sq - ps) / 2 + jy))
            im.alpha_composite(pim, (max(0, x), max(0, y)), (max(0, -x), max(0, -y)))
    # arrows on top of everything
    if opts.get('arrows'):
        ov = Image.new('RGBA', (n, n), (0, 0, 0, 0))
        od = ImageDraw.Draw(ov)
        for _ in range(opts['arrows']):
            col = rng.choice([(21, 120, 27), (136, 32, 32), (0, 48, 136), (230, 143, 0), (255, 170, 0), (159, 207, 63)])
            a = rng.randint(130, 220)
            r0, c0 = rng.randrange(8), rng.randrange(8)
            r1, c1 = rng.randrange(8), rng.randrange(8)
            if (r0, c0) == (r1, c1):
                continue
            draw_arrow(od, (c0 + .5) * sq, (r0 + .5) * sq, (c1 + .5) * sq, (r1 + .5) * sq, sq * rng.uniform(0.12, 0.22),
                       col + (a,))
        im = Image.alpha_composite(im, ov)
    return im.convert('RGB')


# ------------------------------------------------------------------------------------------------ UI around it

def ui_canvas(rng, W, H):
    dark_ui = rng.random() < 0.7
    bg = tuple(rng.randint(15, 60) for _ in range(3)) if dark_ui else tuple(rng.randint(200, 250) for _ in range(3))
    im = Image.new('RGB', (W, H), bg)
    d = ImageDraw.Draw(im)
    fg = (200, 200, 200) if dark_ui else (40, 40, 40)
    # panels, buttons, text lines (move lists, clocks, names, menus)
    for _ in range(rng.randint(2, 14)):
        x0, y0 = rng.randrange(W), rng.randrange(H)
        x1, y1 = x0 + rng.randint(20, max(21, W // 2)), y0 + rng.randint(10, max(11, H // 3))
        c = tuple(min(255, max(0, v + rng.randint(-30, 30))) for v in bg)
        d.rectangle([x0, y0, x1, y1], fill=c, outline=fg if rng.random() < 0.3 else None)
    f = font(rng.randint(10, 18), bold=False)
    for _ in range(rng.randint(5, 40)):
        x, y = rng.randrange(W), rng.randrange(H)
        txt = rng.choice(['1. e4 e5', '2. Nf3 Nc6', 'Magnus (2850)', '10:00', '0:59', 'Analysis', 'Game over', 'Play',
                          'Puzzles', 'Learn', 'Watch', 'Rematch', 'New game', '♔ 1-0', 'Chat room', 'Blitz · Rated'])
        d.text((x, y), txt, font=f, fill=fg)
    return im


def render_screenshot(rng, pieces_dir, sets, themes, heldout_themes=False, train=True):
    """one fake screenshot -> (RGB image, labels[64] as class indices, (x, y, size) of the board in the image)"""
    set_name = rng.choice(sets)
    if rng.random() < (0.25 if train else 0) and not heldout_themes:
        theme = random_theme(rng)
    else:
        theme = tuple(hex_rgb(c) for c in rng.choice(themes))
        if train and rng.random() < 0.5:  # small colour drift
            theme = tuple(tuple(min(255, max(0, v + rng.randint(-12, 12))) for v in c) for c in theme)
    if rng.random() < 0.05:
        theme = (theme[1], theme[0]) if train else theme
    grid = random_position(rng, real_only=not train)
    flipped = rng.random() < 0.3
    shown = [row[::-1] for row in grid[::-1]] if flipped else grid
    n = rng.randint(200, 720)
    king_sq = [(r, c) for r in range(8) for c in range(8) if shown[r][c] in 'Kk']
    opts = {
        'highlights': rng.choice([0, 0, 1, 2, 2, 3]),
        'check': rng.choice(king_sq) if king_sq and rng.random() < 0.15 else None,
        'dots': rng.random() < 0.15,
        'coords': rng.choice([0, 0, 1, 1, 2]),
        'flipped': flipped,
        'piece_scale': rng.choice([1.0, rng.uniform(0.78, 1.0)]),
        'jitter': rng.choice([0, 0, 0.02, 0.05]),
        'arrows': rng.choice([0, 0, 0, 0, 1, 2, 3]),
        'resample': rng.choice([Image.LANCZOS, Image.BILINEAR, Image.BICUBIC]),
    }
    board = render_board(rng, pieces_dir, set_name, theme, n, shown, opts)
    # canvas with UI around the board; sometimes the board fills the image
    if rng.random() < 0.15:
        W, H, bx, by = n, n, 0, 0
        canvas = board
    else:
        W = n + rng.randint(0, 900)
        H = n + rng.randint(0, 400)
        bx, by = rng.randint(0, W - n), rng.randint(0, H - n)
        canvas = ui_canvas(rng, W, H)
        if rng.random() < 0.3:  # a frame around the board
            fw = rng.randint(2, 20)
            ImageDraw.Draw(canvas).rectangle([bx - fw, by - fw, bx + n + fw, by + n + fw],
                                             fill=tuple(rng.randint(30, 140) for _ in range(3)))
        canvas.paste(board, (bx, by))
    # degrade: rescale, blur, JPEG
    s = rng.uniform(0.5, 2.0) if rng.random() < 0.6 else 1.0
    s = max(s, 160 / n)  # boards smaller than ~160 px are out of scope
    if s != 1.0:
        canvas = canvas.resize((max(1, int(W * s)), max(1, int(H * s))), rng.choice([Image.BILINEAR, Image.LANCZOS, Image.BICUBIC, Image.NEAREST]))
    sx, sy = canvas.size[0] / W, canvas.size[1] / H
    box = (bx * sx, by * sy, n * sx)
    if rng.random() < 0.15:
        canvas = canvas.filter(ImageFilter.GaussianBlur(rng.uniform(0.3, 1.0)))
    if rng.random() < 0.35:
        buf = io.BytesIO()
        canvas.save(buf, 'JPEG', quality=rng.randint(35, 92))
        canvas = Image.open(io.BytesIO(buf.getvalue())).convert('RGB')
    labels = [CLASSES.index(shown[r][c]) for r in range(8) for c in range(8)]
    return canvas, labels, box, {'set': set_name, 'flipped': flipped, 'grid': grid}


# ------------------------------------------------------------------------------------------------ crops

def to_gray(rgb):
    a = np.asarray(rgb, np.float32)
    return a[..., 0] * 0.299 + a[..., 1] * 0.587 + a[..., 2] * 0.114


def crop_squares(gray, box, jitter=None, rng=None):
    """64 area-averaged CROP×CROP crops (float32 0..255) of the board at box=(x, y, size), row-major from the top-left.
    Mirrors cropSquares() in js/screenshot.js."""
    H, W = gray.shape
    ii = np.zeros((H + 1, W + 1), np.float64)
    ii[1:, 1:] = gray.cumsum(0).cumsum(1)
    x, y, size = box
    out = np.empty((64, CROP, CROP), np.float32)
    sq = size / 8
    for r in range(8):
        for c in range(8):
            x0, y0, w = x + c * sq, y + r * sq, sq
            h = sq
            if jitter:
                x0 += rng.uniform(-jitter, jitter) * sq
                y0 += rng.uniform(-jitter, jitter) * sq
                w *= 1 + rng.uniform(-jitter, jitter)
                h = w * (1 + rng.uniform(-jitter, jitter) * 0.5)
            out[r * 8 + c] = area_resize(ii, W, H, x0, y0, w, h)
    return out


def area_resize(ii, W, H, x0, y0, w, h):
    i = np.arange(CROP)
    xs0 = np.clip(np.floor(x0 + i * w / CROP).astype(np.int64), 0, W - 1)
    xs1 = np.clip(np.floor(x0 + (i + 1) * w / CROP).astype(np.int64), 0, W)
    xs1 = np.maximum(xs1, xs0 + 1)
    ys0 = np.clip(np.floor(y0 + i * h / CROP).astype(np.int64), 0, H - 1)
    ys1 = np.clip(np.floor(y0 + (i + 1) * h / CROP).astype(np.int64), 0, H)
    ys1 = np.maximum(ys1, ys0 + 1)
    s = (ii[ys1[:, None], xs1[None, :]] - ii[ys0[:, None], xs1[None, :]]
         - ii[ys1[:, None], xs0[None, :]] + ii[ys0[:, None], xs0[None, :]])
    area = (ys1 - ys0)[:, None] * (xs1 - xs0)[None, :]
    return (s / area).astype(np.float32)
