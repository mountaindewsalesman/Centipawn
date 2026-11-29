// Move classification metadata (labels, colours, badge glyphs), chess.com style.
export const CLASSES = {
  brilliant: { label: 'Brilliant', color: '#1baca6', glyph: '!!', nag: '$3' },
  great: { label: 'Great', color: '#5c8bb0', glyph: '!', nag: '$1' },
  best: { label: 'Best', color: '#81b64c', glyph: '★' },
  excellent: { label: 'Excellent', color: '#81b64c', glyph: '✓✓' },
  good: { label: 'Good', color: '#77915f', glyph: '✓' },
  book: { label: 'Book', color: '#a88865', glyph: 'B' },
  forced: { label: 'Forced', color: '#97a0a8', glyph: '→' },
  inaccuracy: { label: 'Inaccuracy', color: '#f0b72f', glyph: '?!', nag: '$6' },
  mistake: { label: 'Mistake', color: '#ff9b40', glyph: '?', nag: '$2' },
  miss: { label: 'Miss', color: '#ff6b5e', glyph: '✕', nag: '$2' },
  blunder: { label: 'Blunder', color: '#e83a2a', glyph: '??', nag: '$4' },
};

export const ORDER = ['brilliant', 'great', 'best', 'excellent', 'good', 'book', 'inaccuracy', 'mistake', 'miss', 'blunder'];
export const BAD = new Set(['inaccuracy', 'mistake', 'miss', 'blunder']);
export const KEY = new Set(['brilliant', 'great', 'mistake', 'miss', 'blunder']);

/** small round badge as an SVG string */
export function badgeSvg(cls, size = 18) {
  const c = CLASSES[cls];
  if (!c) return '';
  let inner;
  if (cls === 'best') {
    inner = '<path d="M10 3.6l1.9 4 4.3.5-3.2 3 .9 4.3L10 13.2l-3.9 2.2.9-4.3-3.2-3 4.3-.5z" fill="#fff"/>';
  } else if (cls === 'excellent' || cls === 'good') {
    inner = '<path d="M5.6 10.4l2.9 2.9 5.9-6.3" fill="none" stroke="#fff" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/>'
      + (cls === 'excellent' ? '<circle cx="15.2" cy="4.9" r="1.4" fill="#fff"/>' : '');
  } else if (cls === 'miss') {
    inner = '<path d="M6.5 6.5l7 7M13.5 6.5l-7 7" stroke="#fff" stroke-width="2.4" stroke-linecap="round"/>';
  } else if (cls === 'book') {
    inner = '<path d="M5 5.5c1.8-.6 3.4-.4 5 .8 1.6-1.2 3.2-1.4 5-.8v9c-1.8-.6-3.4-.4-5 .8-1.6-1.2-3.2-1.4-5-.8z" fill="#fff"/><path d="M10 6.3v9" stroke="' + c.color + '" stroke-width="1"/>';
  } else if (cls === 'forced') {
    inner = '<path d="M5 10h9M10.5 6l4 4-4 4" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>';
  } else {
    inner = `<text x="10" y="14.2" text-anchor="middle" font-family="system-ui,-apple-system,Segoe UI,sans-serif" font-weight="800" font-size="${c.glyph.length > 1 ? 10.5 : 12}" fill="#fff">${c.glyph}</text>`;
  }
  return `<svg class="badge" width="${size}" height="${size}" viewBox="0 0 20 20" aria-label="${c.label}"><circle cx="10" cy="10" r="9.5" fill="${c.color}"/>${inner}</svg>`;
}
