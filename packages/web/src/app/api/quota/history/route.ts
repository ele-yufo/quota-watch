import { QuotaDB, loadAppConfig } from "@quota-watch/core";
import { requireSession } from "@/lib/session";

export function GET(request: Request) {
  const denied = requireSession(request);
  if (denied) return denied;
  const id = new URL(request.url).searchParams.get("providerId");
  if (!id?.trim()) return Response.json({ error: "providerId required" }, { status: 400 });
  let db: QuotaDB | undefined;
  try {
    db = new QuotaDB();
    const result = db.getQuotaHistory(id, loadAppConfig().hiddenWindows);
    if (!result) return Response.json({ error: "provider not found" }, { status: 404 });
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ error: "quota history unavailable" }, { status: 500 });
  } finally {
    db?.close();
  }
}
