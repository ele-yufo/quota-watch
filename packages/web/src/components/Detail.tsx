import { useEffect, useState, type CSSProperties } from "react";
import { ArrowUpRight, TriangleAlert } from "lucide-react";
import type { QuotaHistory } from "@quota-watch/core";
import type { LatestSnapshot, Pace } from "@/lib/types";
import {
  amount,
  type Channel,
  detailsTime,
  health,
  moment,
  percent,
  planText,
  remaining,
  returns,
  unit,
} from "@/lib/quota";
import { query } from "@/lib/client";
import { isSpent, refill } from "@/lib/runway";
import { share as part } from "@/lib/shape";
import { windowTitle } from "@/lib/statement";
import { css, levelOf, toneOf } from "@/lib/tone";
import { Arcs } from "./Arcs";
import { Balance } from "./Balance";
import { ServiceIcon } from "./Identity";
import { Sheet } from "./Chrome";
import { Digits } from "./Digits";
import { History, type Past } from "./History";
import { Left } from "./Say";

export function Detail({
  channel: p,
  now,
  month,
  notice,
  close,
}: {
  channel: Channel;
  now: number;
  /** What the main balance was used for in thirty days. */
  month?: Pace;
  notice: string | null;
  close: () => void;
}) {
  const [name, setName] = useState(p.primary?.windowName);
  const [history, setHistory] = useState<QuotaHistory>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [past, setPast] = useState<Past>(null);
  const selected = p.windows.find((w) => w.windowName === name) ?? p.primary;
  const share = selected && selected.windowKind !== "balance" ? selected.remainingPct : undefined;
  const level = share === undefined ? 0 : (past?.value ?? share);
  const spent = (w: LatestSnapshot, value = remaining(w)) =>
    w === p.primary && w.windowKind === "balance" && isSpent(p, value, month);
  const about = past?.time ?? (selected && returns(selected.resetAt, now));
  const reset = Date.parse(selected?.resetAt ?? "");
  // One percentage or balance is all there above the curve already.
  const single =
    p.windows.length === 1 && (selected?.windowKind === "balance" || selected?.unit === "percent");
  const state = notice ?? health(p, now);
  // Changing the selected limit needs no request. Only refetch on actual
  // quota changes, not on every successful daemon heartbeat.
  const revision = p.windows.map((w) => w.windowName + w.timestamp).join("|");
  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    if (revision) {
      void query<QuotaHistory>(
        "/api/quota/history?providerId=" + encodeURIComponent(p.providerId),
        { signal: controller.signal },
      )
        .then((data) => {
          if (!controller.signal.aborted) setHistory(data);
        })
        .catch(() => {
          if (!controller.signal.aborted) setFailed(true);
        });
    }
    return () => controller.abort();
  }, [p.providerId, revision, retry]);

  return (
    <Sheet
      title="额度详情"
      close={close}
      channel={p.providerType}
      tone={css(toneOf(p.providerType))}
    >
      <div className="detail-head">
        <span className="cap">
          <ServiceIcon id={p.providerType} />
        </span>
        <h3>{p.displayName}</h3>
        {planText(p) && <span>{planText(p)}</span>}
      </div>
      {share !== undefined ? (
        <div className="gauge" data-scrub={past ? "" : undefined}>
          <Arcs
            rings={[
              {
                id: "one",
                service: p.providerType,
                value: part(level),
                low: levelOf(level) === "low",
              },
            ]}
            pitch={0.15}
            plain
          />
          <div className="reading">
            <span className="figure number" data-level={levelOf(level)}>
              <Digits text={percent(level)} />
              <small>%</small>
            </span>
            <span>
              {windowTitle(p, selected!)}
              {about && "，" + about}
            </span>
            {single && !past && reset > now && (
              <span className="when">{moment(new Date(reset), now)}</span>
            )}
          </div>
        </div>
      ) : (
        selected && (
          <div className="total" data-scrub={past ? "" : undefined}>
            <Balance
              window={selected}
              value={past?.value}
              spent={spent(selected, past?.value) || undefined}
            />
            <p>
              {windowTitle(p, selected)}
              {about && "，" + about}
              {!past && reset > now && `（${moment(new Date(reset), now)}）`}
            </p>
          </div>
        )
      )}
      {!single && (
        <>
          <div className="window-title">
            <span>额度项目</span>
            <span>剩余</span>
          </div>
          <div className="window-list">
            {p.windows.map((w) => {
              const time = returns(w.resetAt, now, "重置", true);
              const ratio = w.windowKind !== "balance";
              return (
                <button
                  className="window"
                  key={w.windowName}
                  aria-pressed={selected === w}
                  data-low={(ratio && levelOf(w.remainingPct) === "low") || undefined}
                  onClick={() => {
                    setName(w.windowName);
                    setPast(null);
                  }}
                >
                  <span>
                    <b>{windowTitle(p, w)}</b>
                    {ratio && w.unit !== "percent" && w.total > 0 && (
                      <small>
                        上限 {amount(w, w.total)} {unit(w)}
                      </small>
                    )}
                    {time ? (
                      <small>{time}</small>
                    ) : (
                      ratio && <small>未提供重置时间</small>
                    )}
                  </span>
                  <span data-level={ratio ? levelOf(w.remainingPct) : undefined}>
                    <Balance window={w} spent={spent(w) || undefined} />
                    {ratio && w.unit !== "percent" && (
                      <small>
                        剩余 <Left value={w.remainingPct} />
                      </small>
                    )}
                  </span>
                  {ratio && (
                    <span
                      className="bar"
                      data-none={w.remainingPct <= 0 || undefined}
                      aria-hidden="true"
                      style={{ "--share": part(w.remainingPct) } as CSSProperties}
                    />
                  )}
                </button>
              );
            })}
          </div>
        </>
      )}
      {selected && (
        <section className="history">
          <h3>
            {selected.windowKind === "session" ? "近一天余量" : "近七天余量"}{" "}
            <span>{windowTitle(p, selected)}</span>
          </h3>
          {failed ? (
            <p role="alert">
              历史记录读取失败。
              <button className="link" onClick={() => setRetry((x) => x + 1)}>
                重试
              </button>
            </p>
          ) : history ? (
            <History
              key={selected.windowName}
              data={history}
              w={selected}
              now={now}
              month={selected === p.primary ? month : undefined}
              refill={selected === p.primary ? refill(p, now).at : undefined}
              spent={spent(selected)}
              stale={health(p, now) !== null}
              recall={setPast}
            />
          ) : (
            <div className="skeleton" role="status" aria-label="正在读取历史">
              <div />
            </div>
          )}
        </section>
      )}
      <div className="poll-info">
        <h3>
          {state ? (
            <>
              <TriangleAlert className="bad" />
              {state}
            </>
          ) : (
            "采集正常"
          )}
        </h3>
        <span>
          上次成功采集 <b>{detailsTime(p.poll?.lastOkAt)}</b>
        </span>
        {p.poll?.lastStatus === "auth_expired" && <p>请重新登录服务，或在渠道设置里更新凭据。</p>}
        {p.poll?.network && <p>无法连接到服务，检查网络或代理后重试。</p>}
        {p.poll?.lastStatus === "rate_limited" && <p>服务暂时限制查询频率，稍后会自动重试。</p>}
      </div>
      <a className="link" href={`/setup?id=${encodeURIComponent(p.providerId)}`}>
        管理渠道
        <ArrowUpRight />
      </a>
    </Sheet>
  );
}
