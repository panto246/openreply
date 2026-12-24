// YKM fork addition: groundwork for the panel assistant ("Rüstem") on Instagram.
//
//   1. inboxStats / logInboxStats — counts only (no names, no message text), so
//      we can see whether real DMs and comments reach this app.
//   2. forwardToPanel — copies DM and comment webhooks to the YKM panel.
//      OFF until YKM_BRIDGE_URL is set.
//   3. app/api/ykm/reply — lets the panel answer through this app's connection.
//      OFF until YKM_BRIDGE_SEND is set (team = people only, 1 = the bot too).
//   4. app/api/ykm/lookup — read-only questions from the panel: a person's
//      profile, "did a campaign answer this comment?", and recent events (so a
//      missed copy can be caught up).
// Both sides sign with YKM_BRIDGE_SECRET, or with the already shared
// YKM_KPI_SECRET when that is not set.
//
// Several companies share this install; everything here is locked to one account.
import { createHmac, timingSafeEqual } from "node:crypto";
import { prisma } from "@/lib/db/client";
import { createInstagramContext, getConversations } from "@/lib/instagram/provider";

export const YKM_ACCOUNT = "yasinkurt.matematik";
const STATS_EVERY_MS = 6 * 60 * 60 * 1000;
const STATS_DAYS = 7;
const PAGE = 500;
const MAX_EVENTS = 20_000;

type Messaging = {
  sender?: { id?: string };
  message?: { text?: string; is_echo?: boolean; is_deleted?: boolean };
  postback?: unknown;
  read?: unknown;
};
type Change = {
  field?: string;
  value?: { id?: string; comment_id?: string; text?: string; from?: { id?: string }; media?: { ad_id?: string } };
};
export type BridgePayload = {
  object?: string;
  entry?: Array<{ id?: string; time?: number; messaging?: Messaging[]; changes?: Change[] }>;
};

export interface EventCounts {
  dmText: number;
  dmOther: number;
  dmPeople: number;
  echoes: number;
  taps: number;
  comments: number;
  adComments: number;
  commentIds: string[];
}

export function countEvents(payloads: BridgePayload[], igId: string): EventCounts {
  const people = new Set<string>();
  const comments = new Map<string, boolean>();
  const c = { dmText: 0, dmOther: 0, echoes: 0, taps: 0 };
  for (const p of payloads) {
    for (const e of p.entry ?? []) {
      if (e.id !== igId) continue;
      for (const m of e.messaging ?? []) {
        if (m.postback) c.taps++;
        if (!m.message || m.message.is_deleted) continue;
        if (m.message.is_echo || m.sender?.id === igId) { c.echoes++; continue; }
        if (m.message.text?.trim()) c.dmText++;
        else c.dmOther++;
        if (m.sender?.id) people.add(m.sender.id);
      }
      for (const ch of e.changes ?? []) {
        const id = ch.value?.id ?? ch.value?.comment_id;
        if (ch.field !== "comments" || !id || ch.value?.from?.id === igId) continue;
        comments.set(id, Boolean(ch.value?.media?.ad_id));
      }
    }
  }
  return {
    ...c,
    dmPeople: people.size,
    comments: comments.size,
    adComments: [...comments.values()].filter(Boolean).length,
    commentIds: [...comments.keys()],
  };
}

export async function inboxStats(days = STATS_DAYS) {
  const account = await prisma.instagramAccount.findFirst({
    where: { username: { equals: YKM_ACCOUNT, mode: "insensitive" } },
  });
  if (!account) return { account: YKM_ACCOUNT, connected: false as const };

  const since = new Date(Date.now() - days * 86_400_000);
  const payloads: BridgePayload[] = [];
  let cursor: string | undefined;
  while (payloads.length < MAX_EVENTS) {
    const rows = await prisma.webhookEvent.findMany({
      where: { createdAt: { gte: since } },
      select: { id: true, payload: true },
      orderBy: { id: "asc" },
      take: PAGE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    payloads.push(...rows.map((r) => r.payload as BridgePayload));
    if (rows.length < PAGE) break;
    cursor = rows[rows.length - 1].id;
  }
  const { commentIds, ...counts } = countEvents(payloads, account.instagramId);
  const logs = await prisma.dmLog.findMany({
    where: { instagramAccountId: account.id, commentId: { in: commentIds } },
    select: { commentId: true, status: true },
  });

  // Read-only proof that this connection may open the inbox.
  let inbox: { readable: boolean; threads?: number; last24h?: number; waiting?: number; error?: string };
  try {
    const context = await createInstagramContext(account);
    const threads = await getConversations({ context, igUserId: account.instagramId });
    const dayAgo = Date.now() - 86_400_000;
    inbox = {
      readable: true,
      threads: threads.length,
      last24h: threads.filter((t) => t.updated_time && new Date(t.updated_time).getTime() >= dayAgo).length,
      waiting: threads.filter((t) => {
        const from = t.messages?.data?.[0]?.from?.id;
        return Boolean(from) && from !== account.instagramId;
      }).length,
    };
  } catch (error) {
    inbox = { readable: false, error: error instanceof Error ? error.name : "Error" };
  }

  return {
    account: YKM_ACCOUNT,
    connected: true as const,
    provider: account.provider,
    subscribed: account.webhookSubscribed,
    days,
    truncated: payloads.length >= MAX_EVENTS,
    webhooks: payloads.length,
    ...counts,
    commentsMatchedByCampaign: new Set(logs.map((l) => l.commentId)).size,
    commentsDmSent: new Set(logs.filter((l) => l.status === "SENT").map((l) => l.commentId)).size,
    inbox,
  };
}

let lastStatsAt = 0;
/** At most once every six hours per instance; never throws. */
export async function logInboxStats(now = Date.now()) {
  if (now - lastStatsAt < STATS_EVERY_MS) return;
  lastStatsAt = now;
  try {
    console.info(`[ykm-inbox] ${JSON.stringify(await inboxStats())}`);
  } catch (error) {
    console.error("[ykm-inbox] stats failed", error instanceof Error ? error.name : "Error");
  }
}

/** Keeps only the YKM account's entries that carry a DM or a comment. */
export function bridgePayload(payload: BridgePayload, igId: string): BridgePayload | null {
  if (payload.object !== "instagram") return null;
  const entry = (payload.entry ?? []).filter(
    (e) => e.id === igId && (e.messaging?.some((m) => m.message || m.postback) || e.changes?.some((c) => c.field === "comments"))
  );
  return entry.length ? { object: "instagram", entry } : null;
}

export const bridgeSecret = () => process.env.YKM_BRIDGE_SECRET || process.env.YKM_KPI_SECRET;

export function bridgeSignature(body: string, secret: string) {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

export function validBridgeSignature(body: string, given: string | null, secret: string | undefined) {
  if (!secret || secret.length < 24 || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(bridgeSignature(body, secret));
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Never throws: a panel outage must not stop the existing campaigns. */
export async function forwardToPanel(payload: BridgePayload) {
  const url = process.env.YKM_BRIDGE_URL;
  const secret = bridgeSecret();
  if (!url || !secret || secret.length < 24) return;
  try {
    const account = await prisma.instagramAccount.findFirst({
      where: { username: { equals: YKM_ACCOUNT, mode: "insensitive" } },
      select: { instagramId: true },
    });
    const filtered = account && bridgePayload(payload, account.instagramId);
    if (!filtered) return;
    const body = JSON.stringify(filtered);
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-ykm-signature": bridgeSignature(body, secret) },
          body,
          signal: AbortSignal.timeout(8_000),
        });
        if (res.ok) return;
        if (res.status < 500) throw new Error(`HTTP ${res.status}`);
      } catch (error) {
        if (attempt === 3 || (error instanceof Error && error.message.startsWith("HTTP 4"))) throw error;
      }
      await new Promise((r) => setTimeout(r, attempt * 1_000));
    }
    throw new Error("HTTP 5xx");
  } catch (error) {
    await prisma.operationalEvent
      .create({
        data: {
          source: "SYSTEM",
          level: "ERROR",
          message: "YKM panel bridge failed",
          payload: { reason: error instanceof Error ? error.message : "unknown" },
        },
      })
      .catch(() => {});
  }
}

/** A campaign already sent (or may have sent) its DM for this comment. */
export async function commentAnswered(commentId: string) {
  const log = await prisma.dmLog.findFirst({
    where: {
      commentId,
      OR: [{ status: "SENT" }, { dmDeliveryUnconfirmed: true }, { publicReplySentAt: { not: null } }],
    },
    select: { id: true },
  });
  return Boolean(log);
}

/** Stored DM and comment webhooks of the YKM account, oldest first. */
export async function recentEvents(sinceMs: number, afterId?: string) {
  const account = await prisma.instagramAccount.findFirst({
    where: { username: { equals: YKM_ACCOUNT, mode: "insensitive" } },
    select: { instagramId: true },
  });
  if (!account) return { events: [], next: null };
  const rows = await prisma.webhookEvent.findMany({
    where: { createdAt: { gte: new Date(sinceMs) } },
    select: { id: true, payload: true },
    orderBy: { id: "asc" },
    take: 200,
    ...(afterId ? { cursor: { id: afterId }, skip: 1 } : {}),
  });
  return {
    events: rows
      .map((r) => bridgePayload(r.payload as BridgePayload, account.instagramId))
      .filter((p): p is BridgePayload => p !== null),
    next: rows.length === 200 ? rows[rows.length - 1].id : null,
  };
}
