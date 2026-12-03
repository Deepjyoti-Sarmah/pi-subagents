// The live-run limit (ticket 17): a run starts only while fewer than `maxLive` runs are live; the rest wait in order.
import type { RunId } from "../../schema/run-id.ts";

export interface RunQueue {
  /** Takes a slot now and returns true, or queues the run and returns false; `start` is called when its turn comes. */
  enter(id: RunId, start: () => void): boolean;
  /** The run has ended, queued or live: its place or slot is given up. */
  leave(id: RunId): void;
  /** 1 = next to start; undefined when the run is not waiting. */
  position(id: RunId): number | undefined;
}

export function createRunQueue(maxLive: number): RunQueue {
  const live = new Set<RunId>();
  const waiting: { id: RunId; start: () => void }[] = [];
  const pump = (): void => {
    while (live.size < maxLive) {
      const next = waiting.shift();
      if (next === undefined) return;
      live.add(next.id);
      next.start();
    }
  };
  return {
    enter(id, start) {
      if (waiting.length === 0 && live.size < maxLive) {
        live.add(id);
        return true;
      }
      waiting.push({ id, start });
      return false;
    },
    position(id) {
      const place = waiting.findIndex((item) => item.id === id);
      return place < 0 ? undefined : place + 1;
    },
    leave(id) {
      const place = waiting.findIndex((item) => item.id === id);
      if (place >= 0) waiting.splice(place, 1);
      if (live.delete(id)) pump();
    },
  };
}
