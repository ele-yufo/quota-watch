"use client";
import {
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
} from "react";
import { bandAt, columns, levels, marks, stack, type Band } from "@/lib/flow";
import { mount } from "@/lib/gl";
import { RibbonPainter } from "@/lib/ribbons";
import { most } from "@/lib/shape";
import { areaOf, gradient, linearRgb, rank, toneOf } from "@/lib/tone";
import { useHold } from "./Controls";
import { ServiceIcon } from "./Identity";

const rest = 0.62;
/** Room above the highest point for the label of the reading line. */
const head = 46;
const span = 1150;
const ease = (t: number) => 1 - (1 - t) ** 4;

/**
 * What was used over time, one band per service, piled up from the ground.
 * Changes of range, measure or service flow from one shape into the next.
 */
export function Ribbons({
  bands,
  count,
  cursor,
  onCursor,
  active,
  onActive,
  pick,
  title,
  aloud,
  tick,
  whole,
}: {
  /** From top to bottom. */
  bands: Band[];
  /** Readings across the width. */
  count: number;
  cursor: number | null;
  onCursor: (i: number | null) => void;
  active: string | null;
  onActive: (id: string | null) => void;
  pick: (id: string) => void;
  title: (i: number) => string;
  aloud: (i: number) => string;
  tick: (n: number) => string;
  /** The measure counts things: no level between two of them. */
  whole: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const stage = useRef<ReturnType<typeof mount<RibbonPainter>>>(undefined);
  const [box, setBox] = useState({ width: 0, height: 0 });
  const scope = useId();
  const signature = JSON.stringify(bands);
  // The page renders on every move of the pointer; the shape is the same then.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const { heights, peak } = useMemo(() => stack(bands), [signature]);
  const latest = useRef({ heights, active });
  useLayoutEffect(() => {
    latest.current = { heights, active };
  });
  // Marks, levels and pointing need the size with and without a canvas.
  useLayoutEffect(() => {
    const measure = () => {
      const { width, height } = host.current!.getBoundingClientRect();
      const next = { width, height: Math.max(0, height - head) };
      setBox((old) => (old.width === width && old.height === next.height ? old : next));
    };
    const size = new ResizeObserver(measure);
    size.observe(host.current!);
    measure();
    return () => size.disconnect();
  }, []);
  const aim = useRef(rest);
  const reshape = useRef<() => void>(undefined);
  useLayoutEffect(() => reshape.current?.(), [heights]);
  useLayoutEffect(() => stage.current?.wake(), [active]);

  useLayoutEffect(() => {
    const surface = canvas.current!;
    const now = new Map<string, Float32Array>();
    let from = new Map<string, Float32Array>();
    const shown = new Map<string, number>();
    const flat = new Float32Array(columns);
    let crew: string[] = [];
    let progress = 0;
    let ceiling = 0;
    let dirty = true;
    let sun = -0.25;
    let pace = 620;
    let first = true;

    const enlist = () => {
      const { heights } = latest.current;
      from = new Map([...now].map(([id, h]) => [id, h.slice()]));
      for (const id of heights.keys()) if (!from.has(id)) from.set(id, flat);
      // The bottom band first, as they are piled up.
      crew = [...from.keys()].sort((a, b) => rank(b) - rank(a) || (a < b ? 1 : -1)).slice(0, most);
      progress = 0;
    };
    const flow = () => {
      const { heights } = latest.current;
      const edges = new Float32Array(columns * (crew.length + 1));
      const strands: number[] = [];
      crew.forEach((id, row) => {
        const a = from.get(id)!;
        const b = heights.get(id) ?? flat;
        const h = now.get(id) ?? new Float32Array(columns);
        let widest = 0;
        for (let j = 0; j < columns; j++) {
          // It arrives from the left, a little later at the far end.
          const t = Math.min(1, Math.max(0, progress * 1.4 - (0.4 * j) / columns));
          h[j] = a[j] + (b[j] - a[j]) * ease(t);
          const top = edges[row * columns + j] + h[j] * ceiling;
          edges[(row + 1) * columns + j] = top;
          widest = Math.max(widest, h[j]);
        }
        now.set(id, h);
        strands.push(Math.max(6, (widest * ceiling) / 4.5));
      });
      return { edges, strands };
    };
    const running = mount(host.current!, surface, () => new RibbonPainter(surface), {
      plan(painter, on) {
        ceiling = Math.max(0, on.height - head);
        if (first) enlist();
        first = false;
        const ends = crew.map((id) => areaOf(toneOf(id), on.light).map(linearRgb));
        painter.set({ ...on, colours: ends.map((e) => e[0]), second: ends.map((e) => e[1]) });
        dirty = true;
        return true;
      },
      frame(painter, step, calm) {
        const { heights, active } = latest.current;
        let moved = dirty;
        if (progress < 1 || dirty) {
          progress = calm ? 1 : Math.min(1, progress + step / span);
          const { edges, strands } = flow();
          painter.shape(edges, strands);
          moved = true;
          if (progress === 1) for (const id of now.keys()) if (!heights.has(id)) now.delete(id);
        }
        for (const id of crew) {
          const goal = active && active !== id ? 0.3 : 1;
          const at = shown.get(id) ?? goal;
          const next =
            calm || Math.abs(goal - at) < 0.004
              ? goal
              : at + (goal - at) * (1 - Math.exp(-step / 85));
          if (next !== shown.get(id)) moved = true;
          shown.set(id, next);
        }
        const light = calm ? rest : aim.current;
        const next =
          calm || Math.abs(light - sun) < 0.0006
            ? light
            : sun + (light - sun) * (1 - Math.exp(-step / pace));
        if (next === light) pace = 170;
        if (next !== sun) moved = true;
        sun = next;
        if (moved)
          painter.paint(
            crew.map((id) => shown.get(id)!),
            sun,
          );
        dirty = false;
        return moved;
      },
    });
    stage.current = running;
    reshape.current = () => {
      if (first) return running.plan();
      enlist();
      running.plan();
    };
    return () => {
      running.end();
      stage.current = undefined;
      reshape.current = undefined;
    };
  }, []);

  const last = Math.max(0, count - 1);
  const point = (event: PointerEvent) => {
    const area = host.current!.getBoundingClientRect();
    const x = (event.clientX - area.left) / area.width;
    aim.current = Math.min(1, Math.max(0, x));
    stage.current?.wake(200);
    onCursor(Math.round(aim.current * last));
    // A tap reads a time. One service alone is a tap on its name below.
    const over = bandAt(bands, heights, x, (area.bottom - event.clientY) / box.height);
    onActive(event.pointerType === "touch" ? null : over);
  };
  const leave = () => {
    aim.current = rest;
    stage.current?.wake(200);
    onCursor(null);
    onActive(null);
  };
  const release = useHold(host, leave);
  const line = (id: string) => {
    const at = 96;
    let up = "";
    let down = "";
    const i = bands.findIndex((b) => b.id === id);
    for (let k = 0; k <= at; k++) {
      const j = Math.round((k / at) * (columns - 1));
      let low = 0;
      for (const b of bands.slice(i + 1)) low += heights.get(b.id)![j];
      const high = low + heights.get(id)![j];
      const x = +((k / at) * 100).toFixed(2);
      up += `${k ? "L" : "M"}${x} ${+(100 - high * 100).toFixed(2)}`;
      down = `L${x} ${+(100 - low * 100).toFixed(2)}` + down;
    }
    return up + down + "Z";
  };
  return (
    <div
      ref={host}
      className="ribbons"
      style={{ "--head": head + "px" } as CSSProperties}
      data-over={active ? "" : undefined}
      onPointerMove={point}
      onPointerDown={point}
      onPointerLeave={release}
      onPointerCancel={release}
      onClick={() => active && pick(active)}
    >
      <div className="levels" aria-hidden="true">
        {levels(peak, heights, whole).map(({ n, side }, i) => (
          <span key={i} style={{ bottom: (n / peak) * box.height, textAlign: side ?? "end" }}>
            {side ? tick(n) : "\u00a0"}
          </span>
        ))}
      </div>
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        {bands.map(({ id }) => (
          <g key={id} data-off={(active && active !== id) || undefined}>
            <linearGradient id={scope + id}>
              {gradient(toneOf(id)).map((colour, i) => (
                <stop key={i} offset={i} stopColor={colour} />
              ))}
            </linearGradient>
            <path d={line(id)} fill={`url(#${scope + id})`} />
          </g>
        ))}
      </svg>
      <canvas ref={canvas} aria-hidden="true" />
      {marks(bands, heights, box.width, box.height).map(({ id, x, y, size }) => (
        <span
          key={id}
          className="cap"
          aria-hidden="true"
          data-off={(active && active !== id) || undefined}
          style={
            { "--x": x + "px", "--y": -y + "px", "--size": size.toFixed(1) + "px" } as CSSProperties
          }
        >
          <ServiceIcon id={id} />
        </span>
      ))}
      {cursor !== null && (
        <span
          className="scrub"
          aria-hidden="true"
          style={{ "--x": last ? cursor / last : 0.5 } as CSSProperties}
        >
          <span className="pill">{title(cursor)}</span>
        </span>
      )}
      <input
        type="range"
        min={0}
        max={last}
        value={cursor ?? last}
        aria-label="按时间查看用量"
        aria-valuetext={aloud(cursor ?? last)}
        onFocus={(e) => e.currentTarget.matches(":focus-visible") && onCursor(cursor ?? last)}
        onBlur={() => onCursor(null)}
        onChange={(e) => onCursor(Number(e.target.value))}
      />
    </div>
  );
}
