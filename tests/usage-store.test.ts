import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { UsageStore } from "../src/usage-store.js";

describe("UsageStore", () => {
  it("records billed calls in memory without a file", async () => {
    const usage = new UsageStore(undefined, 2, () => new Date("2026-12-24T08:00:00.000Z"));
    await usage.recordBilled("command");
    await usage.recordBilled("wake");
    const snapshot = await usage.snapshot();
    expect(snapshot.day).toBe("2026-12-24");
    expect(snapshot.month).toBe("2026-12");
    expect(snapshot.day_counts).toMatchObject({ command: 1, wake: 1, total: 2 });
    expect(snapshot.live_read_daily_cap).toBe(2);
  });

  it("reserves, refunds, and caps live reads", async () => {
    const usage = new UsageStore(undefined, 1);
    expect(await usage.tryReserveLiveRead()).toBe(true);
    expect(await usage.tryReserveLiveRead()).toBe(false);
    expect(await usage.canMakeLiveRead()).toBe(false);
    await expect(usage.assertLiveReadAllowed()).rejects.toMatchObject({ code: "live_read_cap" });
    await usage.releaseLiveRead();
    expect(await usage.liveReadsToday()).toBe(0);
    expect(await usage.canMakeLiveRead()).toBe(true);
  });

  it("persists counts atomically and reloads them", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-usage-"));
    const path = join(dir, "usage.json");
    const first = new UsageStore(path, 5, () => new Date("2026-12-24T08:00:00.000Z"));
    await first.recordBilled("live_vehicle_data");
    expect(await first.tryReserveLiveRead()).toBe(true);
    await first.flush();
    const saved = JSON.parse(await readFile(path, "utf8")) as {
      days: Record<string, { live_vehicle_data: number }>;
      live_reads: Record<string, number>;
    };
    expect(saved.days["2026-12-24"]?.live_vehicle_data).toBe(1);
    expect(saved.live_reads["2026-12-24"]).toBe(1);

    const restarted = new UsageStore(path, 5, () => new Date("2026-12-24T09:00:00.000Z"));
    const snapshot = await restarted.snapshot();
    expect(snapshot.day_counts.live_vehicle_data).toBe(1);
    expect(snapshot.live_reads_today).toBe(1);
  });
});
