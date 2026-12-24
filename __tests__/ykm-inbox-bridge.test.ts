import { afterEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  instagramAccount: { findFirst: vi.fn() },
  dmLog: { findFirst: vi.fn().mockResolvedValue(null) },
  webhookEvent: { findMany: vi.fn() },
  operationalEvent: { create: vi.fn().mockResolvedValue({}) },
}));
const send = vi.hoisted(() => ({
  createInstagramContext: vi.fn().mockResolvedValue({ provider: "META", accessToken: "t" }),
  sendCommentReply: vi.fn().mockResolvedValue({ id: "c1" }),
  sendDirectMessage: vi.fn().mockResolvedValue({ message_id: "m1" }),
  sendPrivateReply: vi.fn().mockResolvedValue({ message_id: "p1" }),
  getConversations: vi.fn(),
}));
vi.mock("@/lib/db/client", () => ({ prisma: db }));
vi.mock("@/lib/instagram/provider", () => send);

import { POST as LOOKUP } from "../app/api/ykm/lookup/route";
import { POST } from "../app/api/ykm/reply/route";
import { bridgePayload, bridgeSignature, countEvents, forwardToPanel } from "../lib/ykm/inbox-bridge";

const IG = "100";
const SECRET = "s".repeat(32);
const dm = (from: string, message: object, account = IG) => ({
  object: "instagram",
  entry: [{ id: account, messaging: [{ sender: { id: from }, message }] }],
});
const comment = (id: string, from = "7", media = {}) => ({
  object: "instagram",
  entry: [{ id: IG, changes: [{ field: "comments", value: { id, text: "bilgi", from: { id: from }, media } }] }],
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("ykm inbox bridge", () => {
  it("counts DMs and comments of the YKM account only, without echoes", () => {
    const c = countEvents(
      [
        dm("1", { text: "merhaba" }), dm("1", { attachments: [] }), dm(IG, { text: "biz", is_echo: true }),
        dm("2", { text: "başka şirket" }, "999"), comment("c1"), comment("c1"), comment("c2", "8", { ad_id: "a" }), comment("c3", IG),
      ],
      IG
    );
    expect(c).toMatchObject({ dmText: 1, dmOther: 1, dmPeople: 1, echoes: 1, comments: 2, adComments: 1 });
  });

  it("drops other companies and read receipts from the copy", () => {
    expect(bridgePayload(dm("2", { text: "x" }, "999"), IG)).toBeNull();
    expect(bridgePayload({ object: "instagram", entry: [{ id: IG, messaging: [{ read: {} }] }] }, IG)).toBeNull();
    expect(bridgePayload(comment("c1"), IG)?.entry).toHaveLength(1);
  });

  it("forwards nothing until it is switched on", async () => {
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    await forwardToPanel(dm("1", { text: "x" }));
    expect(f).not.toHaveBeenCalled();
    expect(db.instagramAccount.findFirst).not.toHaveBeenCalled();
  });

  it("signs the copy when switched on", async () => {
    vi.stubEnv("YKM_BRIDGE_URL", "https://panel.test/x");
    vi.stubEnv("YKM_BRIDGE_SECRET", SECRET);
    db.instagramAccount.findFirst.mockResolvedValue({ instagramId: IG });
    const f = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", f);
    await forwardToPanel(dm("1", { text: "x" }));
    const init = f.mock.calls[0][1];
    expect(init.headers["x-ykm-signature"]).toBe(bridgeSignature(init.body, SECRET));
  });

  const call = (body: object, sign = true) => {
    const raw = JSON.stringify(body);
    return POST(new Request("https://x.test", {
      method: "POST", body: raw, headers: sign ? { "x-ykm-signature": bridgeSignature(raw, SECRET) } : {},
    }) as never);
  };

  it("never sends while off, unsigned or stale", async () => {
    vi.stubEnv("YKM_BRIDGE_SECRET", SECRET);
    const ok = { kind: "dm", userId: "1", text: "a", sentAt: Date.now() };
    expect((await call(ok)).status).toBe(404);
    vi.stubEnv("YKM_BRIDGE_SEND", "1");
    expect((await call(ok, false)).status).toBe(401);
    expect((await call({ ...ok, sentAt: Date.now() - 600_000 })).status).toBe(400);
    expect(send.sendDirectMessage).not.toHaveBeenCalled();
  });

  it("answers a DM and a comment when on", async () => {
    vi.stubEnv("YKM_BRIDGE_SECRET", SECRET);
    vi.stubEnv("YKM_BRIDGE_SEND", "1");
    db.instagramAccount.findFirst.mockResolvedValue({ instagramId: IG });
    expect((await call({ kind: "dm", userId: "1", text: "a", sentAt: Date.now() })).status).toBe(200);
    expect((await call({ kind: "comment", commentId: "5", text: "a", sentAt: Date.now() })).status).toBe(200);
    expect(send.sendDirectMessage).toHaveBeenCalledOnce();
    expect(send.sendCommentReply).toHaveBeenCalledOnce();
  });

  it("reads the thread with one person and says who wrote what", async () => {
    vi.stubEnv("YKM_BRIDGE_SECRET", SECRET);
    db.instagramAccount.findFirst.mockResolvedValue({ instagramId: IG });
    const f = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 400, url: "", json: async () => ({ error: { message: "x", code: 100 } }) })
      .mockResolvedValue({ ok: true, json: async () => ({ data: [{ messages: { data: [
        { id: "m2", created_time: "2026-12-01T10:00:00+0000", from: { id: IG }, message: "buyurun" },
        { id: "m1", created_time: "2026-12-01T09:00:00+0000", from: { id: "1" }, message: "" },
      ] } }] }) });
    vi.stubGlobal("fetch", f);
    const raw = JSON.stringify({ kind: "history", userId: "1", sentAt: Date.now() });
    const r = await LOOKUP(new Request("https://x.test", { method: "POST", body: raw, headers: { "x-ykm-signature": bridgeSignature(raw, SECRET) } }) as never);
    expect((await r.json()).messages).toEqual([
      { mid: "m2", at: "2026-12-01T10:00:00+0000", mine: true, text: "buyurun", media: [] },
      { mid: "m1", at: "2026-12-01T09:00:00+0000", mine: false, text: null, media: [] },
    ]);
    expect(f.mock.calls[1][0]).toContain("user_id=1");
  });

  it("team mode sends only what a person wrote in the panel", async () => {
    vi.stubEnv("YKM_BRIDGE_SECRET", SECRET);
    vi.stubEnv("YKM_BRIDGE_SEND", "team");
    db.instagramAccount.findFirst.mockResolvedValue({ instagramId: IG });
    expect((await call({ kind: "dm", userId: "1", text: "bot", sentAt: Date.now() })).status).toBe(404);
    expect((await call({ kind: "comment", commentId: "5", text: "bot", sentAt: Date.now() })).status).toBe(404);
    expect((await call({ kind: "comment_dm", commentId: "5", text: "bot", sentAt: Date.now() })).status).toBe(404);
    expect(send.sendDirectMessage).not.toHaveBeenCalled();
    expect((await call({ kind: "dm", userId: "1", text: "ekip", by: "team", sentAt: Date.now() })).status).toBe(200);
    expect(send.sendDirectMessage).toHaveBeenCalledOnce();
  });

  it("does not message a commenter a campaign already answered", async () => {
    vi.stubEnv("YKM_BRIDGE_SECRET", SECRET);
    vi.stubEnv("YKM_BRIDGE_SEND", "1");
    db.instagramAccount.findFirst.mockResolvedValue({ instagramId: IG });
    db.dmLog.findFirst.mockResolvedValueOnce({ id: "x" });
    expect((await call({ kind: "comment_dm", commentId: "5", text: "a", sentAt: Date.now() })).status).toBe(409);
    expect(send.sendPrivateReply).not.toHaveBeenCalled();
  });

  it("lookup is signed, works with the shared KPI secret and sends nothing", async () => {
    vi.stubEnv("YKM_KPI_SECRET", SECRET);
    db.instagramAccount.findFirst.mockResolvedValue({ instagramId: IG });
    db.webhookEvent.findMany.mockResolvedValue([
      { id: "1", payload: dm("1", { text: "x" }) },
      { id: "2", payload: dm("2", { text: "başka şirket" }, "999") },
    ]);
    const ask = (body: object, secret = SECRET) => {
      const raw = JSON.stringify(body);
      return LOOKUP(new Request("https://x.test", {
        method: "POST", body: raw, headers: { "x-ykm-signature": bridgeSignature(raw, secret) },
      }) as never);
    };
    const q = { kind: "events", sinceMs: Date.now() - 1000, sentAt: Date.now() };
    expect((await ask(q, "y".repeat(32))).status).toBe(401);
    expect((await (await ask(q)).json()).events).toHaveLength(1);
    expect(await (await ask({ kind: "comment", commentId: "5", sentAt: Date.now() })).json()).toMatchObject({ answered: false });
    db.dmLog.findFirst.mockResolvedValueOnce({ id: "x" });
    expect(await (await ask({ kind: "message", mid: "m1", sentAt: Date.now() })).json()).toMatchObject({ answered: true });
    expect(db.dmLog.findFirst.mock.lastCall?.[0].where.commentId).toBe("dm:m1");
    expect(send.sendDirectMessage).not.toHaveBeenCalled();
  });
});
