import type { ProcessIdentity } from "../schema/run-facts.ts";

export type IdentifyProcess = (pid: number) => Promise<ProcessIdentity>;
