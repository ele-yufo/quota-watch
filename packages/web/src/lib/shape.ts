/** Remaining share, 0..1. */
export const share = (remaining?: number) => Math.min(1, Math.max(0, (remaining ?? 0) / 100));

/** Distance between neighbouring arcs as a part of the outer radius: as wide as they can
    be while the sentence below them keeps its room. */
export const pitchFor = (count: number) =>
  +Math.min(0.115, 0.56 / Math.max(1, count - 0.5)).toFixed(4);
/** On a phone the sentence stands above, so the arcs may fill the middle too. */
export const widePitchFor = (count: number) =>
  +Math.min(0.16, 0.81 / Math.max(1, count - 1)).toFixed(4);
/** Width of an arc as a part of the distance between two. */
export const band = 0.84;
/** The room below the innermost arc, for arcs this wide altogether: its radius, and how far
    below their top its centre is. */
export function hollow(width: number, count: number) {
  const pitch = pitchFor(count);
  const full = width / (2 + band * pitch);
  const half = (band * pitch) / 2;
  return { radius: full * (1 - Math.max(0, count - 1) * pitch - half), foot: full * (1 + half) };
}
/** The number stands about one width of the arc behind the mark at its end. An arc
    that is not much longer than that is still pale there, or has no room at all:
    then the number goes ahead of the mark, into the groove. */
export const isShort = (value: number, i: number, pitch: number) =>
  value * Math.PI * (1 - i * pitch) < 2.4 * band * pitch;
export const most = 12;

/** Columns for tables of these lengths side by side: as few rows as four columns allow. */
export function tables(counts: number[], most = 4) {
  for (let rows = 1; ; rows++) {
    const columns = counts.map((n) => Math.ceil(n / rows));
    if (columns.reduce((a, b) => a + b, 0) <= Math.max(most, counts.length)) return columns;
  }
}

/** Which arc is under a point, measured from the common centre. */
export function arcAt(x: number, y: number, radius: number, pitch: number, count: number) {
  const r = Math.hypot(x, y);
  const i = Math.round((radius - r) / (radius * pitch));
  if (y > radius * pitch * 0.5 || i < 0 || i >= count) return -1;
  return Math.abs(radius * (1 - i * pitch) - r) <= radius * pitch * 0.5 ? i : -1;
}
