import { performance } from "node:perf_hooks";

export interface ScheduledTask {
  cancel: () => void;
}

/**
 * Windows-safe high-precision hybrid scheduler.
 * Windows setTimeout typically has ~15.6ms resolution, so we sleep coarsely
 * via setTimeout until ~18ms before the deadline, then refine with setImmediate.
 */
export function scheduleAt(targetMs: number, callback: () => void): ScheduledTask {
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let immediate: ReturnType<typeof setImmediate> | null = null;

  const step = () => {
    timer = null;
    immediate = null;
    if (cancelled) {
      return;
    }

    const remaining = targetMs - performance.now();
    if (remaining <= 0.5) {
      callback();
      return;
    }

    if (remaining > 22) {
      const coarseDelay = Math.max(1, Math.floor(remaining - 18));
      timer = setTimeout(step, coarseDelay);
      return;
    }

    immediate = setImmediate(step);
  };

  step();

  return {
    cancel: () => {
      cancelled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (immediate) {
        clearImmediate(immediate);
        immediate = null;
      }
    },
  };
}

export function scheduleAfter(delayMs: number, callback: () => void): ScheduledTask {
  return scheduleAt(performance.now() + Math.max(0, delayMs), callback);
}
