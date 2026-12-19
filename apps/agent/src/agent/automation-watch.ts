import type { Scheduler } from "./scheduling";

// A shared, pre-installed interval is independent of the individual one-shots.
// Only a failure to install the interval itself needs a resident timer.
const WATCH_SECONDS = 300;

export class AutomationWatch {
  private id: string | undefined;
  private changing: Promise<void> | undefined;
  private retryPending = false;
  private delay = 5_000;

  constructor(
    private readonly scheduler: Scheduler,
    private readonly enabled: () => boolean,
    private readonly repair: () => Promise<void>,
  ) {}

  async ensure(): Promise<void> {
    if (!this.scheduler.watch || this.retryPending || this.id) return;
    if (this.changing) {
      await this.changing;
      return this.ensure();
    }
    if (!this.enabled()) return;
    this.changing = this.install().finally(() => { this.changing = undefined; });
    await this.changing;
  }

  private async install(): Promise<void> {
    try {
      this.id = await this.scheduler.watch!(WATCH_SECONDS);
      this.delay = 5_000;
    } catch (error) {
      console.error("Automation recovery interval unavailable", error);
      // One best-effort bootstrap timer per instance, never a raw DO alarm.
      // The next onStart repeats installation if the instance is evicted.
      this.retryPending = true;
      const defer = this.scheduler.defer ?? ((fn, ms) => setTimeout(() => void fn(), ms));
      defer(async () => {
        this.retryPending = false;
        if (!this.enabled()) {
          this.delay = 5_000;
          return;
        }
        await this.ensure();
        await this.repair().catch((cause) => console.error("Automation bootstrap repair failed", cause));
      }, this.delay);
      this.delay = Math.min(this.delay * 2, WATCH_SECONDS * 1000);
    }
  }

  async tick(id: string): Promise<void> {
    if (this.changing) await this.changing;
    if (this.id && this.id !== id) {
      await this.scheduler.cancel(id).catch((error) => console.error("Could not retire obsolete automation interval", error));
      return;
    }
    if (this.enabled()) {
      if (!this.id) {
        this.id = id;
        this.delay = 5_000;
      }
      await this.repair();
      return;
    }
    // Serialize retirement with installation. A create arriving during cancel
    // must wait for cancellation before asking the SDK to deduplicate again.
    this.id = undefined;
    this.changing = this.scheduler.cancel(id)
      .catch((error) => console.error("Could not retire idle automation interval", error))
      .finally(() => { this.changing = undefined; });
    await this.changing;
  }
}
