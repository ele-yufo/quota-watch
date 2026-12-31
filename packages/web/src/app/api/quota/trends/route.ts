import { QuotaDB, buildQuotaResponse, loadAppConfig } from "@quota-watch/core";
import { present } from "@/lib/quota";
import { requireSession } from "@/lib/session";
import { paceOf, valueOf, type Point } from "@/lib/trend";
import type { LatestSnapshot, QuotaApiProvider, Trends } from "@/lib/types";

/** One account that cannot be read costs only its own curve. */
function history(db: QuotaDB, p: QuotaApiProvider, main: LatestSnapshot, days?: number) {
  try {
    return db
      .readWindowHistory(p.providerId, [main], p.poll?.lastOkAt ?? null, days)
      .windows[0].points.map((w): Point => [Date.parse(w.timestamp), valueOf(w, main.windowKind)]);
  } catch {
    return [];
  }
}

/** Seven days of the main limit or balance of every account that is shown. */
export function GET(request: Request) {
  const denied = requireSession(request);
  if (denied) return denied;
  let db: QuotaDB | undefined;
  try {
    db = new QuotaDB();
    const { hiddenWindows } = loadAppConfig();
    const trends: Trends = {};
    for (const p of buildQuotaResponse(db, hiddenWindows) as QuotaApiProvider[]) {
      const main = p.enabled && present(p).primary;
      if (!main) continue;
      const points = history(db, p, main);
      if (!points.length) continue;
      trends[p.providerId] = {
        name: main.windowName,
        points,
        month: /^(balance|month)$/.test(main.windowKind)
          ? paceOf(
              history(db, p, main, 30),
              Date.parse(p.poll?.lastOkAt ?? "") || Date.now(),
              main.windowKind === "balance",
            )
          : undefined,
      };
    }
    return Response.json(trends, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ error: "quota trends unavailable" }, { status: 500 });
  } finally {
    db?.close();
  }
}
