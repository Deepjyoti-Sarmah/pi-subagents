// The fields of pi's RPC records we use (docs/json.md, docs/rpc.md). Other fields and records are ignored.
import { Type } from "typebox";
import { Claim } from "./claim.ts";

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
    content: Type.Optional(Type.Array(Type.Unknown())),
  }),
});
export const AgentSettled = Type.Object({ type: Type.Literal("agent_settled") });
