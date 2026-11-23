import type { Claim } from "./types.ts";

/** Validates the arguments of `finish`. Used in the child, to let it retry, and again on what the child reports. */
export function parseClaim(value: unknown): Claim {
  if (typeof value !== "object" || value === null) throw new Error("finish needs status, summary and evidence");
  const { status, summary, evidence } = value as Record<string, unknown>;
  if (status !== "done" && status !== "blocked") throw new Error("status must be done or blocked");
  if (typeof summary !== "string" || summary.trim() === "") {
    throw new Error("summary is empty; call finish again and say what was done, or the exact blocker");
  }
  if (typeof evidence !== "string") throw new Error("evidence must be text");
  return { status, summary, evidence };
}
