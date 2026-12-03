import type { Claim } from "../schema/claim.ts";
import type { ProcessIdentity } from "../schema/run-facts.ts";
import type { Usage } from "../schema/usage.ts";

export type ChildActivity =
  | "activity"
  | { type: "tool_started"; toolCallId: string }
  | { type: "tool_finished"; toolCallId: string };

/** A tool call as a viewer shows it: the path is given when the call names one. */
/** A finished tool call, by name only: its arguments can repeat private assignment text (ticket 01). */
export interface ToolCall { tool: string }

export type PromptOutcome =
  /** pi will do nothing more by itself. Its exit code never says whether the work succeeded; stopReason does. */
  | { kind: "settled"; claim: Claim | null; stopReason: string | null; errorMessage: string | null; usage?: Usage; retries?: number }
  | { kind: "refused"; reason: string }
  | { kind: "root_changed"; reason: string }
  | { kind: "died"; reason: string };

export interface ChildProcess {
  readonly identity: ProcessIdentity;
  /** One at a time. */
  prompt(message: string, onActivity: (activity: ChildActivity) => void, requestEnded: (hasClaim: boolean) => boolean): Promise<PromptOutcome>;
  /** Ends the process. Resolves once it is gone. */
  stop(): Promise<void>;
}

export type StartOutcome = { kind: "started"; child: ChildProcess } | { kind: "unstartable"; reason: string };
