import { randomBytes } from "node:crypto";

/** Shown by the app's own timer to its route. Made afresh each start; never leaves the process. */
export function syncSecret(): string {
  const g = globalThis as { __zohoSyncSecret?: string };
  g.__zohoSyncSecret ??= randomBytes(32).toString("hex");
  return g.__zohoSyncSecret;
}
