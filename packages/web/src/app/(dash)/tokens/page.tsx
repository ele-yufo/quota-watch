"use client";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { ChevronDown, Folder, Laptop, Layers, X } from "lucide-react";
import { Arcs } from "@/components/Arcs";
import { Blank, Shell } from "@/components/Chrome";
import { Picker, Segmented } from "@/components/Controls";
import { Digits } from "@/components/Digits";
import { ServiceIcon } from "@/components/Identity";
import { Note, Say } from "@/components/Say";
import { Ribbons } from "@/components/Ribbons";
import { query } from "@/lib/client";
import { dates, stretch } from "@/lib/flow";
import { detailsTime, formatNumber, percent } from "@/lib/quota";
import { aboutUsage } from "@/lib/statement";
import { css, toneOf } from "@/lib/tone";
import type { TokenRange, TokenTotals, TokenUsageSummary as Summary } from "@/lib/types";
import { bandsOf, cached, metrics, printed, reading, type Metric } from "@/lib/usage";

const ranges = [
  ["today", "今天"],
  ["7d", "7 天"],
  ["30d", "30 天"],
  ["all", "全部"],
] as const;
const dimensions = [
  ["provider", "服务"],
  ["model", "模型"],
  ["project", "项目"],
  ["host", "设备"],
] as const;
type Dimension = (typeof dimensions)[number][0];

/** Currency and magnitude smaller than the digits they belong to. */
function Figure({ metric, value }: { metric: Metric; value: number }) {
  const [, before, digits, after] = printed(metric, value).match(/^([<$]*)([\d,.]+)(\w?)$/)!;
  return (
    <span className="number">
      {before && <small className="before">{before}</small>}
      <Digits text={digits} />
      {after && <small>{after}</small>}
    </span>
  );
}

const mixture = [
  ["cacheReadTokens", "缓存读取"],
  ["inputTokens", "新输入"],
  ["cacheWriteTokens", "缓存写入"],
  ["outputTokens", "输出"],
  ["reasoningTokens", "其中推理"],
] as const;
function Composition({ name, t, service }: { name: string; t: TokenTotals; service?: string }) {
  const hit = cached(t);
  return (
    <section className="composition panel rim" aria-label="Token 构成">
      <header>
        <h2>Token 构成</h2>
        <span title={name}>{name}</span>
      </header>
      <div className="gauge">
        <Arcs rings={[{ id: "hit", service: service || "cache", value: hit }]} pitch={0.15} plain />
        <div className="reading">
          <span className="number">
            {hit === undefined ? "—" : <Digits text={percent(hit * 100)} />}
            {hit !== undefined && <small>%</small>}
          </span>
          <span>缓存命中</span>
        </div>
      </div>
      <dl>
        {mixture.map(([key, title]) => (
          <div key={key}>
            <dt>{title}</dt>
            <dd title={formatNumber(t[key])}>
              <Figure metric="totalTokens" value={t[key]} />
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

type Row = { key: string; name: string; note: string; t: TokenTotals; service: string };
function rowsOf(data: Summary, by: Dimension): Row[] {
  const names = new Map(data.byProvider.map((p) => [p.provider, p.displayName]));
  switch (by) {
    case "provider":
      return data.byProvider.map((t) => ({
        key: t.provider,
        name: t.displayName,
        note: "",
        t,
        service: t.provider,
      }));
    case "model":
      return data.byModel.map((t) => ({
        key: t.provider + " " + t.model,
        name: t.model,
        note: names.get(t.provider) ?? t.provider,
        t,
        service: t.provider,
      }));
    case "project":
      return data.byProject.map((t) => ({
        key: t.project,
        name: t.project,
        note: t.providers.map((s) => names.get(s) ?? s).join(" · "),
        t,
        service: t.providers.length === 1 ? t.providers[0] : "",
      }));
    case "host":
      return data.byHost.map((t) => ({
        key: t.host,
        name: t.host,
        note: "最近记录 " + detailsTime(t.lastEventAt),
        t,
        service: "",
      }));
  }
}

/** Rows slide to their new places when the order changes. */
function useOrder(order: string) {
  const host = useRef<HTMLDivElement>(null);
  const tops = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const next = new Map<string, number>();
    for (const row of host.current!.querySelectorAll<HTMLElement>(":scope > [data-key]")) {
      const key = row.dataset.key!;
      const from = tops.current.get(key);
      next.set(key, row.offsetTop);
      if (from === undefined || from === row.offsetTop || calm) continue;
      row.animate([{ translate: `0 ${from - row.offsetTop}px` }, { translate: "0 0" }], {
        duration: 420,
        easing: "cubic-bezier(0.2, 0, 0, 1)",
      });
    }
    tops.current = next;
  }, [order]);
  return host;
}

const few = 8;
function Breakdown({
  data,
  metric,
  by,
  setBy,
  point,
  filter,
  missing,
  again,
}: {
  data: Summary;
  metric: Metric;
  by: Dimension;
  setBy: (by: Dimension) => void;
  /** The key of a row. */
  point: (row: string | null) => void;
  filter: (by: Dimension, value: string) => void;
  /** The rows of the chosen service: on their way, or not to be had. */
  missing?: "pending" | "failed";
  again: () => void;
}) {
  const [all, setAll] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  // Services and models of one service are part of the whole. Projects and
  // devices are not: until they are there, what is shown is still everything.
  const partial = by === "provider" || by === "model";
  const rows =
    missing === "failed" && !partial
      ? []
      : rowsOf(data, by).sort((a, b) => b.t[metric] - a.t[metric]);
  const shown = all ? rows : rows.slice(0, few);
  const most = Math.max(1e-9, rows[0]?.t[metric] ?? 0);
  const sum = Math.max(1e-9, data.totals[metric]);
  const list = useOrder(by + shown.map((r) => r.key).join("\n"));
  const others = metrics.filter(([key]) => key !== metric);
  return (
    <section className="breakdown panel rim" onPointerLeave={() => point(null)}>
      <header>
        <h2>用量明细</h2>
        <Segmented
          label="明细分类"
          options={dimensions}
          value={by}
          onChange={(next) => {
            setBy(next);
            setAll(false);
            setOpen(null);
            point(null);
          }}
        />
      </header>
      {missing === "failed" && by !== "provider" && (
        <p className="lack" role="alert">
          明细读取失败
          <button className="link" onClick={again}>
            重试
          </button>
        </p>
      )}
      <div
        ref={list}
        className="lines"
        data-stale={(missing === "pending" && !partial) || undefined}
        aria-busy={missing === "pending" || undefined}
      >
        {shown.map((row) => (
          <div
            key={row.key}
            className="line"
            data-key={row.key}
            data-open={open === row.key || undefined}
            style={
              {
                "--share": row.t[metric] / most,
                "--tone": row.service ? css(toneOf(row.service)) : undefined,
              } as CSSProperties
            }
            onPointerEnter={(e) => e.pointerType === "mouse" && point(row.key)}
          >
            <button
              aria-expanded={open === row.key}
              onClick={() => {
                setOpen(open === row.key ? null : row.key);
                point(open === row.key ? null : row.key);
              }}
            >
              <span className="cap">
                {row.service ? (
                  <ServiceIcon id={row.service} />
                ) : by === "host" ? (
                  <Laptop />
                ) : (
                  <Folder />
                )}
              </span>
              <span className="who">
                <span className="name">
                  <span title={row.name}>{row.name || "未命名"}</span>
                </span>
                {row.note && <small title={row.note}>{row.note}</small>}
              </span>
              <span className="bar" aria-hidden="true" />
              <span className="part">{percent((row.t[metric] / sum) * 100)}%</span>
              <Figure metric={metric} value={row.t[metric]} />
              <ChevronDown />
            </button>
            <div className="more" inert={open !== row.key}>
              <div>
                <dl>
                  {[...others, ...mixture].map(([key, title]) => (
                    <div key={key}>
                      <dt>{title}</dt>
                      <dd>
                        {key === "estimatedCostUsd"
                          ? usdExact(row.t[key])
                          : formatNumber(row.t[key])}
                      </dd>
                    </div>
                  ))}
                </dl>
                {(by === "provider" || by === "host") && (
                  <button className="btn" onClick={() => filter(by, row.key)}>
                    只看 {row.name}
                  </button>
                )}
              </div>
            </div>
          </div>
        ))}
      </div>
      {rows.length > few && (
        <button className="fold" aria-expanded={all} onClick={() => setAll(!all)}>
          {all
            ? "收起"
            : `显示${(by === "model" && rows.length >= 40) || (by === "project" && rows.length >= 25) ? "前" : "全部"} ${rows.length} 个${dimensions.find(([key]) => key === by)![1]}`}
          <ChevronDown />
        </button>
      )}
    </section>
  );
}
const usdExact = (n: number) => printed("estimatedCostUsd", n);

/** `provider` is null as long as nothing has to be asked for. */
function useSummary(range: TokenRange, host: string, provider: string | null) {
  const key = JSON.stringify([range, host, provider]);
  const kept = useRef(new Map<string, Summary>());
  const [latest, setLatest] = useState<{ key: string; host: string; summary: Summary }>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const before = kept.current.get(key);
    if (before) setLatest({ key, host, summary: before });
    setFailed(false);
    if (provider === null) return;
    async function load() {
      setBusy(true);
      const params = new URLSearchParams({ range, tz: String(-new Date().getTimezoneOffset()) });
      if (host) params.set("host", host);
      if (provider) params.set("provider", provider);
      try {
        const summary = await query<Summary>("/api/tokens?" + params, {
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        kept.current.set(key, summary);
        setLatest({ key, host, summary });
        setFailed(false);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      } finally {
        if (!controller.signal.aborted) setBusy(false);
      }
    }
    void load();
    const timer = setInterval(() => {
      if (!document.hidden) void load();
    }, 30_000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [key, range, host, provider, retry]);
  return {
    /** Until the new answer is there, the last one stays. */
    summary: latest?.summary,
    host: latest?.host,
    pending: latest?.key !== key,
    failed,
    busy,
    again: () => setRetry((n) => n + 1),
  };
}

export default function Usage() {
  const [range, setRange] = useState<TokenRange>("7d");
  const [host, setHost] = useState("");
  const [only, setOnly] = useState("");
  const [metric, setMetric] = useState<Metric>("totalTokens");
  const [by, setBy] = useState<Dimension>("provider");
  const [cursor, setCursor] = useState<number | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [pointed, setPointed] = useState<string | null>(null);
  // The picture always comes from the whole, so one service is there at once;
  // only its models, projects and devices have to be asked for.
  const whole = useSummary(range, host, "");
  const single = useSummary(range, host, only || null);
  const s = whole.summary;
  const service = only && s?.byProvider.some((p) => p.provider === only) ? only : "";
  const missing =
    service && (single.pending || !single.summary)
      ? single.failed
        ? "failed"
        : "pending"
      : undefined;
  const mixed = by === "project" || by === "host";
  const detail =
    s && missing
      ? {
          ...s,
          // Projects and devices are still those of everything.
          totals: mixed ? s.totals : s.byProvider.find((p) => p.provider === service)!,
          byProvider: s.byProvider.filter((p) => p.provider === service),
          byModel: s.byModel.filter((m) => m.provider === service),
        }
      : service
        ? single.summary
        : s;
  // By its key: the range may have changed since it was pointed at.
  const row =
    detail && !(missing && mixed) && pointed !== null
      ? rowsOf(detail, by).find((r) => r.key === pointed)
      : undefined;

  const slots = s?.slots;
  const full = useMemo(() => (slots ? bandsOf(slots.list, metric) : []), [slots, metric]);
  const bands = service ? full.filter((b) => b.id === service) : full;
  // The range may have changed under the pointer.
  const at = slots && cursor !== null ? Math.min(cursor, slots.list.length - 1) : null;
  const until = s ? Date.parse(s.until) : 0;
  const names = new Map(s?.byProvider.map((p) => [p.provider, p.displayName]));
  const name = (id: string) => names.get(id) ?? (id === "other" ? "其他" : id);
  const total = (key: Metric, id = service) =>
    at !== null
      ? reading(slots!.list[at], key, id || undefined)
      : ((id ? s!.byProvider.find((p) => p.provider === id) : s!.totals)?.[key] ?? 0);
  const amount = (id: string) => {
    if (id !== "other") return total(metric, id);
    const { values } = full.find((b) => b.id === id)!;
    return at !== null ? values[at] : values.reduce((a, b) => a + b, 0);
  };
  const shift = (next: TokenRange) => {
    setCursor(null);
    setRange(next);
  };
  const said = s && aboutUsage(s, metric, service);
  const t = (service && s?.byProvider.find((p) => p.provider === service)) || s?.totals;
  const none = s && !s.totals.calls && !s.totals.totalTokens;
  const every = { value: "", icon: (<Layers />) as ReactNode };
  return (
    <Shell
      page="tokens"
      wide
      refresh={() => {
        whole.again();
        single.again();
      }}
      busy={whole.busy}
      readAt={s ? until : undefined}
      tone={(over || service) && css(toneOf(over || service))}
    >
      <div className="frame">
        <div className="page-title">
          <h1 data-stale={whole.pending || undefined}>
            {said ? <Say said={said} /> : <span className="metal">用量分析</span>}
          </h1>
          <p data-stale={whole.pending || undefined}>
            {said?.notes[0] ? <Note text={said.notes[0]} plain /> : "\u00a0"}
          </p>
          <div className="filters">
            <Segmented label="时间范围" options={ranges} value={range} onChange={shift} />
            <Picker
              label="筛选服务"
              value={service}
              onChange={setOnly}
              options={[
                { ...every, title: "全部服务" },
                ...full
                  .filter((b) => b.id !== "other")
                  .map(({ id }) => ({ value: id, title: name(id), icon: <ServiceIcon id={id} /> })),
              ]}
            />
            <Picker
              label="筛选设备"
              value={host}
              onChange={setHost}
              options={[
                { ...every, title: "全部设备" },
                ...(s?.hosts ?? []).map((h) => ({ value: h, title: h, icon: <Laptop /> })),
              ]}
            />
          </div>
        </div>
        {whole.failed && (
          <div role="alert" className="warning">
            用量读取失败
            {!s
              ? ""
              : whole.pending
                ? `，仍显示之前选的 ${ranges.find(([key]) => key === s.range)![1]}，${whole.host || "全部设备"}`
                : "，显示上次记录"}
            <button onClick={whole.again}>重试</button>
          </div>
        )}
      </div>
      {!s || (none && whole.pending) ? (
        !whole.failed && (
          <div className="ribbons" role="status" aria-label="正在读取数据" data-void="" />
        )
      ) : none ? (
        <Blank title="这个范围内还没有用量记录">
          <button
            className="btn"
            onClick={() => {
              setHost("");
              setOnly("");
              shift("30d");
            }}
          >
            查看全部服务近 30 天
          </button>
        </Blank>
      ) : (
        <>
          <section
            className="flow"
            aria-label="用量走势"
            data-scrub={at !== null || undefined}
            data-stale={whole.pending || undefined}
            aria-busy={whole.pending || undefined}
          >
            <div className="frame tally" role="group" aria-label="指标">
              {metrics.map(([key, title]) => (
                <button key={key} aria-pressed={metric === key} onClick={() => setMetric(key)}>
                  <span>{title}</span>
                  <Figure metric={key} value={total(key)} />
                </button>
              ))}
            </div>
            <Ribbons
              bands={bands}
              count={slots!.list.length}
              cursor={at}
              onCursor={setCursor}
              active={over}
              onActive={setOver}
              pick={(id) => id !== "other" && setOnly(service ? "" : id)}
              title={(i) => stretch(slots!, i, until, s.tzOffsetMin)}
              aloud={(i) =>
                `${stretch(slots!, i, until, s.tzOffsetMin)}，${printed(metric, reading(slots!.list[i], metric, service || undefined))}`
              }
              tick={(n) => printed(metric, n).replace(/(\.\d*[1-9])0+|\.0+(?=\D|$)/, "$1")}
              whole={metric !== "estimatedCostUsd"}
            />
            <div className="dates" aria-hidden="true">
              {dates(slots!, s.tzOffsetMin).map(({ x, text }) => (
                <span
                  key={text + x}
                  style={{ left: `clamp(38px, ${(x * 100).toFixed(2)}%, 100% - 38px)` }}
                >
                  {text}
                </span>
              ))}
            </div>
            <div className="frame">
              <div className="key" role="group" aria-label="服务">
                {full.map(({ id }) => (
                  <button
                    key={id}
                    aria-pressed={service === id}
                    disabled={id === "other"}
                    data-off={(over ? over !== id : service && service !== id) || undefined}
                    style={{ "--tone": css(toneOf(id)) } as CSSProperties}
                    onClick={() => setOnly(service === id ? "" : id)}
                    onPointerEnter={(e) => e.pointerType === "mouse" && setOver(id)}
                    onPointerLeave={() => setOver(null)}
                  >
                    <span className="cap">
                      <ServiceIcon id={id} />
                    </span>
                    <span>{name(id)}</span>
                    <Figure metric={metric} value={amount(id)} />
                    {service === id && <X aria-hidden="true" />}
                  </button>
                ))}
              </div>
            </div>
          </section>
          <div className="frame accounts" data-stale={whole.pending || undefined}>
            <Composition
              name={row?.name ?? (service ? name(service) : "全部服务")}
              t={row?.t ?? t!}
              service={row ? row.service : service}
            />
            <Breakdown
              data={detail!}
              metric={metric}
              by={by}
              setBy={setBy}
              point={setPointed}
              missing={missing}
              again={single.again}
              filter={(kind, value) => {
                setPointed(null);
                if (kind === "host") setHost(value);
                else setOnly(value);
                window.scrollTo({ top: 0, behavior: "smooth" });
              }}
            />
          </div>
          <p className="frame hint">
            按公开 API 价格估算，不是实际账单。每 1 美元折合 100 万等效 Token。
          </p>
        </>
      )}
    </Shell>
  );
}
