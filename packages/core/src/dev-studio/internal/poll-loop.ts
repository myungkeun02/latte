/** Overlap-guard single-flight runner: concurrent calls share the in-flight promise. */
export class SingleFlight<T> {
  private inflight: Promise<T> | undefined;

  run(fn: () => Promise<T>): Promise<T> {
    if (this.inflight) return this.inflight;
    const p = fn().finally(() => { if (this.inflight === p) this.inflight = undefined; });
    this.inflight = p;
    return p;
  }
}

/** Managed periodic + optional boot-delayed timer with overlap protection and clean stop(). */
export class PollLoop {
  private bootTimer?: NodeJS.Timeout;
  private intervalTimer?: NodeJS.Timeout;
  private readonly flight = new SingleFlight<unknown>();

  constructor(
    private readonly fn: () => Promise<unknown>,
    private readonly opts: { intervalMs: number; bootDelayMs?: number; jitterMaxMs?: number },
  ) {}

  start(): this {
    const jitter = this.opts.jitterMaxMs ? Math.floor(Math.random() * this.opts.jitterMaxMs) : 0;
    const fire = () => { void this.flight.run(this.fn).catch(() => undefined); };
    if (this.opts.bootDelayMs !== undefined) {
      this.bootTimer = setTimeout(fire, this.opts.bootDelayMs + jitter);
      this.bootTimer.unref?.();
    }
    this.intervalTimer = setInterval(fire, this.opts.intervalMs + jitter);
    this.intervalTimer.unref?.();
    return this;
  }

  stop(): void {
    if (this.bootTimer) { clearTimeout(this.bootTimer); this.bootTimer = undefined; }
    if (this.intervalTimer) { clearInterval(this.intervalTimer); this.intervalTimer = undefined; }
  }
}

/** Races `promise` against a timeout, returning `fallback` on timeout while clearing the timer cleanly. */
export async function raceTimeout<T>(promise: Promise<T>, maxWaitMs: number, fallback: T): Promise<T> {
  if (maxWaitMs <= 0) return fallback;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), maxWaitMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
