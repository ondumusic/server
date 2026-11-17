import { useSyncExternalStore } from "react";
import { queue } from "../services/queue";

export type { QueueItem } from "../services/queue";

export function useQueue() {
  const state = useSyncExternalStore(queue.subscribe, queue.get);
  return { ...state, queue };
}
