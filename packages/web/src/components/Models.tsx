"use client";
import type { CSSProperties, RefObject } from "react";
import { percent, type Channel } from "@/lib/quota";
import { css, levelOf, toneOf } from "@/lib/tone";
import type { Point } from "@/lib/trend";
import { aloud, phrase } from "@/lib/words";
import { Digits } from "./Digits";

/** What every service on the page can do. */
export type ItemProps = {
  p: Channel;
  now: number;
  select: () => void;
  relative: boolean;
  points: Point[];
  hover: (id: string | null) => void;
};
/** Pointing at something is the same everywhere: with the mouse or with the keyboard. */
export const pointing = (id: string, hover: (id: string | null) => void) => ({
  onPointerEnter: (e: React.PointerEvent<HTMLElement>) => e.pointerType === "mouse" && hover(id),
  onFocus: (e: React.FocusEvent<HTMLElement>) =>
    e.currentTarget.matches(":focus-visible") && hover(id),
  onBlur: () => hover(null),
});
export const isLow = (p: Channel) => !!p.primary && levelOf(p.primary.remainingPct) === "low";

/** How much, then who, and one thing to know about it. */
function Model({ p, now, select, relative, points, hover, dim }: ItemProps & { dim: boolean }) {
  const w = p.primary;
  const { text, more, level } = phrase(p, points, now, relative);
  return (
    <button
      className="model"
      data-provider={p.providerType}
      data-off={dim || undefined}
      style={{ "--tone": css(toneOf(p.providerType, isLow(p))) } as CSSProperties}
      onClick={select}
      {...pointing(p.providerId, hover)}
      aria-haspopup="dialog"
    >
      <span className="figure number" data-level={w && levelOf(w.remainingPct)}>
        {w ? <Digits text={percent(w.remainingPct)} /> : <small>—</small>}
        {w && <small>%</small>}
      </span>
      <span className="who">
        <span className="name" title={p.displayName}>
          {p.displayName}
        </span>
        {/* Whatever is shown, all of it is read out. */}
        <span className="sr-only">{aloud(p, points, now, relative)}</span>
        <span className="phrase" data-level={level} aria-hidden="true">
          <span>{text}</span>
          {more && <span>{more}</span>}
        </span>
      </span>
    </button>
  );
}

/** The models of the rainbow as a list, in the same order. */
export function Models({
  list,
  pointed,
  hover,
  box,
}: {
  list: ItemProps[];
  pointed?: Channel;
  hover: (id: string | null) => void;
  box: RefObject<HTMLDivElement | null>;
}) {
  return (
    <div
      ref={box}
      className="roster"
      onPointerLeave={(e) => e.pointerType === "mouse" && hover(null)}
      onKeyDown={(event) => {
        const keys = ["ArrowUp", "ArrowDown", "Home", "End"];
        if (!keys.includes(event.key) || event.altKey || event.metaKey || event.ctrlKey) return;
        const items = Array.from(event.currentTarget.querySelectorAll("button"));
        const i = items.indexOf(event.target as HTMLButtonElement);
        if (i < 0) return;
        event.preventDefault();
        const next =
          event.key === "Home"
            ? 0
            : event.key === "End"
              ? items.length - 1
              : i + (event.key === "ArrowUp" ? -1 : 1);
        const target = items[(next + items.length) % items.length];
        target.focus({ preventScroll: true });
        target.scrollIntoView({ block: "nearest" });
      }}
    >
      {list.map((item) => (
        <Model key={item.p.providerId} dim={!!pointed && pointed !== item.p} {...item} />
      ))}
    </div>
  );
}
