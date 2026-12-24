// YKM fork addition: read-only questions from the YKM panel. Sends nothing.
// Body is signed like the bridge (x-ykm-signature).
//   { kind: "profile", userId, sentAt }            name and username
//   { kind: "history", userId, sentAt }            latest messages with this person
//   { kind: "comment", commentId, sentAt }         did a campaign answer it?
//   { kind: "message", mid, sentAt }               did a campaign answer this DM?
//   { kind: "events", sinceMs, afterId?, sentAt }  stored DM and comment events (last 7 days at most)
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { createInstagramContext } from "@/lib/instagram/provider";
import { getMessagingProfile, getThreadWith } from "@/lib/meta/client";
import { bridgeSecret, commentAnswered, recentEvents, validBridgeSignature, YKM_ACCOUNT } from "@/lib/ykm/inbox-bridge";

const MAX_AGE_MS = 5 * 60 * 1000;
const WEEK_MS = 7 * 86_400_000;
const id = z.string().regex(/^\d+$/);
const bodySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("profile"), userId: id, sentAt: z.number() }),
  z.object({ kind: z.literal("history"), userId: id, sentAt: z.number() }),
  z.object({ kind: z.literal("comment"), commentId: id, sentAt: z.number() }),
  z.object({ kind: z.literal("message"), mid: z.string().min(1).max(500), sentAt: z.number() }),
  z.object({ kind: z.literal("events"), sinceMs: z.number(), afterId: z.string().max(64).optional(), sentAt: z.number() }),
]);

export async function POST(request: NextRequest) {
  const raw = await request.text();
  if (!validBridgeSignature(raw, request.headers.get("x-ykm-signature"), bridgeSecret())) {
    return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
  }
  let json: unknown;
  try { json = JSON.parse(raw); } catch { json = null; }
  const parsed = bodySchema.safeParse(json);
  if (!parsed.success || Math.abs(Date.now() - parsed.data.sentAt) > MAX_AGE_MS) {
    return NextResponse.json({ success: false, error: "Invalid request" }, { status: 400 });
  }
  const b = parsed.data;
  if (b.kind === "comment") {
    return NextResponse.json({ success: true, answered: await commentAnswered(b.commentId) });
  }
  if (b.kind === "message") {
    // The DM keyword trigger logs under "dm:<mid>" (lib/queue/dm-worker.ts).
    return NextResponse.json({ success: true, answered: await commentAnswered(`dm:${b.mid}`) });
  }
  if (b.kind === "events") {
    const since = Math.max(b.sinceMs, Date.now() - WEEK_MS);
    return NextResponse.json({ success: true, ...(await recentEvents(since, b.afterId)) });
  }
  const account = await prisma.instagramAccount.findFirst({
    where: { username: { equals: YKM_ACCOUNT, mode: "insensitive" } },
  });
  if (!account) return NextResponse.json({ success: false, error: "Account not connected" }, { status: 409 });
  const context = await createInstagramContext(account);
  if (b.kind === "history") {
    if (context.provider !== "META") return NextResponse.json({ success: true, messages: [] });
    try {
      const thread = await getThreadWith(context.accessToken, account.instagramId, b.userId);
      return NextResponse.json({
        success: true,
        messages: thread.map((m) => ({
          mid: m.id,
          at: m.created_time ?? null,
          // Only the two people in the thread write in it.
          mine: m.from ? m.from.id !== b.userId : null,
          text: m.message || m.attachments?.data?.find((a) => a.generic_template?.title)?.generic_template?.title || null,
          media: (m.attachments?.data ?? []).flatMap((a) =>
            a.image_data?.url ? [{ type: "image", url: a.image_data.url }]
            : a.video_data?.url ? [{ type: "video", url: a.video_data.url }]
            : a.file_url ? [{ type: "file", url: a.file_url }] : []),
        })),
      });
    } catch (error) {
      return NextResponse.json({ success: false, error: error instanceof Error ? error.message : "Read failed" }, { status: 502 });
    }
  }
  const profile = context.provider === "META" ? await getMessagingProfile(context.accessToken, b.userId) : null;
  return NextResponse.json({ success: true, profile });
}
