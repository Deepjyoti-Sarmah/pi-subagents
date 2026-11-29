# Using supervised runs from pi

The extension registers `subagents_spawn`, `subagents_wait`, `subagents_check`, `subagents_cancel`, and `subagents_list` in the parent pi session. Spawn returns after durable acceptance. End the current turn after spawning; the extension sends completed runs together when pi is idle. Do not sleep or poll. Use `subagents_wait` when a specific result is needed before continuing.

## User configuration

Create `$PI_CODING_AGENT_DIR/subagents.json` (normally under `~/.pi/agent`) with one or more agents and named checks:

```json
{
  "agents": {
    "writer": { "model": "provider/model", "tools": ["read", "write", "edit"] }
  },
  "checks": {
    "verify": { "command": ["npm", "run", "verify"], "timeoutMs": 120000 }
  },
  "defaultCheck": "verify"
}
```

The parent can choose a configured check with `checkName`. When omitted, `defaultCheck` is used when present. A check supplied directly by the parent model is labelled **custom** in the spawn result. The supervisor runs the check and decides the verdict.

Project-local `.pi/subagents.json` uses the same shape and is merged over user configuration only when pi reports the project as trusted. Untrusted project configuration is ignored.

## Session state and results

Each pi session has a separate supervisor state directory under `$PI_CODING_AGENT_DIR/subagents/<session-id>` and its own supervisor lock and capacity of four runs. Forked sessions use their new session id and start without inherited runs. Pi session shutdown closes the supervisor and cancels active children.

`subagents_wait` consumes each result once. Delivery state is durable across extension reloads. If a crash leaves delivery uncertain, the same run id is resent with `duplicate: true`. Child usage is reported as not counted in parent totals because pi does not expose a supported way to add it from this extension.

Automatic result turns stop after three; a new user message resets the limit. When the limit is reached, pi gets a notification and results remain available through `subagents_wait`.
