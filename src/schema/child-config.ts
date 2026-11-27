import { Type, type Static } from "typebox";
import { Task, ToolName } from "./assignment.ts";

/** Environment variable that carries a PrivateFile to the child's extension, as JSON. */
export const CHILD_CONFIG_ENV = "PI_SUBAGENT_CHILD";

/** What the child's extension works from. Never in argv or the environment: it is the assignment's text. */
export const ChildConfig = Type.Object(
  { task: Task, root: Type.String({ minLength: 1 }), tools: Type.Array(ToolName), scope: Type.Array(Type.String()), requestBudget: Type.Optional(Type.Integer({ minimum: 1, maximum: 2 ** 31 - 1 })) },
  { additionalProperties: false },
);
export type ChildConfig = Static<typeof ChildConfig>;

/** Where the ChildConfig is, and exactly what its file must hold. */
export const PrivateFile = Type.Object(
  { file: Type.String({ minLength: 1 }), bytes: Type.Integer({ minimum: 1 }), sha256: Type.String({ pattern: "^[0-9a-f]{64}$" }) },
  { additionalProperties: false },
);
export type PrivateFile = Static<typeof PrivateFile>;
