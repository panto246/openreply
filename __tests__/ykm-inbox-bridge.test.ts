import { afterEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  instagramAccount: { findFirst: vi.fn() },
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
});
