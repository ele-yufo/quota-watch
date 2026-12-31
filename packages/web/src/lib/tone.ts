/** One colour per service, the same on every page. OKLCH, for the dark ground.
    The default order of services runs through them from warm to cool. */
type LCH = readonly [number, number, number];
const tones: Record<string, LCH> = {
  claude: [0.78, 0.1, 48],
  codex: [0.82, 0.085, 80],
  antigravity: [0.79, 0.075, 130],
  "glm-cn": [0.75, 0.085, 185],
  commandcode: [0.74, 0.1, 228],
  kimi: [0.7, 0.12, 262],
  grok: [0.71, 0.11, 298],
  "opencode-go": [0.74, 0.1, 340],
  // What was read from a cache, for everybody together.
  cache: [0.8, 0.065, 195],
  other: [0.68, 0.012, 300],
  // Media and GPU accounts, after their marks.
  flow: [0.74, 0.1, 250],
  libtv: [0.84, 0.13, 122],
  elevenlabs: [0.8, 0.035, 80],
  suno: [0.75, 0.11, 5],
  dreamina: [0.79, 0.09, 205],
  colab: [0.79, 0.12, 65],
  autodl: [0.72, 0.12, 257],
};
/** Where a service belongs, top to bottom, wherever several are piled up. */
export const rank = (service: string) => {
  const i = Object.keys(tones).indexOf(service);
  return i < 0 ? 99 : i;
};
const spare: LCH[] = [
  [0.76, 0.09, 12],
  [0.78, 0.08, 105],
  [0.76, 0.08, 160],
  [0.73, 0.1, 245],
  [0.72, 0.1, 318],
];
/** How much is left, by the whole number that is shown. Only what needs attention has a
    colour: a page where every number has one says nothing with it. */
export type Level = "fine" | "less" | "low";
export function levelOf(left: number): Level {
  const shown = Math.round(left);
  return shown < 15 ? "low" : shown < 30 ? "less" : "fine";
}
/** Used up, or nearly: the same red as the words that say so. */
const alarm: LCH = [0.69, 0.165, 28];

export function toneOf(service: string, low = false): LCH {
  if (low) return alarm;
  let sum = 0;
  for (const c of service) sum += c.charCodeAt(0);
  return tones[service] ?? spare[sum % spare.length];
}
/** Paper reflects more than a dark ground does: deeper, and more of it. */
export const onLight = ([l, c, h]: LCH): LCH => [l - 0.125, c * 1.16, h];

/** A wide area needs less depth than a line does, and a second colour at its far
    end: a little lighter, on towards the next hue. */
export const areaOf = ([l, c, h]: LCH, light: boolean): [LCH, LCH] =>
  light
    ? [
        [l - 0.03, c * 1.06, h],
        [l - 0.01, c * 1.12, h + 8],
      ]
    : [
        [l - 0.02, c * 0.96, h],
        [l + 0.005, c, h + 14],
      ];
/** Both ends as colours of the page. */
export const gradient = (tone: LCH) =>
  [0, 1].map(
    (i) => `light-dark(${oklch(areaOf(tone, true)[i])}, ${oklch(areaOf(tone, false)[i])})`,
  );

const oklch = ([l, c, h]: LCH) => `oklch(${+l.toFixed(3)} ${+c.toFixed(3)} ${h})`;
export const css = (tone: LCH) => `light-dark(${oklch(onLight(tone))}, ${oklch(tone)})`;

export function linearRgb([L, C, h]: LCH): [number, number, number] {
  const a = C * Math.cos((h * Math.PI) / 180);
  const b = C * Math.sin((h * Math.PI) / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}
