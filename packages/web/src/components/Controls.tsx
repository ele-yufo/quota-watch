"use client";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { Check, ChevronDown } from "lucide-react";

/** Closes something that is open on a click or focus elsewhere, or on Escape. */
export function useDismiss(
  open: boolean,
  bar: RefObject<HTMLElement | null>,
  close: (refocus: boolean) => void,
) {
  const latest = useRef(close);
  useEffect(() => {
    latest.current = close;
  });
  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      if (!bar.current?.contains(e.target as Node)) latest.current(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") latest.current(true);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", key);
    };
  }, [open, bar]);
}

/** For `onPointerLeave` and `onPointerCancel` of a chart. A finger cannot hover:
    what it pointed at stays when it is lifted, until something else is touched. */
export function useHold(area: RefObject<HTMLElement | null>, clear: () => void) {
  const [held, setHeld] = useState(false);
  const end = () => {
    setHeld(false);
    clear();
  };
  useDismiss(held, area, end);
  return (e: PointerEvent) =>
    e.type === "pointerleave" && e.pointerType === "touch" ? setHeld(true) : end();
}

export function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: readonly (readonly [T, string])[];
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <div
      className="segmented"
      role="group"
      aria-label={label}
      style={
        {
          "--n": options.length,
          "--i": options.findIndex(([key]) => key === value),
        } as CSSProperties
      }
    >
      {options.map(([key, title]) => (
        <button key={key} type="button" aria-pressed={value === key} onClick={() => onChange(key)}>
          {title}
        </button>
      ))}
    </div>
  );
}

export type Option = { value: string; title: string; icon?: ReactNode };
/** A list to choose one from. The focus stays on the button; arrows move the mark. */
export function Picker({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: Option[];
  value: string;
  onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState(0);
  const bar = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const chosen = Math.max(
    0,
    options.findIndex((o) => o.value === value),
  );
  useDismiss(open, bar, () => setOpen(false));
  const list = useRef<HTMLDivElement>(null);
  // The list follows the keys, not the pointer: that would move it from under it.
  const keyed = useRef(false);
  useLayoutEffect(() => {
    const box = list.current!;
    const option = box.children[at] as HTMLElement | undefined;
    if (!open || !keyed.current || !option) return;
    const over = option.offsetTop + option.offsetHeight + 6 - box.clientHeight;
    box.scrollTop = Math.min(option.offsetTop - 6, Math.max(box.scrollTop, over));
  }, [open, at]);
  const go = (i: number) => {
    keyed.current = true;
    setAt(i);
    setOpen(true);
  };
  const show = () => go(chosen);
  const typed = useRef({ text: "", time: 0 });
  /** Typing goes to the next name that starts that way, as in any list. */
  const seek = (letter: string) => {
    const again = Date.now() - typed.current.time < 700 ? typed.current.text : "";
    const text = again === letter ? letter : again + letter;
    typed.current = { text, time: Date.now() };
    const from = (open ? at : chosen) + (text.length > 1 ? 0 : 1);
    const n = options.length;
    const hit = Array.from({ length: n }, (_, i) => (from + i) % n).find((i) =>
      options[i].title.toLowerCase().startsWith(text),
    );
    if (hit !== undefined) go(hit);
  };
  const choose = (i: number) => {
    setOpen(false);
    trigger.current?.focus();
    if (options[i] && options[i].value !== value) onChange(options[i].value);
  };
  const current = options[chosen];
  return (
    <div className="picker" ref={bar} data-set={value ? "" : undefined}>
      <button
        ref={trigger}
        type="button"
        role="combobox"
        aria-label={label}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={id}
        aria-activedescendant={open ? id + at : undefined}
        onClick={() => (open ? setOpen(false) : show())}
        onKeyDown={(e) => {
          if (e.key === "Tab") return setOpen(false);
          const move = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: options.length - 1 }[
            e.key
          ];
          if (move !== undefined) {
            e.preventDefault();
            if (!open) show();
            else go((move + options.length) % options.length);
          } else if (open && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            choose(at);
          } else if (e.key.length === 1 && e.key !== " " && !e.metaKey && !e.ctrlKey && !e.altKey)
            seek(e.key.toLowerCase());
        }}
      >
        {current?.icon}
        <span>{current?.title}</span>
        <ChevronDown />
      </button>
      <div
        ref={list}
        className="popup rim"
        role="listbox"
        id={id}
        aria-label={label}
        hidden={!open}
      >
        {options.map((o, i) => (
          <div
            key={o.value}
            id={id + i}
            role="option"
            aria-selected={i === chosen}
            data-at={i === at || undefined}
            onPointerMove={() => {
              keyed.current = false;
              setAt(i);
            }}
            onClick={() => choose(i)}
          >
            {o.icon}
            <span>{o.title}</span>
            {i === chosen && <Check className="push" />}
          </div>
        ))}
      </div>
    </div>
  );
}
