"use client";
import { useLayoutEffect, useRef, type CSSProperties } from "react";
import { ArcPainter } from "@/lib/arcs";
import { mount } from "@/lib/gl";
import { percent } from "@/lib/quota";
import { arcAt, band, isShort, most, pitchFor, widePitchFor } from "@/lib/shape";
import { css, levelOf, linearRgb, onLight, toneOf } from "@/lib/tone";
import { ServiceIcon } from "./Identity";

export type Ring = {
  id: string;
  service: string;
  /** 0..1; undefined while there is no reading. */
  value?: number;
  low?: boolean;
  /** The percentage, for the number on the arc. */
  left?: number;
};
const rest = 0.36;

/**
 * One arc per service, as long as what is left of it. The arcs are CSS first:
 * --v and --on are transitioned by the browser, the caps and the plain version
 * follow them directly, and the canvas only reads them while something moves.
 */
export function Arcs({
  rings,
  active,
  hover,
  pick,
  pitch,
  phone = false,
  plain = false,
}: {
  rings: Ring[];
  active?: string | null;
  hover?: (id: string | null) => void;
  pick?: (id: string) => void;
  pitch?: number;
  /** Wider arcs, and a tap does what pointing does. */
  phone?: boolean;
  /** Without the service marks at the ends. */
  plain?: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const refresh = useRef<() => void>(undefined);
  // The arc under a finger that has come down on a phone, and the one shown until then.
  // Both may have changed by the time of the click.
  const touch = useRef<{ id: string | null; was?: string | null } | null>(null);
  const p = pitch ?? (phone ? widePitchFor : pitchFor)(rings.length);
  const latest = useRef({ rings, p });
  // Parents render on every tick of the clock; the canvas has nothing to do then,
  // unless the window has moved to a screen of another density.
  const seen = JSON.stringify([p, active, rings, globalThis.devicePixelRatio]);
  useLayoutEffect(() => {
    latest.current = { rings, p };
  });
  useLayoutEffect(() => refresh.current?.(), [seen]);

  useLayoutEffect(() => {
    const box = host.current!;
    const surface = canvas.current!;
    let last = "";
    let sun = matchMedia("(prefers-reduced-motion: reduce)").matches ? rest : -0.3;
    let aim = rest;
    let pace = 520;

    const stage = mount(box, surface, () => new ArcPainter(surface), {
      fits: () => latest.current.rings.length <= most,
      plan(painter, on) {
        const { rings, p } = latest.current;
        const outer = box.getBoundingClientRect();
        const area = surface.getBoundingClientRect();
        if (!outer.width) return false;
        const radius = outer.width / (2 + band * p);
        painter.set({
          ...on,
          x: outer.left - area.left + outer.width / 2,
          y: outer.top - area.top + radius * (1 + (band * p) / 2),
          radius,
          pitch: radius * p,
          colours: rings.map((ring) => {
            const tone = toneOf(ring.service, ring.low);
            return linearRgb(on.light ? onLight(tone) : tone);
          }),
        });
        last = "";
        return true;
      },
      frame(painter, step, calm) {
        sun = calm ? rest : sun + (aim - sun) * (1 - Math.exp(-step / pace));
        if (Math.abs(aim - sun) < 0.0008) {
          sun = aim;
          pace = 150;
        }
        const levels: number[] = [];
        const shown: number[] = [];
        for (const ring of box.querySelectorAll("[data-ring]")) {
          const style = getComputedStyle(ring);
          levels.push(parseFloat(style.getPropertyValue("--v")) || 0);
          shown.push(parseFloat(style.getPropertyValue("--on")) || 0);
        }
        const state = [sun, ...levels, ...shown].join();
        if (state === last) return false;
        painter.paint(levels, shown, sun);
        last = state;
        return true;
      },
    });
    refresh.current = stage.plan;
    const follow = (event: PointerEvent) => {
      if (event.pointerType !== "mouse" || stage.calm.matches) return;
      const { rings, p } = latest.current;
      const area = box.getBoundingClientRect();
      const radius = area.width / (2 + band * p);
      const x = event.clientX - area.left - area.width / 2;
      const y = area.top + radius - event.clientY;
      const near = Math.hypot(x, y) < radius * 1.35 && y > -radius * 0.25 && rings.length > 0;
      const next = near
        ? Math.min(0.92, Math.max(0.08, Math.atan2(Math.max(y, 0), -x) / Math.PI))
        : rest;
      if (next === aim) return;
      aim = next;
      stage.wake(200);
    };
    const moving = () => stage.wake();
    box.addEventListener("transitionrun", moving);
    box.addEventListener("transitionstart", moving);
    window.addEventListener("pointermove", follow, { passive: true });
    return () => {
      stage.end();
      box.removeEventListener("transitionrun", moving);
      box.removeEventListener("transitionstart", moving);
      window.removeEventListener("pointermove", follow);
      refresh.current = undefined;
    };
  }, []);
  const under = (event: { clientX: number; clientY: number }) => {
    const area = host.current!.getBoundingClientRect();
    const radius = area.width / (2 + band * p);
    const i = arcAt(
      event.clientX - area.left - area.width / 2,
      event.clientY - area.top - radius * (1 + (band * p) / 2),
      radius,
      p,
      rings.length,
    );
    return rings[i]?.id ?? null;
  };
  return (
    <div
      ref={host}
      className="arcs"
      aria-hidden="true"
      style={{ "--p": p } as CSSProperties}
      onPointerMove={hover && ((e) => e.pointerType === "mouse" && hover(under(e)))}
      onPointerLeave={hover && ((e) => e.pointerType === "mouse" && hover(null))}
      onPointerDown={(e) => {
        touch.current = phone && e.pointerType === "touch" ? { id: under(e), was: active } : null;
      }}
      onClick={
        pick &&
        ((e) => {
          const finger = touch.current;
          const id = finger ? finger.id : under(e);
          if (!id) return;
          // A finger cannot point first, so there its tap does what pointing does.
          if (finger && hover) hover(finger.was === id ? null : id);
          else pick(id);
        })
      }
      data-over={active ? "" : undefined}
    >
      <canvas ref={canvas} />
      {rings.map((ring, i) => (
        <span
          key={ring.id}
          className="arc"
          data-ring={ring.id}
          data-off={(active && active !== ring.id) || undefined}
          data-void={ring.value === undefined || undefined}
          data-low={ring.low || undefined}
          style={
            {
              "--i": i,
              "--v": ring.value ?? 0,
              "--tone": css(toneOf(ring.service, ring.low)),
            } as CSSProperties
          }
        >
          {!plain && (
            <span className="cap">
              <ServiceIcon id={ring.service} />
            </span>
          )}
          {ring.left !== undefined && rings.length <= (phone ? 8 : 10) && (
            <b
              className="mark"
              data-ahead={isShort(ring.value ?? 0, i, p) || undefined}
              data-long={percent(ring.left).length > 2 || undefined}
              data-level={levelOf(ring.left)}
            >
              {percent(ring.left)}
            </b>
          )}
        </span>
      ))}
    </div>
  );
}
