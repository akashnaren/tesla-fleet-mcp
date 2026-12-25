import { logDebug } from "./logger.js";

export interface LatencySample {
  tool: string;
  resolve_ms: number;
  precheck_ms: number;
  upstream_ms: number;
  total_ms: number;
}

const MAX_SAMPLES = 32;

export class LatencyTracker {
  private readonly samples: LatencySample[] = [];
  private last: LatencySample | undefined;

  record(sample: LatencySample): void {
    this.last = sample;
    this.samples.push(sample);
    while (this.samples.length > MAX_SAMPLES) {
      this.samples.shift();
    }
    logDebug(
      `latency tool=${sample.tool} resolve_ms=${sample.resolve_ms} precheck_ms=${sample.precheck_ms} upstream_ms=${sample.upstream_ms} total_ms=${sample.total_ms}`,
    );
  }

  snapshot(): { last: LatencySample | null; recent: LatencySample[] } {
    return {
      last: this.last ?? null,
      recent: this.samples.slice(-8),
    };
  }
}

export function elapsedMs(started: number): number {
  return Math.max(0, Date.now() - started);
}
