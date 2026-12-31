import { AsyncLocalStorage } from "node:async_hooks";

const reserved = new AsyncLocalStorage<true>();
const capExempt = new AsyncLocalStorage<true>();

export function runWithLiveReadReserved<T>(fn: () => T): T {
  return reserved.run(true, fn);
}

export function liveReadAlreadyReserved(): boolean {
  return reserved.getStore() === true;
}

export function runWithoutLiveReadCap<T>(fn: () => T): T {
  return capExempt.run(true, fn);
}

export function liveReadCapExempt(): boolean {
  return capExempt.getStore() === true;
}
