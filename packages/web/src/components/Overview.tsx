"use client";
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { AlertCircle, RefreshCw, Timer } from "lucide-react";
import { Arcs } from "@/components/Arcs";
import { Blank, Shell } from "@/components/Chrome";
import { Detail } from "@/components/Detail";
import { isLow, Models, pointing, type ItemProps } from "@/components/Models";
import { Statement } from "@/components/Statement";
import { Supply } from "@/components/Supply";
import { type Channel } from "@/lib/quota";
import { runway } from "@/lib/runway";
import { share, tables } from "@/lib/shape";
import { aboutAll, aboutOne, aloud } from "@/lib/statement";
import { css, toneOf } from "@/lib/tone";
import { foretell, outlookOf, recent } from "@/lib/trend";
import type { Pace } from "@/lib/types";
import { useOverview, useTrends } from "@/lib/use-overview";
import { useNarrow } from "@/lib/use-narrow";
import { stopped } from "@/lib/windows";
import { beside } from "@/lib/words";

function Entry({
  p,
  now,
  select,
  relative,
  points,
  month,
  hover,
  waiting,
}: ItemProps & { month?: Pace; waiting: boolean }) {
  const run = runway(p, points, now, relative, month);
  if (!run.text && !waiting) run.text = "暂时估不出";
  return (
    <button
      className="supply"
      data-provider={p.providerType}
      onClick={select}
      onPointerLeave={(e) => e.pointerType === "mouse" && hover(null)}
      {...pointing(p.providerId, hover)}
      aria-haspopup="dialog"
    >
      <Supply p={p} run={run} />
    </button>
  );
}

const ledgers = [
  ["media", "媒体积分"],
  ["gpu", "GPU 余额"],
  ["accounts", "模型余额"],
] as const;
/** How many models there are, and how many accounts in each ledger. */
const usual = [7, 5, 2, 0];

export function Overview({ section }: { section?: string }) {
  const { data, failed, notice, read, poll, polling } = useOverview();
  const history = useTrends();
  const trends = history ?? {};
  const [selected, setSelected] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const phone = useNarrow();
  // A tap anywhere else gives the sentence back; scrolling does not.
  useEffect(() => {
    if (!over) return;
    const elsewhere = (e: globalThis.PointerEvent) => e.pointerType === "touch" && setOver(null);
    document.addEventListener("pointerup", elsewhere);
    return () => document.removeEventListener("pointerup", elsewhere);
  }, [over]);
  const [relative, setRelative] = useState(false);
  // As many empty grooves as there were services last time.
  const [before, setBefore] = useState(usual);
  useLayoutEffect(() => {
    try {
      const counts = localStorage.getItem("qw.counts")?.split(",").map(Number) ?? [];
      if (counts.length === usual.length && counts.every((n) => n >= 0 && n <= 30))
        setBefore(counts);
    } catch {}
  }, []);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(timer);
  }, []);
  const active = data?.channels.find((p) => p.providerId === selected);
  const ready = !!data;
  useEffect(() => {
    if (!active) setSelected(null);
  }, [active]);
  const missing = !!over && !!data && !data.channels.some((p) => p.providerId === over);
  useEffect(() => {
    if (missing) setOver(null);
  }, [missing]);
  useEffect(() => {
    if (!ready) return;
    const target = section === "diffusion" ? "media" : section;
    if (target === "media" || target === "gpu")
      document.getElementById(target)?.scrollIntoView({ block: "nearest" });
    try {
      setRelative(localStorage.getItem("qw.relative") === "true");
    } catch {}
  }, [ready, section]);
  // An arc needs a share of something. Prepaid model accounts have no upper
  // limit, so they are listed with the other balances.
  const prepaid = (p: Channel) => p.category === "llm" && p.primary?.windowKind === "balance";
  const models = data?.channels.filter((p) => p.category === "llm" && !prepaid(p)) ?? [];
  const media = data?.channels.filter((p) => p.category === "media") ?? [];
  const gpu = data?.channels.filter((p) => p.category === "gpu") ?? [];
  const accounts = data?.channels.filter(prepaid) ?? [];
  const loading = !data && !failed;
  const lists = [media, gpu, accounts];
  const [total, ...counts] = loading ? before : [models.length, ...lists.map((l) => l.length)];
  const columns = tables(counts);
  const lines = Math.max(...counts.map((n, i) => (n ? Math.ceil(n / columns[i]) : 0)));
  const seen = loading || !data ? "" : [total, ...counts].join();
  useEffect(() => {
    try {
      if (seen) localStorage.setItem("qw.counts", seen);
    } catch {}
  }, [seen]);
  const props = (p: Channel) => ({
    p,
    points: recent(trends[p.providerId], p),
    hover: setOver,
    now: Math.max(now, data!.readAt),
    relative,
    select: () => setSelected(p.providerId),
  });
  // Closing the detail returns to what had the focus: from an arc, its row.
  const rows = useRef<HTMLDivElement>(null);
  const pick = (id: string) => {
    const i = models.findIndex((p) => p.providerId === id);
    rows.current?.querySelectorAll("button")[i]?.focus({ preventScroll: true });
    setSelected(id);
  };
  const at = Math.max(now, data?.readAt ?? 0);
  const all = aboutAll(models, at, relative);
  const pointed = models.find((p) => p.providerId === over);
  const about = (p: Channel) => {
    const { month } = trends[p.providerId] ?? {};
    const ahead = outlookOf(p, recent(trends[p.providerId], p), at, month);
    const told = p.primary ? foretell(ahead, p.primary, at, relative) : null;
    // That it runs out too early its row says already, but on a phone that is further down.
    const first = phone && !!ahead?.short;
    return aboutOne(p, at, relative, told, first ? "" : beside(p, stopped(p)));
  };
  const said = pointed ? about(pointed) : all;
  const lit = data?.channels.find((p) => p.providerId === over);
  const rings = loading
    ? Array.from({ length: total }, (_, i) => ({ id: String(i), service: "" }))
    : models.map((p) => ({
        id: p.providerId,
        service: p.providerType,
        value: p.primary && share(p.primary.remainingPct),
        low: isLow(p),
        left: p.primary?.remainingPct,
      }));
  const clock = !!data?.channels.length && (
    <button
      type="button"
      className="icon-btn"
      aria-label="倒计时"
      aria-pressed={relative}
      title={relative ? "改为显示重置时间" : "改为显示倒计时"}
      onClick={() => {
        setRelative(!relative);
        try {
          localStorage.setItem("qw.relative", String(!relative));
        } catch {}
      }}
    >
      <Timer />
    </button>
  );
  return (
    <Shell
      page="overview"
      refresh={poll}
      busy={polling}
      readAt={data?.readAt}
      offline={notice !== null}
      tools={clock}
      tone={lit && css(toneOf(lit.providerType, isLow(lit) && lit === pointed))}
    >
      <h1 className="sr-only">{data && total ? aloud(all) : "剩余额度"}</h1>
      {loading && (
        <span className="sr-only" role="status">
          正在读取数据
        </span>
      )}
      {!data && failed && (
        <Blank title="暂时无法读取配额">
          <button className="btn" onClick={read}>
            <RefreshCw />
            重试
          </button>
        </Blank>
      )}
      {data && !data.channels.length && (
        <Blank title="还没有启用的服务">
          <a className="btn primary" href="/setup">
            连接或启用服务
          </a>
        </Blank>
      )}
      {data && notice && (
        <div className="warning" role="status">
          <AlertCircle />
          {notice}
          <button onClick={poll} disabled={polling}>
            重试
          </button>
        </div>
      )}
      {total > 0 && (
        <section
          className="models"
          id="llm"
          aria-label="模型余量"
          style={{ "--n": total, "--lines": lines } as CSSProperties}
        >
          <div className="stage">
            <Arcs
              rings={rings}
              plain={loading}
              active={pointed?.providerId}
              hover={setOver}
              pick={pick}
              phone={phone}
            />
            {/* Keeps the arcs where they are while another sentence stands there. */}
            {phone && pointed && <Statement said={all} hold />}
            {data && (
              <Statement said={said} arcs={phone ? undefined : rings.length} key={aloud(said)} />
            )}
          </div>
          {loading ? (
            <div className="roster">
              {rings.map((r) => (
                <span key={r.id} className="model" data-void="" />
              ))}
            </div>
          ) : (
            <Models box={rows} list={models.map(props)} pointed={pointed} hover={setOver} />
          )}
        </section>
      )}
      {counts.some(Boolean) && (
        <div
          className="ledger"
          style={{ "--n": columns.reduce((a, b) => a + b, 0) } as CSSProperties}
        >
          {ledgers.map(
            ([id, title], i) =>
              counts[i] > 0 && (
                <section
                  key={id}
                  id={id}
                  className="rim"
                  style={{ "--span": columns[i] } as CSSProperties}
                >
                  <header>
                    <h2>{title}</h2>
                    <span>整条 4 周，一格一周</span>
                  </header>
                  <div className="supplies">
                    {loading
                      ? Array.from({ length: counts[i] }, (_, k) => (
                          <span key={k} className="supply" data-void="">
                            <span className="supply-top" />
                            <span className="run" />
                          </span>
                        ))
                      : lists[i].map((p) => (
                          <Entry
                            key={p.providerId}
                            month={trends[p.providerId]?.month}
                            waiting={!history}
                            {...props(p)}
                          />
                        ))}
                  </div>
                </section>
              ),
          )}
        </div>
      )}
      {active && data && (
        <Detail
          key={active.providerId}
          channel={active}
          now={Math.max(now, data.readAt)}
          month={trends[active.providerId]?.month}
          notice={notice}
          close={() => setSelected(null)}
        />
      )}
    </Shell>
  );
}
