import { useSyncExternalStore } from "react";
import type { OfflineQueue, QueueSnapshot } from "./queue";

/** Re-renders when the queue changes: network state, pending and failed requests. */
export function useOfflineQueue(queue: OfflineQueue): QueueSnapshot {
  return useSyncExternalStore(
    (onChange) => queue.subscribe(onChange),
    () => queue.snapshot(),
  );
}
