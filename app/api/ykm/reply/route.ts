// YKM fork addition: the panel sends one answer through this app's connection.
// OFF unless YKM_BRIDGE_SEND is set. Body is signed like the bridge (x-ykm-signature).
//   YKM_BRIDGE_SEND=team   only DMs a team member wrote in the panel (by: "team")
//   YKM_BRIDGE_SEND=1      everything, the assistant bot included
//   { kind: "dm", userId, text, sentAt }                 answer in the DM thread
//   { kind: "comment", commentId, text, sentAt }         public reply under the comment
//   { kind: "comment_dm", commentId, text, sentAt }      private message to the commenter
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import {
  createInstagramContext,
  sendCommentReply,
  sendDirectMessage,
  sendPrivateReply,
} from "@/lib/instagram/provider";
import { bridgeSecret, commentAnswered, validBridgeSignature, YKM_ACCOUNT } from "@/lib/ykm/inbox-bridge";

const MAX_AGE_MS = 5 * 60 * 1000;
const text = z.string().trim().min(1).max(1000);
const id = z.string().regex(/^\d+$/);
const bodySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("dm"), userId: id, text, by: z.literal("team").optional(), sentAt: z.number() }),
  z.object({ kind: z.literal("comment"), commentId: id, text, sentAt: z.number() }),
  z.object({ kind: z.literal("comment_dm"), commentId: id, text, sentAt: z.number() }),
]);

export async function POST(request: NextRequest) {
  const mode = process.env.YKM_BRIDGE_SEND;
  if (mode !== "1" && mode !== "team") {
    return NextResponse.json({ success: false, error: "Disabled" }, { status: 404 });
  }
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
  if (mode === "team" && !(parsed.data.kind === "dm" && parsed.data.by === "team")) {
    return NextResponse.json({ success: false, error: "Disabled" }, { status: 404 });
  }
  const account = await prisma.instagramAccount.findFirst({
    where: { username: { equals: YKM_ACCOUNT, mode: "insensitive" } },
  });
  if (!account) return NextResponse.json({ success: false, error: "Account not connected" }, { status: 409 });

  const b = parsed.data;
  // A campaign and the assistant must not both message the same commenter.
  if (b.kind === "comment_dm" && (await commentAnswered(b.commentId))) {
    return NextResponse.json({ success: false, error: "Already answered by a campaign" }, { status: 409 });
  }
  try {
    const context = await createInstagramContext(account);
    const instagramAccountId = account.instagramId;
    if (b.kind === "dm") {
      const r = await sendDirectMessage({ context, instagramAccountId, userId: b.userId, message: b.text });
      return NextResponse.json({ success: true, id: r.message_id });
    }
    if (b.kind === "comment") {
      const r = await sendCommentReply({ context, commentId: b.commentId, message: b.text });
      return NextResponse.json({ success: true, id: r.id });
    }
    const r = await sendPrivateReply({ context, instagramAccountId, commentId: b.commentId, message: b.text });
    return NextResponse.json({ success: true, id: r.message_id });
  } catch (error) {
    return NextResponse.json(
      { success: false, error: error instanceof Error ? error.message : "Send failed" },
      { status: 502 }
    );
  }
}
