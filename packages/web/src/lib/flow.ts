import type { TokenSlot } from "./types";

/** Samples across the width: enough for a curve to look like one on any screen. */
export const columns = 768;

/** Monotone cubic through equally spaced values, from edge to edge: it passes
    through every reading and invents no dip below zero and no higher peak. */
export function smooth(values: number[], count = columns): Float32Array<ArrayBuffer> {
  const n = values.length;
  const out = new Float32Array(count);
  if (n < 2) return out.fill(values[0] ?? 0);
  const rise = values.slice(1).map((v, i) => v - values[i]);
  const slope = values.map((_, i) => {
    if (!i) return rise[0];
    if (i === n - 1) return rise[n - 2];
    const a = rise[i - 1];
    const b = rise[i];
    return a * b <= 0 ? 0 : (2 * a * b) / (a + b);
  });
  for (let j = 0; j < count; j++) {
    const x = (j / (count - 1)) * (n - 1);
    const i = Math.min(n - 2, Math.floor(x));
    const t = x - i;
    const u = 1 - t;
    out[j] = Math.max(
      0,
      (1 + 2 * t) * u * u * values[i] +
        t * u * u * slope[i] +
        t * t * (3 - 2 * t) * values[i + 1] -
        t * t * u * slope[i + 1],
    );
  }
  return out;
}

export type Band = { id: string; values: number[] };
/** Bands from top to bottom as heights, one being the highest point of them all. */
export function stack(bands: Band[]) {
  const heights = new Map(bands.map((b) => [b.id, smooth(b.values)]));
  let peak = 0;
  for (let j = 0; j < columns; j++) {
    let sum = 0;
    for (const h of heights.values()) sum += h[j];
    peak = Math.max(peak, sum);
  }
  if (peak > 0) for (const h of heights.values()) for (let j = 0; j < columns; j++) h[j] /= peak;
  return { heights, peak };
}
/** Which band is at a point: x across, y up from the ground, both 0..1. */
export function bandAt(bands: Band[], heights: Map<string, Float32Array>, x: number, y: number) {
  const j = Math.round(Math.min(1, Math.max(0, x)) * (columns - 1));
  let top = 0;
  for (const { id } of [...bands].reverse()) {
    top += heights.get(id)?.[j] ?? 0;
    if (y <= top) return y >= 0 ? id : null;
  }
  return null;
}
/** Where the marks go: on the widest place of each band, wholly inside it and
    clear of one another. Bands that have no such place go without. */
export function marks(
  bands: Band[],
  heights: Map<string, Float32Array>,
  width: number,
  height: number,
) {
  const placed: { id: string; x: number; y: number; size: number }[] = [];
  if (width < 72) return placed;
  const bottom = new Float32Array(columns);
  const found = [...bands].reverse().map(({ id }) => {
    const h = heights.get(id)!;
    const base = bottom.slice();
    for (let j = 0; j < columns; j++) bottom[j] += h[j];
    return { id, h, base, most: Math.max(...h) };
  });
  const pixel = (columns - 1) / width;
  const edge = Math.ceil(36 * pixel);
  for (const { id, h, base } of found.sort((a, b) => b.most - a.most)) {
    let best: (typeof placed)[number] | undefined;
    let widest = 0;
    for (let j = edge; j < columns - edge; j += 4) {
      const size = Math.min(38, h[j] * height * 0.55);
      if (size < 20 || h[j] <= widest) continue;
      const x = j / pixel;
      const y = (base[j] + h[j] / 2) * height;
      // The band may be tall there and still too narrow, on a steep peak.
      const side = Math.round(size * 0.5 * pixel);
      const inside = [j - side, j + side].every(
        (k) => base[k] * height < y - 2 && (base[k] + h[k]) * height > y + 2,
      );
      if (!inside || placed.some((p) => Math.hypot(p.x - x, p.y - y) < (p.size + size) / 2 + 8))
        continue;
      best = { id, x, y, size };
      widest = h[j];
    }
    if (best) placed.push(best);
  }
  return placed;
}
/** Two or three round numbers below the highest point, each with the side on
    which its label stands clear of the bands, if there is one. `whole` for
    what is counted: there is no half a call. */
export function levels(peak: number, heights: Map<string, Float32Array>, whole = false) {
  if (!(peak > 0)) return [];
  const free = (n: number, from: number, to: number) => {
    for (let j = from; j < to; j += 4) {
      let top = 0;
      for (const h of heights.values()) top += h[j];
      if (top > n / peak) return false;
    }
    return true;
  };
  const near = Math.round(columns * 0.09);
  const side = (n: number): "right" | "left" | null =>
    free(n, columns - near, columns) ? "right" : free(n, 0, near) ? "left" : null;
  const rough = peak / 2.6;
  const unit = 10 ** Math.floor(Math.log10(rough));
  const step =
    [1, 2, 2.5, 5, 10]
      .map((n) => n * unit)
      .findLast((n) => n <= rough && (!whole || Number.isInteger(n))) ??
    (whole ? Math.max(1, unit) : unit);
  return Array.from({ length: Math.min(3, Math.floor(peak / step)) }, (_, i) => {
    const n = (i + 1) * step;
    return { n, side: side(n) };
  });
}

const hour = 3_600_000;
const day = 24 * hour;
const week = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
type Slots = { stepMin: number; list: Pick<TokenSlot, "at">[] };

/** The slots begin by the clock of today, before a change to summer time as well.
    So do their names: the parts of that clock, read as universal time. No local
    date in between, that would skip an hour once a year. */
const wall = (time: number, tz: number) => new Date(time + tz * 60_000);
const calendar = (d: Date) => `${d.getUTCMonth() + 1}月${d.getUTCDate()}日`;
const clock = (d: Date) =>
  [d.getUTCHours(), d.getUTCMinutes()].map((n) => String(n).padStart(2, "0")).join(":");
const here = () => -new Date().getTimezoneOffset();

/** The stretch of time behind one reading, in words. */
export function stretch({ stepMin, list }: Slots, i: number, until: number, tz = here()) {
  const step = stepMin * 60_000;
  const start = Date.parse(list[i].at);
  const open = start + step > until;
  const from = wall(start, tz);
  const to = wall(start + step, tz);
  if (step > day)
    return `${calendar(from)}–${open ? "今天" : calendar(wall(start + step - 60_000, tz))}`;
  const date = `${calendar(from)} ${week[from.getUTCDay()]}`;
  if (step === day) return date;
  const end = open ? "现在" : to.getUTCHours() + to.getUTCMinutes() ? clock(to) : "24:00";
  return `${list.length * step <= 1.1 * day ? "" : date + " "}${clock(from)}–${end}`;
}
/** Labels under the curve. Readings sit in the middle of their stretch of time. */
export function dates({ stepMin, list }: Slots, tz = here(), room = 8) {
  const step = stepMin * 60_000;
  // Counted on the clock of the slots: shifted by it, and read as universal time.
  const shift = tz * 60_000;
  const first = Date.parse(list[0]?.at) + shift + step / 2;
  const span = (list.length - 1) * step;
  if (!(span > 0)) return [];
  const out: { x: number; text: string }[] = [];
  const add = (at: Date, text: string) => {
    const x = (at.getTime() - first) / span;
    if (x > 0.015 && x < 0.985) out.push({ x, text });
  };
  if (span <= 1.1 * day) {
    const every = [1, 2, 3, 6].find((n) => span / hour / n <= room) ?? 6;
    const at = new Date(first - step / 2);
    at.setUTCMinutes(0, 0, 0);
    for (; at.getTime() <= first + span; at.setUTCHours(at.getUTCHours() + 1))
      if (at.getUTCHours() % every === 0) add(at, clock(at));
    return out;
  }
  if (span > 100 * day) {
    const at = new Date(first);
    at.setUTCDate(1);
    at.setUTCHours(0, 0, 0, 0);
    const every = Math.ceil(span / (30 * day) / room);
    for (; at.getTime() <= first + span; at.setUTCMonth(at.getUTCMonth() + every))
      add(at, at.getUTCMonth() + 1 + "月");
    return out;
  }
  const every = Math.ceil(span / day / room);
  const at = new Date(first + span);
  at.setUTCHours(12, 0, 0, 0);
  for (; at.getTime() >= first; at.setUTCDate(at.getUTCDate() - every))
    add(at, every > 1 ? calendar(at) : `${at.getUTCDate()}日 ${week[at.getUTCDay()]}`);
  return out.reverse();
}
