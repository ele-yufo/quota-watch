"use client";
import { useLayoutEffect, useRef } from "react";
import { hollow } from "@/lib/shape";
import type { Statement as Said } from "@/lib/statement";
import { Note, Say } from "./Say";

/** Between the words and the innermost arc. */
const clear = 14;
/** The first line keeps to one line: its type gives way, and in the end the name. */
function settle(words: HTMLElement, arcs: number | undefined) {
  const [say, first, last] = words.children as HTMLCollectionOf<HTMLElement>;
  const stage = words.parentElement!.getBoundingClientRect();
  const moments = [...words.querySelectorAll<HTMLElement>(".moment")];
  for (const part of [...words.querySelectorAll("p"), ...moments]) part.hidden = false;
  if (last) {
    // More than three lines leave no room for the first: then it has to do without one of
    // the moments or without all, and in the end without the last line. The detail has them.
    const fits = (kept: HTMLElement[], end = true) => {
      for (const m of moments) m.hidden = !kept.includes(m);
      last.hidden = !end;
      if (!end) return true;
      const lines = last.getBoundingClientRect().bottom - first.getBoundingClientRect().top;
      return lines <= 3.5 * parseFloat(getComputedStyle(last).lineHeight);
    };
    const fewer = moments.map((m) => moments.filter((x) => x !== m));
    if (![moments, ...fewer, []].some((kept) => fits(kept)) && arcs) fits(moments, false);
  }
  const { radius, foot } = hollow(stage.width, arcs ?? 0);
  const smallest = arcs ? 0.6 : 0.7;
  // As wide as it would be if there were no end to the line.
  say.style.cssText = "width: max-content; max-width: none";
  for (let fit = 1; ; fit = Math.max(smallest, fit - 0.05)) {
    words.style.setProperty("--fit", String(fit));
    const { top, width, height } = say.getBoundingClientRect();
    // How wide the hollow is where the letters are highest.
    const up = stage.top + foot - top - height * 0.18;
    const room = arcs ? 2 * (Math.sqrt(Math.max(0, radius ** 2 - up ** 2)) - clear) : stage.width;
    if (width > room && fit > smallest) continue;
    say.style.cssText = width > room ? `max-width: ${Math.max(0, room)}px` : "";
    return;
  }
}

/** A number stays with what it counts. */
const whole = (note: string) => note.replace(/ (?=[\d<>$¥])|(?<=\d) /g, "\u00a0");

/** What it all comes to, in the hollow of that many arcs or, on a phone, above them. */
export function Statement({ said, arcs, hold }: { said: Said; arcs?: number; hold?: boolean }) {
  const words = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const look = () => settle(words.current!, arcs);
    look();
    const size = new ResizeObserver(look);
    size.observe(words.current!.parentElement!);
    document.fonts.addEventListener("loadingdone", look);
    return () => {
      size.disconnect();
      document.fonts.removeEventListener("loadingdone", look);
    };
  }, [said, arcs]);
  return (
    <div ref={words} className="statement" aria-hidden="true" data-hold={hold || undefined}>
      <p className="say">
        <Say said={said} />
      </p>
      {said.notes.map((note) => (
        <p key={note}>
          <Note text={whole(note)} />
        </p>
      ))}
    </div>
  );
}
