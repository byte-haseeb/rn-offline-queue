# rn-offline-queue

[![ci](https://github.com/byte-haseeb/rn-offline-queue/actions/workflows/ci.yml/badge.svg)](https://github.com/byte-haseeb/rn-offline-queue/actions/workflows/ci.yml)

An offline-first request queue for React Native apps, plus a few helpers for Arabic and other right-to-left layouts.

The React Native apps I work on at EPAM use this pattern (an MMKV cache plus an offline retry queue): a write made with no signal is saved first and sent when the network comes back, without doubling up on the server. Client code is under NDA, so this is a small version written from scratch.

## What it does

- **Saves first, sends second.** Every write (POST/PUT/PATCH/DELETE) goes to storage before any network call, so closing the app doesn't lose it. Pass MMKV or AsyncStorage as the storage.
- **Keeps order.** Requests go out in the order they were made. If one fails and will be retried, the ones behind it wait.
- **Retries with backoff:** 1s, 2s, 4s ... capped at 60s, up to 5 attempts by default.
- **Never double-submits.** Each request keeps one `Idempotency-Key` for its whole life, so a retry after a timeout is safe when the server honours the key.
- **Knows what's worth retrying.** Network errors, timeouts, 429 and 5xx are retried. Other 4xx responses go straight to a failed list the user can retry or discard.
- **One sender at a time.** Calling `flush()` twice never sends a request twice.
- **React hook.** `useOfflineQueue(queue)` re-renders on changes (built on `useSyncExternalStore`).

## Usage

```tsx
import NetInfo from "@react-native-community/netinfo";
import { MMKV } from "react-native-mmkv";
import { OfflineQueue, fetchSender, useOfflineQueue } from "rn-offline-queue";

const mmkv = new MMKV();
const queue = new OfflineQueue({
  storage: { getItem: (k) => mmkv.getString(k) ?? null, setItem: (k, v) => mmkv.set(k, v) },
  send: fetchSender(fetch, { Authorization: `Bearer ${token}` }),
});

await queue.load(); // restore anything saved before the app closed
NetInfo.addEventListener((s) => queue.setOnline(Boolean(s.isConnected)));

await queue.enqueue({ url: "https://api.example.com/jobs/42/notes", method: "POST", body: { text: "Fixed" } });

function SyncBadge() {
  const { online, pending, failed } = useOfflineQueue(queue);
  return <Text>{online ? "Online" : "Offline"} · {pending.length} waiting · {failed.length} failed</Text>;
}
```

`example/App.tsx` is a minimal screen using it.

## RTL helpers

- `isRTL("ar-SA")` → `true`
- `flipStyle({ marginLeft: 8, textAlign: "left" })` → `{ marginRight: 8, textAlign: "right" }`, for older styles that use left/right instead of start/end
- `formatNumber(12, "ar-u-nu-arab")` → `"١٢"`

## Tests

```
npm install
npm test          # ordering, retries, backoff, idempotency keys, restarts, concurrent flushes, fetch mapping, RTL
npm run typecheck # library and example screen, against React Native's types
```

CI runs both on every push.

## License

MIT
