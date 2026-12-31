"use client";

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { Check, CloudOff, LogOut, Monitor, Moon, RefreshCw, Sun, X } from "lucide-react";
import { useDismiss } from "./Controls";
import { Brand } from "./Identity";
import { clock } from "@/lib/quota";

const modes = [
  ["system", "跟随系统", Monitor],
  ["light", "浅色", Sun],
  ["dark", "深色", Moon],
] as const;
export function Preferences({ login = false }: { login?: boolean }) {
  const [mode, setMode] = useState("system");
  const [open, setOpen] = useState(false);
  const [error, setError] = useState(false);
  const bar = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => setMode(document.documentElement.dataset.theme ?? "system"), []);
  useDismiss(open, bar, (refocus) => {
    setOpen(false);
    if (refocus) trigger.current?.focus();
  });
  const Icon = modes.find(([val]) => val === mode)?.[2] ?? Monitor;
  async function logout() {
    try {
      const res = await fetch("/api/auth/logout", { method: "POST" });
      if (res.ok) {
        window.location.replace("/login");
        return;
      }
    } catch {
      /* Keep the session visible if logout failed. */
    }
    setError(true);
  }
  return (
    <div className="preferences" ref={bar}>
      <button
        ref={trigger}
        aria-label={login ? "切换外观" : "外观与退出"}
        aria-expanded={open}
        className="icon-btn"
        title="外观"
        onClick={() => setOpen(!open)}
      >
        <Icon />
      </button>
      <div className="popup rim" hidden={!open}>
        {modes.map(([val, label, Symbol]) => (
          <button
            key={val}
            aria-pressed={mode === val}
            onClick={() => {
              // The whole page at once: buttons would fade behind it otherwise.
              const root = document.documentElement;
              root.dataset.switching = "";
              root.dataset.theme = val;
              requestAnimationFrame(() =>
                requestAnimationFrame(() => delete root.dataset.switching),
              );
              setMode(val);
              setOpen(false);
              trigger.current?.focus();
              try {
                localStorage.setItem("theme-mode", val);
              } catch {
                /* per-page only */
              }
            }}
          >
            <Symbol />
            {label}
            {mode === val && <Check className="push" />}
          </button>
        ))}
        {!login && (
          <>
            <hr />
            <button onClick={logout}>
              <LogOut />
              退出登录
            </button>
            {error && <span role="alert">退出失败，请重试</span>}
          </>
        )}
      </div>
    </div>
  );
}

type Page = "overview" | "tokens" | "setup";
const nav = [
  ["overview", "/", "剩余额度"],
  ["tokens", "/tokens", "用量分析"],
  ["setup", "/setup", "渠道设置"],
] as const;
export function Shell({
  children,
  page,
  refresh,
  busy,
  readAt,
  offline,
  tools,
  wide = false,
  tone,
}: {
  children: ReactNode;
  page: Page;
  refresh?: () => void;
  busy?: boolean;
  readAt?: number;
  offline?: boolean;
  /** What only this page can do. */
  tools?: ReactNode;
  /** The page has parts that run from edge to edge and frames the rest itself. */
  wide?: boolean;
  /** Colour of the light over the page. */
  tone?: string;
}) {
  const top = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const onScroll = () => top.current?.classList.toggle("raised", window.scrollY > 4);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);
  // The mark of the current page slides along the bar into the next page. Where the bar
  // scrolls away it only does so from in view, to a page that opens at its top.
  useEffect(() => {
    const bar = top.current!;
    const leave = (e: Event & { activation?: { navigationType: string } | null }) => {
      const mark = bar.querySelector("[aria-current]")!.getBoundingClientRect();
      const away = mark.bottom <= 0 || e.activation?.navigationType === "traverse";
      bar.classList.toggle("parted", away && getComputedStyle(bar).position !== "sticky");
    };
    const back = () => bar.classList.remove("parted");
    window.addEventListener("pageswap", leave);
    window.addEventListener("pageshow", back);
    return () => {
      window.removeEventListener("pageswap", leave);
      window.removeEventListener("pageshow", back);
    };
  }, []);
  return (
    <>
      <a className="skip" href="#content">
        跳到主要内容
      </a>
      <header ref={top} className="topbar">
        <div className="frame top-inner">
          <a href="/" aria-label="Quota Watch 首页">
            <Brand />
          </a>
          <nav aria-label="主导航" className="rim">
            {nav.map(([id, href, name]) => (
              <a key={id} href={href} aria-current={id === page ? "page" : undefined}>
                {name}
              </a>
            ))}
          </nav>
          <div className="actions">
            {offline ? (
              <span className="fresh bad">
                <CloudOff />
                更新异常
              </span>
            ) : readAt ? (
              <span className="fresh" title="最近一次读取本地数据的时间">
                读取于 {clock(new Date(readAt), true)}
              </span>
            ) : null}
            {tools}
            {refresh && (
              <button
                type="button"
                className="icon-btn"
                aria-label="刷新"
                title="刷新"
                disabled={busy}
                onClick={refresh}
              >
                <RefreshCw className={busy ? "spinning" : ""} />
              </button>
            )}
            <Preferences />
          </div>
        </div>
      </header>
      <div
        className="aura"
        aria-hidden="true"
        data-page={page}
        style={{ "--aura": tone || undefined } as CSSProperties}
      />
      <main id="content" className={(wide ? "" : "frame ") + page}>
        {children}
      </main>
    </>
  );
}

export function Blank({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="blank">
      <h2 className="say">
        <span className="metal">{title}</span>
      </h2>
      {children}
    </div>
  );
}
export function Loading({ text = "正在读取数据" }: { text?: string }) {
  return (
    <div className="skeleton" role="status" aria-label={text}>
      <div />
    </div>
  );
}

export function Sheet({
  title,
  children,
  close,
  channel,
  tone,
  busy = false,
}: {
  channel?: string;
  tone?: string;
  busy?: boolean;
  title: string;
  children: ReactNode;
  close: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [leaving, setLeaving] = useState(false);
  function dismiss() {
    if (busy || leaving) return;
    if (matchMedia("(prefers-reduced-motion:reduce)").matches) close();
    else setLeaving(true);
  }
  // The fallback also closes on browsers that suppress CSS animations.
  const finish = useRef(close);
  useLayoutEffect(() => {
    finish.current = close;
  }, [close]);
  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(() => finish.current(), 190);
    return () => clearTimeout(timer);
  }, [leaving]);
  useLayoutEffect(() => {
    const origin = document.activeElement;
    const dialog = ref.current!;
    const before = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    dialog.showModal();
    return () => {
      dialog.close();
      document.body.style.overflow = before;
      if (origin instanceof HTMLElement && origin.isConnected)
        origin.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog
      className="sheet"
      data-channel={channel}
      data-leaving={leaving || undefined}
      style={{ "--tone": tone } as CSSProperties}
      ref={ref}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        dismiss();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) dismiss();
      }}
    >
      <div className="sheet-body" inert={leaving}>
        <header>
          <h2>{title}</h2>
          <button className="icon-btn" aria-label="关闭" disabled={busy} onClick={dismiss}>
            <X />
          </button>
        </header>
        {children}
      </div>
    </dialog>
  );
}
