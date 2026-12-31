import { QuotaDB, type TokenRange } from '@quota-watch/core';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { requireSession } from '@/lib/session';

const DB_PATH = join(homedir(), '.quota-watch', 'data.db');

function parseRange(raw: string | null): TokenRange {
  if (raw === 'today' || raw === '7d' || raw === '30d' || raw === 'all') return raw;
  return '7d';
}

/**
 * GET /api/tokens?range=today|7d|30d|all&provider=...&host=...&tz=...
 * Reads aggregated multi-host LLM token usage directly from SQLite.
 */
export async function GET(req: Request) {
  const denied = requireSession(req);
  if (denied) return denied;

  const url = new URL(req.url);
  const range = parseRange(url.searchParams.get('range'));
  const provider = url.searchParams.get('provider')?.trim() || undefined;
  const host = url.searchParams.get('host')?.trim() || undefined;
  const rawTz = url.searchParams.get('tz')?.trim() ?? '';
  const tzOffsetMin =
    rawTz !== '' && Number.isFinite(Number(rawTz))
      ? Number(rawTz)
      : undefined;

  let db: QuotaDB;
  try {
    db = new QuotaDB(DB_PATH);
  } catch (err) {
    return Response.json(
      { error: `database unavailable: ${err instanceof Error ? err.message : String(err)}` },
      { status: 500 },
    );
  }
  try {
    const summary = db.queryTokenSummary({ range, provider, host, tzOffsetMin, slots: true });
    return Response.json(summary, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    return Response.json(
      { error: `token query failed: ${err instanceof Error ? err.message : String(err)}` },
      { status: 500 },
    );
  } finally {
    db.close();
  }
}
