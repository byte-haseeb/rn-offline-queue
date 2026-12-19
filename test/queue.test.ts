import { describe, expect, it } from "vitest";
import {
  MemoryStorage,
  OfflineQueue,
  QueueFullError,
  fetchSender,
  type QueuedRequest,
  type SendResult,
  type Sender,
} from "../src/queue";

function fakeSender(script: SendResult[] = []) {
  const calls: QueuedRequest[] = [];
  const send: Sender = async (req) => {
    calls.push(req);
    return script.shift() ?? { ok: true };
  };
  return { calls, send };
}

const retry = (error = "HTTP 503"): SendResult => ({ ok: false, retryable: true, error });
const reject = (error = "HTTP 422"): SendResult => ({ ok: false, retryable: false, error });

describe("OfflineQueue", () => {
  it("saves requests while offline and sends nothing", async () => {
    const storage = new MemoryStorage();
    const { calls, send } = fakeSender();
    const q = new OfflineQueue({ storage, send, online: false });

    await q.enqueue({ url: "/notes", method: "POST", body: { text: "a" } });

    expect(calls).toHaveLength(0);
    expect(q.snapshot().pending).toHaveLength(1);
    expect(JSON.parse(storage.getItem("offline-queue") ?? "{}").pending).toHaveLength(1);
  });

  it("sends everything in order when the network comes back", async () => {
    const storage = new MemoryStorage();
    const { calls, send } = fakeSender();
    const q = new OfflineQueue({ storage, send, online: false });
    await q.enqueue({ url: "/a", method: "POST" });
    await q.enqueue({ url: "/b", method: "PUT" });

    await q.setOnline(true);

    expect(calls.map((c) => c.url)).toEqual(["/a", "/b"]);
    expect(q.snapshot().pending).toHaveLength(0);
    expect(JSON.parse(storage.getItem("offline-queue") ?? "{}").pending).toEqual([]);
  });

  it("keeps order and the same idempotency key when a request has to be retried", async () => {
    let t = 0;
    const { calls, send } = fakeSender([retry()]);
    const q = new OfflineQueue({ storage: new MemoryStorage(), send, now: () => t, backoff: () => 1000 });

    await q.enqueue({ url: "/a", method: "POST" }); // fails, will retry at t=1000
    await q.enqueue({ url: "/b", method: "POST" }); // must wait behind /a
    expect(calls.map((c) => c.url)).toEqual(["/a"]);
    expect(q.snapshot().pending[0]).toMatchObject({ attempts: 1, nextAttemptAt: 1000, lastError: "HTTP 503" });

    t = 1000;
    await q.flush();

    expect(calls.map((c) => c.url)).toEqual(["/a", "/a", "/b"]);
    expect(calls[0].idempotencyKey).toBe(calls[1].idempotencyKey);
    expect(q.snapshot().pending).toHaveLength(0);
  });

  it("moves requests the server rejects to the failed list and carries on", async () => {
    const { calls, send } = fakeSender([reject()]);
    const q = new OfflineQueue({ storage: new MemoryStorage(), send, online: false });
    await q.enqueue({ url: "/bad", method: "POST" });
    await q.enqueue({ url: "/good", method: "POST" });

    await q.setOnline(true);

    expect(calls.map((c) => c.url)).toEqual(["/bad", "/good"]);
    expect(q.snapshot().failed).toHaveLength(1);
    expect(q.snapshot().failed[0]).toMatchObject({ url: "/bad", attempts: 1, lastError: "HTTP 422" });
  });

  it("gives up after maxAttempts", async () => {
    const { send } = fakeSender([retry(), retry()]);
    const q = new OfflineQueue({ storage: new MemoryStorage(), send, maxAttempts: 2, backoff: () => 0 });

    await q.enqueue({ url: "/flaky", method: "POST" });
    expect(q.snapshot().pending[0].attempts).toBe(1);
    await q.flush();

    expect(q.snapshot().pending).toHaveLength(0);
    expect(q.snapshot().failed[0].attempts).toBe(2);
  });

  it("treats a thrown error as retryable", async () => {
    const send: Sender = async () => {
      throw new Error("Network request failed");
    };
    const q = new OfflineQueue({ storage: new MemoryStorage(), send, backoff: () => 5000, now: () => 0 });
    await q.enqueue({ url: "/a", method: "POST" });
    expect(q.snapshot().pending[0]).toMatchObject({ attempts: 1, lastError: "Network request failed" });
  });

  it("restores saved requests after an app restart", async () => {
    const storage = new MemoryStorage();
    const first = new OfflineQueue({ storage, send: fakeSender().send, online: false });
    const a = await first.enqueue({ url: "/a", method: "POST" });
    await first.enqueue({ url: "/b", method: "DELETE" });

    const second = new OfflineQueue({ storage, send: fakeSender().send, online: false });
    await second.load();

    expect(second.snapshot().pending.map((r) => r.url)).toEqual(["/a", "/b"]);
    expect(second.snapshot().pending[0].idempotencyKey).toBe(a.idempotencyKey);
  });

  it("never sends the same request twice when flush is called concurrently", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let count = 0;
    const send: Sender = async () => {
      count += 1;
      await gate;
      return { ok: true };
    };
    const q = new OfflineQueue({ storage: new MemoryStorage(), send, online: false });
    await q.enqueue({ url: "/a", method: "POST" });

    const p1 = q.setOnline(true);
    const p2 = q.flush();
    release();
    await Promise.all([p1, p2]);

    expect(count).toBe(1);
  });

  it("lets a failed request be retried by hand", async () => {
    const { calls, send } = fakeSender([reject()]);
    const q = new OfflineQueue({ storage: new MemoryStorage(), send });
    await q.enqueue({ url: "/a", method: "POST" });
    const id = q.snapshot().failed[0].id;

    await q.retryFailed(id);

    expect(calls).toHaveLength(2);
    expect(q.snapshot().failed).toHaveLength(0);
  });

  it("keeps the same snapshot object until something changes", async () => {
    const q = new OfflineQueue({ storage: new MemoryStorage(), send: fakeSender().send, online: false });
    const before = q.snapshot();
    expect(q.snapshot()).toBe(before);
    await q.enqueue({ url: "/a", method: "POST" });
    expect(q.snapshot()).not.toBe(before);
  });
});

describe("maxPending", () => {
  it("refuses a request past the limit and saves nothing for it", async () => {
    const storage = new MemoryStorage();
    const q = new OfflineQueue({ storage, send: fakeSender().send, online: false, maxPending: 2 });
    await q.enqueue({ url: "/a", method: "POST" });
    await q.enqueue({ url: "/b", method: "POST" });
    const before = q.snapshot();
    let notified = 0;
    q.subscribe(() => (notified += 1));

    const err = await q.enqueue({ url: "/c", method: "POST" }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(QueueFullError);
    expect(err).toMatchObject({ limit: 2, message: "offline queue is full (2 pending requests)" });
    expect(q.snapshot()).toBe(before);
    expect(notified).toBe(0);
    expect(JSON.parse(storage.getItem("offline-queue") ?? "{}").pending.map((r: QueuedRequest) => r.url)).toEqual([
      "/a",
      "/b",
    ]);
  });

  it("makes room again once pending requests are sent", async () => {
    const { calls, send } = fakeSender();
    const q = new OfflineQueue({ storage: new MemoryStorage(), send, online: false, maxPending: 1 });
    await q.enqueue({ url: "/a", method: "POST" });
    await expect(q.enqueue({ url: "/b", method: "POST" })).rejects.toBeInstanceOf(QueueFullError);

    await q.setOnline(true);
    await q.enqueue({ url: "/b", method: "POST" });

    expect(calls.map((c) => c.url)).toEqual(["/a", "/b"]);
  });

  it("doesn't count failed requests, but retryFailed respects the limit", async () => {
    const { send } = fakeSender([reject()]);
    const q = new OfflineQueue({ storage: new MemoryStorage(), send, maxPending: 1 });
    await q.enqueue({ url: "/bad", method: "POST" }); // rejected, moves to failed
    await q.setOnline(false);
    await q.enqueue({ url: "/next", method: "POST" }); // allowed: failed doesn't count
    const id = q.snapshot().failed[0].id;

    await expect(q.retryFailed(id)).rejects.toBeInstanceOf(QueueFullError);

    expect(q.snapshot().failed.map((r) => r.url)).toEqual(["/bad"]);
    expect(q.snapshot().pending.map((r) => r.url)).toEqual(["/next"]);
  });

  it("rejects a limit below 1", () => {
    const opts = { storage: new MemoryStorage(), send: fakeSender().send };
    expect(() => new OfflineQueue({ ...opts, maxPending: 0 })).toThrow(RangeError);
    expect(() => new OfflineQueue({ ...opts, maxPending: Number.NaN })).toThrow(RangeError);
  });
});

describe("fetchSender", () => {
  const req: QueuedRequest = {
    id: "1",
    idempotencyKey: "key-123",
    url: "https://api.example.com/notes",
    method: "POST",
    body: { text: "hi" },
    attempts: 0,
    createdAt: 0,
    nextAttemptAt: 0,
  };

  function fakeFetch(status: number) {
    const seen: Array<{ url: string; init: { method: string; headers: Record<string, string>; body?: string } }> = [];
    const impl = async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
      seen.push({ url, init });
      return { ok: status >= 200 && status < 300, status };
    };
    return { seen, impl };
  }

  it("sends the idempotency key and JSON body", async () => {
    const { seen, impl } = fakeFetch(201);
    expect(await fetchSender(impl)(req)).toEqual({ ok: true });
    expect(seen[0].init.headers["Idempotency-Key"]).toBe("key-123");
    expect(seen[0].init.body).toBe('{"text":"hi"}');
  });

  it("decides what is worth retrying", async () => {
    expect(await fetchSender(fakeFetch(422).impl)(req)).toEqual({ ok: false, retryable: false, error: "HTTP 422" });
    expect(await fetchSender(fakeFetch(503).impl)(req)).toEqual({ ok: false, retryable: true, error: "HTTP 503" });
    expect(await fetchSender(fakeFetch(429).impl)(req)).toEqual({ ok: false, retryable: true, error: "HTTP 429" });
    const offline = async () => {
      throw new Error("Network request failed");
    };
    expect(await fetchSender(offline)(req)).toEqual({ ok: false, retryable: true, error: "Network request failed" });
  });
});
