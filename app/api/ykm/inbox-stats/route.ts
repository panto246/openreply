// YKM fork addition: counts of DMs and comments reaching this app (no content).
//   GET /api/ykm/inbox-stats?days=7   Authorization: Bearer <YKM_KPI_SECRET>
import { timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { inboxStats } from "@/lib/ykm/inbox-bridge";

export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const expected = Buffer.from(process.env.YKM_KPI_SECRET ?? "");
  const given = Buffer.from((request.headers.get("authorization") ?? "").replace(/^Bearer /, ""));
  if (expected.length < 24 || expected.length !== given.length || !timingSafeEqual(expected, given)) {
    return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
  }
  const days = Math.min(Math.max(Number(request.nextUrl.searchParams.get("days")) || 7, 1), 30);
  return NextResponse.json({ success: true, ...(await inboxStats(days)) });
}
