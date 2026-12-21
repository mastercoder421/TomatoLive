export interface Clock {
  now(): Date;
}

export const systemClock: Clock = {
  now: () => new Date(),
};

/**
 * Mutable clock used in unit and integration tests so time-window logic
 * (replay window, offline sweeper, offer expiry) runs without real sleeps.
 */
export class FakeClock implements Clock {
  private currentMs: number;

  constructor(initial: Date | number = Date.now()) {
    this.currentMs = initial instanceof Date ? initial.getTime() : initial;
  }

  now(): Date {
    return new Date(this.currentMs);
  }

  advanceMs(ms: number): void {
    this.currentMs += ms;
  }

  set(date: Date | number): void {
    this.currentMs = date instanceof Date ? date.getTime() : date;
  }
}
