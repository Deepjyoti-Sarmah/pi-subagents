// The fields of pi's RPC records we use (docs/json.md, docs/rpc.md). Other fields and records are ignored.
import { Type } from "typebox";
import { Claim } from "./claim.ts";
import { Usage } from "./usage.ts";

export const FinishToolCall = Type.Object({
  type: Type.Literal("toolCall"),
  name: Type.Literal("finish"),
  arguments: Claim,
});

export const CommandRefused = Type.Object({
  type: Type.Literal("response"),
  success: Type.Literal(false),
  error: Type.Optional(Type.String()),
});
export const FinishAccepted = Type.Object({
  type: Type.Literal("tool_execution_end"),
  toolCallId: Type.String(),
  toolName: Type.Literal("finish"),
  isError: Type.Literal(false),
  result: Type.Object({ details: Type.Unknown() }),
});
export const AssistantMessageEnded = Type.Object({
  type: Type.Literal("message_end"),
  message: Type.Object({
    role: Type.Literal("assistant"),
    stopReason: Type.String(),
    errorMessage: Type.Optional(Type.String()),
    usage: Type.Optional(Usage),
    content: Type.Optional(Type.Array(Type.Unknown())),
  }),
});
export const AgentSettled = Type.Object({ type: Type.Literal("agent_settled") });
export const CompactionEnded = Type.Object({
  type: Type.Literal("compaction_end"),
  aborted: Type.Boolean(),
  errorMessage: Type.Optional(Type.String()),
});
export const AssistantMessageUpdate = Type.Object({ type: Type.Literal("message_update") });
export const ToolExecutionStarted = Type.Object({
  type: Type.Literal("tool_execution_start"),
  toolCallId: Type.String(),
  toolName: Type.String(),
  args: Type.Unknown(),
});
export const ToolExecutionEnded = Type.Object({
  type: Type.Literal("tool_execution_end"),
  toolCallId: Type.String(),
  toolName: Type.String(),
  result: Type.Unknown(),
  isError: Type.Boolean(),
});
export const ToolExecutionUpdate = Type.Object({
  type: Type.Literal("tool_execution_update"), toolCallId: Type.String(), toolName: Type.String(),
});
