/**
 * An offline-first request queue for React Native apps.
 *
 * Writes (POST/PUT/PATCH/DELETE) are saved to storage first, then sent when
 * the device is online. Each request keeps one idempotency key for its whole
 * life, so a retry after a timeout can't create a duplicate on the server.
 * Requests go out in order: if one fails and will be retried, the ones
 * behind it wait.
 */

export interface StorageLike {
  getItem(key: string): string | null | Promise<string | null>;
  setItem(key: string, value: string): void | Promise<void>;
}

/** In-memory storage for tests and examples. In an app, pass MMKV or AsyncStorage. */
export class MemoryStorage implements StorageLike {
  private readonly data = new Map<string, string>();

  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
}

export type HttpMethod = "POST" | "PUT" | "PATCH" | "DELETE";

export interface QueuedRequest {
  id: string;
  idempotencyKey: string;
  url: string;
  method: HttpMethod;
  body?: unknown;
  attempts: number;
  createdAt: number;
  nextAttemptAt: number;
  lastError?: string;
}

export type SendResult = { ok: true } | { ok: false; retryable: boolean; error: string };
export type Sender = (req: QueuedRequest) => Promise<SendResult>;

export interface QueueSnapshot {
  online: boolean;
  pending: readonly QueuedRequest[];
  failed: readonly QueuedRequest[];
}

export interface QueueOptions {
  storage: StorageLike;
  send: Sender;
  /** Storage key. Default "offline-queue". */
  storageKey?: string;
  /** Attempts before a request moves to the failed list. Default 5. */
  maxAttempts?: number;
  /** Milliseconds to wait before attempt n (n starts at 1). Default: 1s, 2s, 4s ... capped at 60s. */
  backoff?: (attempt: number) => number;
  /**
   * Most requests allowed to wait in the pending list. Past this, enqueue()
   * throws QueueFullError and saves nothing, so the app can tell the user.
   * Failed requests don't count. Default: no limit.
   */
  maxPending?: number;
  /** Starting network state. Default true. Wire it to NetInfo in an app. */
  online?: boolean;
  now?: () => number;
  newId?: () => string;
}

export function exponentialBackoff(baseMs = 1000, maxMs = 60_000): (attempt: number) => number {
  return (attempt) => Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
}

/** Thrown by enqueue() and retryFailed() when the pending list is at maxPending. */
export class QueueFullError extends Error {
  readonly limit: number;

  constructor(limit: number) {
    super(`offline queue is full (${limit} pending requests)`);
    this.name = "QueueFullError";
    this.limit = limit;
  }
}

let counter = 0;
function defaultId(): string {
  counter += 1;
  return `${Date.now().toString(36)}-${counter.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export class OfflineQueue {
  private pending: QueuedRequest[] = [];
  private failed: QueuedRequest[] = [];
  private online: boolean;
  private flushing: Promise<void> | null = null;
  private readonly listeners = new Set<() => void>();
  private snap: QueueSnapshot;

  private readonly storage: StorageLike;
  private readonly send: Sender;
  private readonly key: string;
  private readonly maxAttempts: number;
  private readonly maxPending: number;
  private readonly backoff: (attempt: number) => number;
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(opts: QueueOptions) {
    this.storage = opts.storage;
    this.send = opts.send;
    this.key = opts.storageKey ?? "offline-queue";
    this.maxAttempts = opts.maxAttempts ?? 5;
    this.maxPending = opts.maxPending ?? Infinity;
    if (!(this.maxPending >= 1)) throw new RangeError("maxPending must be at least 1");
    this.backoff = opts.backoff ?? exponentialBackoff();
    this.now = opts.now ?? Date.now;
    this.newId = opts.newId ?? defaultId;
    this.online = opts.online ?? true;
    this.snap = this.makeSnapshot();
  }

  /** Restores requests saved before the app was closed. Call once on start-up. */
  async load(): Promise<void> {
    const raw = await this.storage.getItem(this.key);
    if (!raw) return;
    const data = JSON.parse(raw) as { pending?: QueuedRequest[]; failed?: QueuedRequest[] };
    this.pending = data.pending ?? [];
    this.failed = data.failed ?? [];
    this.changed();
  }

  /**
   * Saves a request, then sends it straight away if the device is online.
   * Throws QueueFullError, without saving anything, when maxPending is reached.
   */
  async enqueue(input: { url: string; method: HttpMethod; body?: unknown; idempotencyKey?: string }): Promise<QueuedRequest> {
    if (this.pending.length >= this.maxPending) throw new QueueFullError(this.maxPending);
    const t = this.now();
    const req: QueuedRequest = {
      id: this.newId(),
      idempotencyKey: input.idempotencyKey ?? this.newId(),
      url: input.url,
      method: input.method,
      body: input.body,
      attempts: 0,
      createdAt: t,
      nextAttemptAt: t,
    };
    this.pending.push(req);
    await this.persist();
    this.changed();
    if (this.online) await this.flush();
    return { ...req };
  }

  /** Tell the queue about network changes (for example from NetInfo). */
  async setOnline(online: boolean): Promise<void> {
    if (this.online === online) return;
    this.online = online;
    this.changed();
    if (online) await this.flush();
  }

  /** Sends whatever is due. Concurrent calls share one run, so nothing is sent twice. */
  flush(): Promise<void> {
    if (!this.flushing) {
      this.flushing = this.drain().finally(() => {
        this.flushing = null;
      });
    }
    return this.flushing;
  }

  /**
   * Moves a failed request back to the end of the queue with its attempts reset.
   * Throws QueueFullError when maxPending is reached; the request stays in the failed list.
   */
  async retryFailed(id: string): Promise<void> {
    const i = this.failed.findIndex((r) => r.id === id);
    if (i < 0) return;
    if (this.pending.length >= this.maxPending) throw new QueueFullError(this.maxPending);
    const [req] = this.failed.splice(i, 1);
    req.attempts = 0;
    req.nextAttemptAt = this.now();
    delete req.lastError;
    this.pending.push(req);
    await this.persist();
    this.changed();
    if (this.online) await this.flush();
  }

  async discardFailed(id: string): Promise<void> {
    this.failed = this.failed.filter((r) => r.id !== id);
    await this.persist();
    this.changed();
  }

  /** Same object until something changes, as useSyncExternalStore expects. */
  snapshot(): QueueSnapshot {
    return this.snap;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private async drain(): Promise<void> {
    while (this.online && this.pending.length > 0) {
      const req = this.pending[0];
      if (req.nextAttemptAt > this.now()) return; // still backing off; keep order

      const result = await this.safeSend(req);
      if (result.ok) {
        this.pending.shift();
      } else {
        req.attempts += 1;
        req.lastError = result.error;
        if (!result.retryable || req.attempts >= this.maxAttempts) {
          this.pending.shift();
          this.failed.push(req);
        } else {
          req.nextAttemptAt = this.now() + this.backoff(req.attempts);
          await this.persist();
          this.changed();
          return; // later requests wait behind this one
        }
      }
      await this.persist();
      this.changed();
    }
  }

  private async safeSend(req: QueuedRequest): Promise<SendResult> {
    try {
      return await this.send({ ...req });
    } catch (e) {
      return { ok: false, retryable: true, error: e instanceof Error ? e.message : String(e) };
    }
  }

  private async persist(): Promise<void> {
    await this.storage.setItem(this.key, JSON.stringify({ pending: this.pending, failed: this.failed }));
  }

  private makeSnapshot(): QueueSnapshot {
    return {
      online: this.online,
      pending: this.pending.map((r) => ({ ...r })),
      failed: this.failed.map((r) => ({ ...r })),
    };
  }

  private changed(): void {
    this.snap = this.makeSnapshot();
    for (const listener of this.listeners) listener();
  }
}

type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; status: number }>;

/**
 * A Sender built on fetch. Sends the idempotency key as a header and decides
 * what is worth retrying: network errors, timeouts, 429 and 5xx are; other 4xx
 * responses (bad input, not allowed) are not.
 */
export function fetchSender(fetchImpl?: FetchLike, headers: Record<string, string> = {}): Sender {
  const doFetch = fetchImpl ?? (globalThis as unknown as { fetch: FetchLike }).fetch;
  return async (req) => {
    try {
      const res = await doFetch(req.url, {
        method: req.method,
        headers: { "Content-Type": "application/json", "Idempotency-Key": req.idempotencyKey, ...headers },
        body: req.body === undefined ? undefined : JSON.stringify(req.body),
      });
      if (res.ok) return { ok: true };
      const retryable = res.status >= 500 || res.status === 408 || res.status === 429;
      return { ok: false, retryable, error: `HTTP ${res.status}` };
    } catch (e) {
      return { ok: false, retryable: true, error: e instanceof Error ? e.message : String(e) };
    }
  };
}
