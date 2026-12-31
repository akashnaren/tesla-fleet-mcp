import { AsyncLocalStorage } from "node:async_hooks";

const reserved = new AsyncLocalStorage<true>();

export function runWithLiveReadReserved<T>(fn: () => T): T {
  return reserved.run(true, fn);
}

export function liveReadAlreadyReserved(): boolean {
  return reserved.getStore() === true;
}
