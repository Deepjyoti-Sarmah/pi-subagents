// A scripted OpenAI-compatible HTTP provider on 127.0.0.1. The only thing the tests fake.
import http from "node:http";
import { Type } from "typebox";
import { Value } from "typebox/value";

const Content = Type.Union([
  Type.String(),
  Type.Null(),
  Type.Array(Type.Object({ text: Type.Optional(Type.String()) })),
]);
const ChatRequest = Type.Object({
  tools: Type.Optional(Type.Array(Type.Object({ function: Type.Object({ name: Type.String(), description: Type.Optional(Type.String()) }) }))),
  messages: Type.Array(Type.Object({ role: Type.String(), content: Type.Optional(Content) })),
});

export type ToolCall = readonly [name: string, args: unknown];
export type Reply =
  | { text: string }
  | { chunks: readonly string[]; intervalMs: number }
  /** `tokens`: the prompt size to report, as a provider does in its usage. */
  | { calls: readonly ToolCall[]; tokens?: number }
  | { rawCall: readonly [name: string, arguments: string] }
  | { rawCalls: readonly (readonly [name: string, arguments: string])[] }
  | { truncated: true }
  | { status: number }
  | { hang: true };

export interface ProviderRequest {
  /** 0-based index of this request. */
  n: number;
  tools: string[];
  /** Each offered tool's description, by name. */
  toolDescriptions: Record<string, string>;
  messages: { role: string; text: string }[];
  rawMessages: unknown[];
}

export interface FakeProvider {
  baseUrl: string;
  requests: ProviderRequest[];
  /** Resolves once request `n` (0-based) has arrived. */
  arrived(n: number): Promise<ProviderRequest>;
  close(): Promise<void>;
}

export async function startFakeProvider(
  script: (request: ProviderRequest) => Reply | Promise<Reply>,
): Promise<FakeProvider> {
  const requests: ProviderRequest[] = [];
  const waiting = new Map<number, ((r: ProviderRequest) => void)[]>();
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (d: Buffer) => chunks.push(d));
    req.on("end", () => {
      const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!Value.Check(ChatRequest, body)) {
        res.writeHead(400).end();
        return;
      }
      const request: ProviderRequest = {
        n: requests.length,
        tools: (body.tools ?? []).map((t) => t.function.name),
        toolDescriptions: Object.fromEntries((body.tools ?? []).map((t) => [t.function.name, t.function.description ?? ""])),
        messages: body.messages.map(({ role, content }) => ({
          role,
          text: Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : (content ?? ""),
        })),
        rawMessages: body.messages,
      };
      requests.push(request);
      for (const resolve of waiting.get(request.n) ?? []) resolve(request);
      void Promise.resolve(script(request)).then((reply) => send(res, request.n, reply));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the provider has no port");
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    arrived: (n) =>
      new Promise((resolve) => {
        const seen = requests[n];
        if (seen) resolve(seen);
        else waiting.set(n, [...(waiting.get(n) ?? []), resolve]);
      }),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

async function send(res: http.ServerResponse, n: number, reply: Reply): Promise<void> {
  if ("hang" in reply) return;
  if ("status" in reply) {
    res.writeHead(reply.status, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "injected provider error" } }));
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  const event = (delta: unknown, finish_reason: string | null = null) =>
    res.write(
      `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "fake", choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
    );
  const calls = "calls" in reply ? reply.calls : [];
  if ("chunks" in reply) {
    event({ role: "assistant", content: "" });
    for (const chunk of reply.chunks) {
      event({ content: chunk });
      await new Promise((resolve) => setTimeout(resolve, reply.intervalMs));
    }
  } else {
    event({ role: "assistant", content: "text" in reply ? reply.text : "" });
  }
  if ("rawCall" in reply) {
    event({ tool_calls: [{ index: 0, id: `call_${n}_0`, type: "function", function: { name: reply.rawCall[0], arguments: reply.rawCall[1] } }] });
    event({}, "tool_calls");
    res.end();
    return;
  }
  if ("rawCalls" in reply) {
    event({ tool_calls: reply.rawCalls.map(([name, args], index) => ({ index, id: `call_${n}_${index}`, type: "function", function: { name, arguments: args } })) });
    event({}, "tool_calls");
    res.end();
    return;
  }
  if ("truncated" in reply) {
    res.end();
    return;
  }
  calls.forEach(([name, args], index) =>
    event({ tool_calls: [{ index, id: `call_${n}_${index}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }),
  );
  event({}, calls.length > 0 ? "tool_calls" : "stop");
  if ("tokens" in reply && reply.tokens !== undefined) {
    const usage = { prompt_tokens: reply.tokens, completion_tokens: 1, total_tokens: reply.tokens + 1 };
    res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "fake", choices: [], usage })}\n\n`);
  }
  res.end("data: [DONE]\n\n");
}
