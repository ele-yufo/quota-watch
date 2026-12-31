"use client";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
} from "react";
import { Check, ChevronRight, KeyRound, Plus, Search, ShieldCheck, Unplug, X } from "lucide-react";
import { Blank, Loading, Sheet, Shell } from "@/components/Chrome";
import { ServiceIcon } from "@/components/Identity";
import { Left } from "@/components/Say";
import { Segmented } from "@/components/Controls";
import type { DaemonStatus, QuotaApiProvider } from "@/lib/types";
import { failure, query } from "@/lib/client";
import { amount, health, present, remaining, unit, type Channel } from "@/lib/quota";
import { css, toneOf } from "@/lib/tone";
import type { ProviderAuthMeta } from "@quota-watch/core";

type Config = { id: string; provider: string; displayName: string; enabled: boolean };
type Providers = { meta: ProviderAuthMeta[]; configured: Config[] };
type Scan = {
  found: boolean;
  account?: string;
  expired?: boolean;
  source?: string;
  hint?: string;
  importable?: boolean;
};
type Save = (slug: string, body: Record<string, unknown>) => void;
const json = (method: string, body: unknown) => ({
  method,
  body: JSON.stringify(body),
  headers: { "Content-Type": "application/json" },
});

function Privacy() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    try {
      setOpen(localStorage.getItem("qw.privacy.ack") !== "1");
    } catch {
      setOpen(true);
    }
  }, []);
  if (!open) return null;
  return (
    <aside className="privacy panel rim">
      <ShieldCheck />
      <div>
        <h2>凭据保存在运行采集服务的设备上</h2>
        <p>
          采集时可复用本机 CLI
          登录，部分服务会更新并写回凭据。手动添加的密钥保存在本地数据库，网页不会再显示。移除渠道会清除本应用保存的凭据，不会退出官方
          CLI。
        </p>
      </div>
      <button
        className="icon-btn"
        aria-label="关闭凭据说明"
        onClick={() => {
          setOpen(false);
          try {
            localStorage.setItem("qw.privacy.ack", "1");
          } catch {}
        }}
      >
        <X />
      </button>
    </aside>
  );
}

function HintText({ text }: { text: string }) {
  return text
    .split(/(`[^`]+`)/g)
    .map((part, i) =>
      part.length > 1 && part.startsWith("`") && part.endsWith("`") ? (
        <code key={i}>{part.slice(1, -1)}</code>
      ) : (
        part
      ),
    );
}

function Connector({
  meta: m,
  current,
  busy,
  save,
  remove,
}: {
  meta: ProviderAuthMeta;
  current?: Config;
  busy: boolean;
  save: Save;
  remove: () => void;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [scan, setScan] = useState<Scan>();
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [cookie, setCookie] = useState(false);
  const oauth = m.authKind === "oauth-file";
  const isGo = m.slug === "opencode-go";
  const fields = (m.fields ?? []).filter(
    (f) => !isGo || (cookie ? f.key !== "apiKey" : f.key === "apiKey"),
  );
  const off = busy || scanning;
  async function detect() {
    setScanning(true);
    setError("");
    try {
      setScan(await query<Scan>("/api/auth/scan?slug=" + encodeURIComponent(m.slug)));
    } catch (e) {
      setError(failure(e));
    } finally {
      setScanning(false);
    }
  }
  function submit(e: FormEvent) {
    e.preventDefault();
    if (off) return;
    const credentials = Object.fromEntries(
      fields.map((f) => [f.key, values[f.key]?.trim()]).filter(([, value]) => value),
    );
    save(m.slug, { credentials });
  }
  return (
    <>
      <div className="detail-head">
        <span className="cap">
          <ServiceIcon id={m.slug} />
        </span>
        <h3>{current?.displayName ?? m.displayName}</h3>
        <span>{current ? (current.enabled ? "正在采集" : "已暂停") : "未连接"}</span>
      </div>
      {m.available === false ? (
        <p>暂不支持连接此服务。</p>
      ) : (
        <>
          {isGo && (
            <Segmented
              label="连接方式"
              options={[
                ["", "API Key"],
                ["cookie", "Cookie"],
              ]}
              value={cookie ? "cookie" : ""}
              onChange={(value) => {
                setCookie(!!value);
                setError("");
              }}
            />
          )}
          {(oauth || cookie) && (
            <div className="detect">
              <p>
                <HintText text={m.cliLoginHint ?? "检测采集设备上已有的登录凭据。"} />
              </p>
              <button className="btn" disabled={off} onClick={detect}>
                <Search />
                {scanning ? "检测中…" : "检测本机凭据"}
              </button>
              {scan && (
                <p role="status">
                  {scan.found
                    ? "已检测到 " +
                      (scan.account ?? scan.source ?? "凭据") +
                      (scan.expired ? "，登录已过期" : "")
                    : (scan.hint ?? "未检测到登录凭据")}
                </p>
              )}
              {error && (
                <p className="bad" role="alert">
                  {error}
                </p>
              )}
              {cookie && scan?.found && scan.importable && (
                <button
                  className="btn primary"
                  disabled={off}
                  onClick={() => save(m.slug, { autoImport: true })}
                >
                  导入 Cookie
                </button>
              )}
            </div>
          )}
          <form onSubmit={submit} className="connection">
            {m.envVar && !cookie && (
              <button
                type="button"
                className="btn"
                disabled={off}
                onClick={() =>
                  save(m.slug, { autoImport: true, ...(isGo ? { source: "env" } : {}) })
                }
              >
                <KeyRound />
                导入 {m.envVar}
              </button>
            )}
            {fields.map((f) => (
              <label key={f.key}>
                {f.label}
                <input
                  type="password"
                  autoComplete="new-password"
                  value={values[f.key] ?? ""}
                  disabled={off}
                  required={!oauth}
                  onChange={(e) => setValues({ ...values, [f.key]: e.target.value })}
                />
                {f.hint && (
                  <small>
                    <HintText text={f.hint} />
                  </small>
                )}
              </label>
            ))}
            <button
              type="submit"
              className="btn primary"
              disabled={off || (!oauth && fields.some((f) => !values[f.key]?.trim()))}
            >
              {busy ? "处理中…" : current ? (oauth ? "重新连接" : "保存新凭据") : "连接服务"}
            </button>
          </form>
        </>
      )}
      {current && (
        <div className="remove">
          {!confirm ? (
            <button className="link bad" disabled={off} onClick={() => setConfirm(true)}>
              <Unplug />
              移除渠道
            </button>
          ) : (
            <>
              <p>移除 {current.displayName} 及其本地凭据和配额记录？此操作无法撤销。</p>
              <div className="buttons">
                <button className="btn" disabled={off} onClick={() => setConfirm(false)}>
                  取消
                </button>
                <button className="btn danger" disabled={off} onClick={remove}>
                  确认移除
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </>
  );
}

/** What a connected account last said, in one line. */
function State({
  config,
  channel,
  now,
  failed,
}: {
  config: Config;
  channel?: Channel;
  now: number;
  failed: boolean;
}) {
  if (!config.enabled) return <small>已暂停</small>;
  const w = channel?.primary;
  // The answer has every account but the one of a pair that is not in use now.
  if (!channel && !failed) return <small>{now ? "备用中，首页不显示" : "正在读取"}</small>;
  const issue = channel ? health(channel, now) : "读取失败";
  if (issue) return <small className="issue">{issue}</small>;
  return (
    <small>
      {!w ? (
        "正在采集"
      ) : w.windowKind === "balance" ? (
        <>
          剩余{" "}
          <b className="left" data-level={remaining(w) > 0 ? undefined : "low"}>
            {amount(w)}
          </b>{" "}
          {unit(w)}
        </>
      ) : (
        <>
          剩余 <Left value={w.remainingPct} />
        </>
      )}
    </small>
  );
}

export default function Setup() {
  const [data, setData] = useState<Providers>();
  const [online, setOnline] = useState<boolean>();
  const [channels, setChannels] = useState(new Map<string, Channel>());
  const [readAt, setReadAt] = useState(0);
  const [unread, setUnread] = useState(false);
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<{ id: string } | { slug: string } | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const waiting = useRef(new Set<string>());
  const readings = useCallback(async () => {
    const [status, quota] = await Promise.all([
      query<DaemonStatus>("/api/daemon").catch(() => null),
      query<QuotaApiProvider[]>("/api/quota").catch(() => null),
    ]);
    setOnline(status?.running ?? false);
    // What was read before stays; its age tells when it is out of date.
    if (quota) setChannels(new Map(quota.map((p) => [p.providerId, present(p)])));
    setUnread(!quota);
    setReadAt(Date.now());
  }, []);
  const load = useCallback(async () => {
    setError("");
    try {
      const [d] = await Promise.all([query<Providers>("/api/providers"), readings()]);
      setData(d);
    } catch (e) {
      setError(failure(e));
    }
  }, [readings]);
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("id");
    if (id) setSelected({ id });
    void load();
    // A first reading arrives some seconds after a service was connected.
    const again = () => {
      if (!document.hidden) void readings();
    };
    const timer = setInterval(again, 10_000);
    document.addEventListener("visibilitychange", again);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", again);
    };
  }, [load, readings]);
  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(() => setMessage(""), 3200);
    return () => clearTimeout(timer);
  }, [message]);
  function close() {
    setSelected(null);
    setError("");
    if (window.location.search) window.history.replaceState(null, "", "/setup");
  }
  async function update(url: string, init: RequestInit, done: string) {
    if (busy) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await query(url, init, 25000);
      close();
      setMessage(done);
      await load();
    } catch (e) {
      setError(failure(e));
    } finally {
      setBusy(false);
    }
  }
  /** The switch moves at once, and back again if the change was refused. */
  async function toggle(c: Config) {
    if (waiting.current.has(c.id)) return;
    waiting.current.add(c.id);
    const show = (enabled: boolean) =>
      setData(
        (d) =>
          d && {
            ...d,
            configured: d.configured.map((x) => (x.id === c.id ? { ...x, enabled } : x)),
          },
      );
    show(!c.enabled);
    setError("");
    setMessage("");
    try {
      await query("/api/providers", json("PATCH", { id: c.id, enabled: !c.enabled }), 25000);
      setMessage(c.displayName + (c.enabled ? " 已暂停" : " 已启用"));
      void readings();
    } catch (e) {
      show(c.enabled);
      setError(failure(e));
    } finally {
      waiting.current.delete(c.id);
    }
  }
  const current =
    selected && "id" in selected ? data?.configured.find((c) => c.id === selected.id) : undefined;
  const selectedSlug =
    current?.provider ?? (selected && "slug" in selected ? selected.slug : undefined);
  const meta = data?.meta.find((m) => m.slug === selectedSlug);
  const match = (s: string) => s.toLowerCase().includes(filter.trim().toLowerCase());
  const options =
    data?.meta.filter((m) => !data.configured.some((c) => c.provider === m.slug)) ?? [];
  const connected = data?.configured.filter((c) => match(c.displayName + " " + c.provider)) ?? [];
  const available = options.filter((m) => match(m.displayName + " " + m.slug));
  const problem = error && (
    <div className="warning" role="alert">
      {error}
    </div>
  );

  const registry = new Map(data?.meta.map((m) => [m.slug, m]));
  const category = (kind: string) =>
    connected
      .filter((c) => (registry.get(c.provider)?.category ?? "llm") === kind)
      .sort(
        (a, b) =>
          (registry.get(a.provider)?.displayPriority ?? 0) -
          (registry.get(b.provider)?.displayPriority ?? 0),
      );
  const lms = category("llm");
  const others = [
    ["媒体服务", category("media")],
    ["GPU 服务", category("gpu")],
  ] as const;
  const running = data?.configured.filter((c) => c.enabled).length ?? 0;
  function group(title: string, list: Config[]) {
    if (!list.length) return null;
    return (
      <section key={title} className="panel rim">
        <div className="section-bar">
          <h2>{title}</h2>
          <span className="hint count">
            已启用 {list.filter((c) => c.enabled).length} / {list.length}
          </span>
        </div>
        {list.map((c) => (
          <div
            key={c.id}
            className="config-line"
            data-paused={!c.enabled || undefined}
            style={{ "--tone": css(toneOf(c.provider)) } as CSSProperties}
          >
            <button
              className="config-open"
              aria-haspopup="dialog"
              onClick={() => {
                setError("");
                setSelected({ id: c.id });
              }}
              disabled={busy || !registry.has(c.provider)}
            >
              <span className="cap">
                <ServiceIcon id={c.provider} />
              </span>
              <span>
                {c.displayName}
                <State config={c} channel={channels.get(c.id)} now={readAt} failed={unread} />
              </span>
              <ChevronRight />
            </button>
            <button
              role="switch"
              type="button"
              className="switch"
              disabled={busy}
              aria-checked={c.enabled}
              aria-label={"采集 " + c.displayName}
              onClick={() => toggle(c)}
            >
              <i />
            </button>
          </div>
        ))}
      </section>
    );
  }
  return (
    <Shell page="setup" offline={online === false}>
      <div className="page-title">
        <h1>
          <span className="metal">
            {!data ? "渠道设置" : running ? `${running} 个服务正在采集` : "没有服务在采集"}
          </span>
        </h1>
        <p>关闭后会暂停采集，并从首页隐藏</p>
        <label className="search">
          <Search />
          <input
            type="search"
            placeholder="查找服务"
            aria-label="查找服务"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        </label>
      </div>
      <Privacy />
      {online === false && (
        <div className="warning">采集服务离线。请在采集设备上启动 quota-watch daemon。</div>
      )}
      {!meta && problem}
      <div className="toast" role="status" data-on={(message && !error) || undefined}>
        <Check />
        {message}
      </div>
      {!data ? (
        error ? (
          <button className="btn" onClick={load}>
            重试
          </button>
        ) : (
          <Loading />
        )
      ) : (
        <>
          {!connected.length && !available.length && <Blank title="没有匹配的服务" />}
          <div className="settings-grid">
            {group("模型服务", lms)}
            {others.some(([, list]) => list.length) && (
              <div>{others.map(([title, list]) => group(title, list))}</div>
            )}
          </div>
          {available.length > 0 && (
            <section className="offers">
              <h2>添加服务</h2>
              <div>
                {available.map((m) => (
                  <button
                    className="rim"
                    key={m.slug}
                    style={{ "--tone": css(toneOf(m.slug)) } as CSSProperties}
                    disabled={busy || m.available === false}
                    onClick={() => {
                      setError("");
                      setSelected({ slug: m.slug });
                    }}
                  >
                    <span className="cap">
                      <ServiceIcon id={m.slug} />
                    </span>
                    <span>{m.displayName}</span>
                    {m.available === false ? <small>暂不可用</small> : <Plus />}
                  </button>
                ))}
              </div>
            </section>
          )}
        </>
      )}
      {meta && (
        <Sheet
          title={current ? "管理渠道" : "添加服务"}
          busy={busy}
          channel={meta.slug}
          tone={css(toneOf(meta.slug))}
          close={() => {
            if (!busy) close();
          }}
        >
          <Connector
            meta={meta}
            current={current}
            busy={busy}
            save={(slug, body) =>
              update(
                "/api/providers",
                json("POST", { slug, id: current?.id, ...body }),
                meta.displayName + " 已保存",
              )
            }
            remove={() =>
              current &&
              update(
                "/api/providers?id=" + encodeURIComponent(current.id),
                { method: "DELETE" },
                current.displayName + " 已移除",
              )
            }
          />
          {problem}
        </Sheet>
      )}
    </Shell>
  );
}
