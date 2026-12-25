import { logError } from "./logger.js";
import { sleep } from "./retry.js";

const DEBOUNCE_MS = 25;
const RETRY_DELAYS_MS = [250, 1_000, 5_000];
const FLUSH_RETRY_DELAYS_MS = [50, 200];

export class CoalescedWriter {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private chain: Promise<void> = Promise.resolve();
  private dirty = false;
  private retries = 0;

  constructor(
    private readonly label: string,
    private readonly write: () => Promise<void>,
  ) {}

  schedule(): void {
    this.dirty = true;
    if (this.retries >= RETRY_DELAYS_MS.length) {
      this.retries = 0;
    }
    this.arm(DEBOUNCE_MS);
  }

  async flush(): Promise<void> {
    let failures = 0;
    do {
      try {
        await this.writeDirty();
      } catch (error) {
        const delay = FLUSH_RETRY_DELAYS_MS[failures];
        failures += 1;
        if (delay === undefined) {
          this.disarm();
          throw error;
        }
        await sleep(delay);
      }
    } while (this.dirty);
    this.disarm();
  }

  private arm(delayMs: number): void {
    if (this.timer) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.writeInBackground();
    }, delayMs);
    this.timer.unref();
  }

  private disarm(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private async writeInBackground(): Promise<void> {
    try {
      await this.writeDirty();
    } catch (error) {
      logError(`${this.label} write failed: ${error instanceof Error ? error.message : String(error)}`);
      const delay = RETRY_DELAYS_MS[this.retries];
      if (delay !== undefined && !this.timer) {
        this.retries += 1;
        this.arm(delay);
      }
    }
  }

  private writeDirty(): Promise<void> {
    const run = this.chain.then(async () => {
      if (!this.dirty) {
        return;
      }
      this.dirty = false;
      try {
        await this.write();
        this.retries = 0;
      } catch (error) {
        this.dirty = true;
        throw error;
      }
    });
    this.chain = run.catch(() => undefined);
    return run;
  }
}
