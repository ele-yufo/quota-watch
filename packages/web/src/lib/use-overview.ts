import { useCallback, useEffect, useRef, useState } from "react";
import { query } from "./client";
import { present, type Channel } from "./quota";
import type { DaemonStatus, QuotaApiProvider, Trends } from "./types";

function claimPoll() {
  try {
    const key = "quota-watch.lastAutoPoll";
    if (Date.now() - Number(sessionStorage.getItem(key)) < 60_000) return false;
    sessionStorage.setItem(key, String(Date.now()));
  } catch {
    /* session storage may be unavailable */
  }
  return true;
}

/** The curves change slowly and are only an extra: without them the page stays as it is.
    Null until the first answer, empty if that was a failure. */
export function useTrends() {
  const [trends, setTrends] = useState<Trends | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    let at = 0;
    const load = () => {
      if (document.hidden || Date.now() - at < 60_000) return;
      at = Date.now();
      query<Trends>("/api/quota/trends", { signal: controller.signal }).then(
        setTrends,
        () => !controller.signal.aborted && setTrends((known) => known ?? {}),
      );
    };
    load();
    const timer = setInterval(load, 5 * 60_000);
    document.addEventListener("visibilitychange", load);
    return () => {
      controller.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", load);
    };
  }, []);
  return trends;
}

export function useOverview() {
  const [data, setData] = useState<{ channels: Channel[]; readAt: number } | null>(null);
  const [online, setOnline] = useState<boolean | null>(null);
  const [failed, setFailed] = useState(false);
  const [pollFailed, setPollFailed] = useState(false);
  const [polling, setPolling] = useState(false);
  const reading = useRef(false),
    queued = useRef(false),
    collecting = useRef(false);

  // Only read stored snapshots on the timer. Coalesce any read requested
  // during an in-flight request (especially a just-completed manual poll).
  const read = useCallback(async () => {
    if (reading.current) {
      queued.current = true;
      return;
    }
    reading.current = true;
    try {
      do {
        queued.current = false;
        const remote = query<DaemonStatus>("/api/daemon")
          .then((s) => setOnline(s.running))
          .catch(() => setOnline(false));
        try {
          const list = await query<QuotaApiProvider[]>("/api/quota");
          setData({ channels: list.filter((p) => p.enabled).map(present), readAt: Date.now() });
          setFailed(false);
        } catch {
          setFailed(true);
        }
        await remote;
      } while (queued.current);
    } finally {
      reading.current = false;
    }
  }, []);
  const poll = useCallback(async () => {
    if (collecting.current) return;
    collecting.current = true;
    setPolling(true);
    try {
      await query("/api/daemon/poll", { method: "POST" }, 35000);
      setPollFailed(false);
    } catch {
      setPollFailed(true);
    } finally {
      await read();
      collecting.current = false;
      setPolling(false);
    }
  }, [read]);

  useEffect(() => {
    function enter() {
      if (document.hidden) return;
      void read();
      if (claimPoll()) void poll();
    }
    enter();
    const timer = setInterval(() => {
      if (!document.hidden) void read();
    }, 10_000);
    document.addEventListener("visibilitychange", enter);
    window.addEventListener("pageshow", enter);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", enter);
      window.removeEventListener("pageshow", enter);
    };
  }, [read, poll]);
  return {
    data,
    poll,
    read,
    polling,
    failed,
    notice: failed
      ? "无法更新，显示上次读取的数据"
      : online === false
        ? "采集服务离线，显示上次记录"
        : pollFailed
          ? "本次刷新未完成，显示上次记录"
          : null,
  };
}
