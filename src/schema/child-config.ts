import { Type, type Static } from "typebox";
import { ToolName } from "./assignment.ts";

/** Environment variable that carries a ChildConfig to the child's extension, as JSON. */
export const CHILD_CONFIG_ENV = "PI_SUBAGENT_CHILD";

export const ChildConfig = Type.Object(
  { root: Type.String({ minLength: 1 }), tools: Type.Array(ToolName), scope: Type.Array(Type.String()) },
  { additionalProperties: false },
);
export type ChildConfig = Static<typeof ChildConfig>;
