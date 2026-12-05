import { Type, type Static } from "typebox";

const strict = { additionalProperties: false };
/** The longest delay a Node timer holds. */
export const WaitTimeout = Type.Integer({ minimum: 0, maximum: 2 ** 31 - 1 });
const Duration = Type.Integer({ minimum: 1, maximum: 2 ** 31 - 1 });
const Text = Type.String({ minLength: 1, pattern: "\\S" });
/** Linux takes no longer path (PATH_MAX), and no longer single process argument (MAX_ARG_STRLEN). */
const MAX_PATH = 4096;
const MAX_ARGUMENT = 131_071;

/** Built-in pi tools a child may be given. Anything else is refused. */
export const ToolName = Type.Enum(["read", "grep", "find", "ls", "write", "edit"]);
export type ToolName = Static<typeof ToolName>;

export const AgentType = Type.Object({ model: Type.String({ minLength: 1, maxLength: 256, pattern: "\\S" }), tools: Type.Array(ToolName, { uniqueItems: true }) }, strict);
export type AgentType = Static<typeof AgentType>;

/** A command the supervisor runs itself, in a frozen copy of the root. Exit 0 passes. */
export const Check = Type.Object(
  { command: Type.Array(Type.String({ maxLength: MAX_ARGUMENT }), { minItems: 1, maxItems: 4096 }), timeoutMs: Type.Optional(Duration), minTests: Type.Optional(Type.Integer({ minimum: 0 })),
    /** The child is told only that the check failed: never its output. */
    hidden: Type.Optional(Type.Boolean()) },
  strict,
);
export type Check = Static<typeof Check>;

/** At most MAX_TASK_BYTES of UTF-8, which a schema cannot say. */
export const Task = Text;
/**
 * The task is in every request, so it is bounded to what leaves the model room to work: by the usual 4 bytes a token,
 * 256 KiB is some 65k tokens, under half of the 150k at which a child's context is compacted.
 */
export const MAX_TASK_BYTES = 262_144;
export const MAX_SCOPE_BYTES = 65_536;

export const Assignment = Type.Object(
  {
    /** Name of an agent type given to createSupervisor. */
    agent: Text,
    task: Task,
    root: Type.String({ minLength: 1, maxLength: MAX_PATH, pattern: "\\S" }),
    /** Root-relative files or directories the child may change, at most MAX_SCOPE_BYTES in all. Default: the whole root. */
    scope: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    check: Type.Optional(Check),
    limits: Type.Optional(Type.Object({
      firstResponseMs: Type.Optional(Duration),
      idleMs: Type.Optional(Duration),
      toolMs: Type.Optional(Duration),
      wallMs: Type.Optional(Duration),
      requests: Type.Optional(Type.Integer({ minimum: 1, maximum: 2 ** 31 - 1 })),
    }, strict)),
  },
  strict,
);
export type Assignment = Static<typeof Assignment>;
