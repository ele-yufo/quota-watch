import { NextResponse } from "next/server";
import { SESSION_COOKIE } from "@/lib/session";

/** POST /api/auth/logout — drop the session cookie. */
export async function POST(req: Request) {
  const res = NextResponse.json({ ok: true });
  res.cookies.set(SESSION_COOKIE, "", {
    httpOnly: true,
    sameSite: "lax",
    secure:
      (req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() ??
        new URL(req.url).protocol.replace(":", "")) === "https",
    path: "/",
    maxAge: 0,
  });
  return res;
}
