// Failure-injection probes: real pi 1.6.0 processes, scripted fake provider, isolated agent dir.
import http from "node:http";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const LAB = path.resolve(import.meta.dirname, "..");
const REL = "/home/deepjyoti/.pi/agent/install/releases/1.6.0/node_modules/@earendil-works/pi-coding-agent";
const CLI = path.join(REL, JSON.parse(fs.readFileSync(path.join(REL, "package.json"), "utf8")).bin.pi);
const BASE = path.join(LAB, "base");
const AG = path.join(LAB, "agentdir");
const only = new Set(process.argv.slice(2));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (p) => { try { return !/^State:\s+Z/m.test(fs.readFileSync(`/proc/${p}/status`, "utf8")); } catch { return false; } };
const rss = (p) => { try { return +/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${p}/status`, "utf8"))[1] / 1024; } catch { return 0; } };

// ---------- fake provider ----------
const reqs = [];
const txt = (c) => (typeof c === "string" ? c : (c ?? []).map((x) => x.text ?? "").join(""));
const SCN = {}; // name -> (ctx) => action
const server = http.createServer((req, res) => {
  let b = "";
  req.on("data", (d) => (b += d));
  req.on("end", async () => {
    let body; try { body = JSON.parse(b); } catch { res.writeHead(404).end(); return; }
    const msgs = body.messages ?? [];
    const users = msgs.filter((m) => m.role === "user").map((m) => txt(m.content));
    const name = /SCN:(\w+)/.exec(users.find((u) => /SCN:/.test(u)) ?? "")?.[1];
    const turn = msgs.filter((m) => m.role === "assistant").length;
    const rec = { name, turn, t: Date.now(), tools: (body.tools ?? []).map((x) => x.function?.name), msgs, users };
    reqs.push(rec);
    const n = reqs.filter((r) => r.name === name).length;
    const a = (SCN[name] ?? (() => ({ text: "default" })))({ ...rec, n });
    if (a.delay) await sleep(a.delay);
    if (a.hang) return;
    if (a.status) { res.writeHead(a.status, { "content-type": "application/json", ...(a.headers ?? {}) }).end(JSON.stringify({ error: { message: a.msg ?? "injected", type: "x" } })); return; }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const ev = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
    const ch = (delta, fr = null) => ({ id: "c", object: "chat.completion.chunk", created: 1, model: "fake", choices: [{ index: 0, delta, finish_reason: fr }] });
    ev(ch({ role: "assistant", content: "" }));
    if (a.text) ev(ch({ content: a.text }));
    const calls = a.calls ?? (a.call ? [a.call] : []);
    calls.forEach(([fn, args], i) => {
      const s = typeof args === "string" ? args : JSON.stringify(args);
      ev(ch({ tool_calls: [{ index: i, id: `call_${reqs.length}_${i}`, type: "function", function: { name: fn, arguments: a.cut ? s.slice(0, s.length >> 1) : s } }] }));
    });
    if (a.cut) { await sleep(50); res.destroy(); return; }
    ev(ch({}, calls.length ? "tool_calls" : "stop"));
    ev({ id: "c", object: "chat.completion.chunk", created: 1, model: "fake", choices: [], usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 } });
    res.write("data: [DONE]\n\n"); res.end();
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
fs.rmSync(AG, { recursive: true, force: true }); fs.mkdirSync(AG, { recursive: true });
fs.writeFileSync(path.join(AG, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "x", api: "openai-completions", models: [{ id: "fake", cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }] } } }));
fs.writeFileSync(path.join(AG, "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "fake" }));
const ENV = { ...process.env, PI_CODING_AGENT_DIR: AG, PI_OFFLINE: "1", PI_TELEMETRY: "0", PI_SKIP_VERSION_CHECK: "1" };
for (const k of Object.keys(ENV)) if (/^CLAUDE|TOKEN|API_KEY/.test(k)) delete ENV[k];

// ---------- rpc child ----------
const kids = new Set();
function rpc(extra = [], cwd = BASE, opt = {}) {
  const p = spawn(process.execPath, [CLI, "--mode", "rpc", "--model", "fake/fake", ...(opt.session ? [] : ["--no-session"]), ...(opt.ext ? [] : ["-ne"]), "-ns", "-np", "-nc", "-na", ...extra], { cwd, env: ENV, stdio: ["pipe", "pipe", "pipe"] });
  kids.add(p);
  const c = { p, ev: [], err: "", exit: null, t0: Date.now() };
  let buf = "";
  p.stdin.on("error", () => {});
  p.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); try { c.ev.push({ ...JSON.parse(l), _t: Date.now(), _len: l.length }); } catch { c.bad = (c.bad ?? 0) + 1; } } });
  p.stderr.on("data", (d) => (c.err += d));
  p.on("exit", (code, sig) => { c.exit = { code, sig, t: Date.now() }; kids.delete(p); });
  c.send = (o) => p.stdin.write(JSON.stringify(o) + "\n");
  c.until = async (f, ms = 30000) => { const e = Date.now() + ms; while (Date.now() < e) { const x = c.ev.find(f); if (x) return x; if (c.exit) return c.ev.find(f) ?? null; await sleep(15); } return null; };
  c.prompt = (m) => c.send({ id: "p", type: "prompt", message: m });
  c.settled = (ms) => c.until((e) => e.type === "agent_settled", ms);
  c.count = (t) => c.ev.filter((e) => e.type === t).length;
  c.results = () => c.ev.filter((e) => e.type === "tool_execution_end").map((e) => ({ tool: e.toolName, err: e.isError, out: JSON.stringify(e.result?.content ?? e.result).slice(0, 170) }));
  c.lastA = () => c.ev.filter((e) => e.type === "message_end" && e.message?.role === "assistant").at(-1)?.message;
  c.kill = () => { try { p.kill("SIGKILL"); } catch {} };
  return c;
}
const out = {};
async function probe(id, fn) {
  if (only.size && !only.has(id)) return;
  reqs.length = 0;
  const t = Date.now();
  try { out[id] = await fn(); } catch (e) { out[id] = { HARNESS_ERROR: String(e.stack ?? e) }; }
  for (const k of kids) try { k.kill("SIGKILL"); } catch {}
  console.log(`\n## ${id} (${Date.now() - t}ms)\n${JSON.stringify(out[id], null, 1)}`);
}
const RO = ["--tools", "read,grep,find,ls"];
const tmp = (n) => { const d = path.join(LAB, "t", n); fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d, { recursive: true }); return d; };

// ---------- probes ----------
await probe("startup_memory", async () => {
  SCN.hold = () => ({ hang: true });
  const r = {};
  for (const n of [1, 4, 8]) {
    const t = Date.now(); const cs = Array.from({ length: n }, () => rpc(RO));
    cs.forEach((c) => c.prompt("SCN:hold")); // first provider request = ready
    const base = reqs.length; const e = Date.now() + 60000; while (reqs.length < base + n && Date.now() < e) await sleep(20);
    r[n] = { all_ready_ms: Date.now() - t, rss_mb_total: Math.round(cs.reduce((s, c) => s + rss(c.p.pid), 0)), ready: reqs.length - base };
    cs.forEach((c) => c.kill()); await sleep(300); reqs.length = 0;
  }
  return r;
});
await probe("hang_then_abort", async () => {
  SCN.hang = () => ({ hang: true });
  const c = rpc(RO); c.prompt("SCN:hang"); const e = Date.now() + 15000; while (!reqs.length && Date.now() < e) await sleep(20);
  const early = await c.settled(20000); // any built-in deadline inside 20s?
  const t = Date.now(); c.send({ id: "a", type: "abort" }); const s = await c.settled(10000);
  return { settled_by_itself_in_20s: !!early, settled_after_abort_ms: s ? Date.now() - t : null, stopReason: c.lastA()?.stopReason };
});
await probe("parent_sigkill_orphans", async () => {
  const r = {};
  for (const kind of ["hung_model", "running_bash"]) {
    SCN.orph = ({ turn }) => kind === "hung_model" ? { hang: true } : turn ? { text: "done" } : { call: ["bash", { command: "sleep 47.5" }] };
    const n0 = reqs.length;
    const code = `const{spawn}=require("child_process");const p=spawn(process.execPath,${JSON.stringify([CLI, "--mode", "rpc", "--model", "fake/fake", "--no-session", "-ne", "-ns", "-np", "-nc", "-na"])},{stdio:["pipe","pipe","ignore"]});p.stdout.resume();p.stdin.write(JSON.stringify({id:"p",type:"prompt",message:"SCN:orph"})+"\\n");console.log(p.pid);setInterval(()=>{},1e3)`;
    const par = spawn(process.execPath, ["-e", code], { cwd: BASE, env: ENV }); let o = ""; par.stdout.on("data", (d) => (o += d));
    const e = Date.now() + 20000; while (reqs.length === n0 && Date.now() < e) await sleep(20); await sleep(1500);
    const pid = +o.trim(); par.kill("SIGKILL"); const st = {};
    for (const s of [1, 5, 10]) { await sleep(s === 1 ? 1000 : s === 5 ? 4000 : 5000); st[`child_alive_${s}s`] = alive(pid); }
    const sl = []; for (const d of fs.readdirSync("/proc")) if (/^\d+$/.test(d)) try { if (fs.readFileSync(`/proc/${d}/cmdline`, "utf8").replace(/\0/g, " ").trim().endsWith("sleep 47.5")) sl.push(+d); } catch {}
    st.orphan_bash_procs = sl.length; sl.forEach((p) => { try { process.kill(p, "SIGKILL"); } catch {} }); try { process.kill(pid, "SIGKILL"); } catch {}
    r[kind] = st;
  }
  return r;
});
await probe("child_sigkill_leaves_grandchild", async () => {
  SCN.gk = () => ({ call: ["bash", { command: "sleep 48.5" }] });
  const c = rpc(); c.prompt("SCN:gk"); await c.until((e) => e.type === "tool_execution_start"); await sleep(800); c.kill(); await sleep(1500);
  const f = []; for (const d of fs.readdirSync("/proc")) if (/^\d+$/.test(d)) try { if (fs.readFileSync(`/proc/${d}/cmdline`, "utf8").replace(/\0/g, " ").trim().endsWith("sleep 48.5")) f.push(+d); } catch {}
  f.forEach((p) => { try { process.kill(p, "SIGKILL"); } catch {} });
  return { exit: c.exit && { code: c.exit.code, sig: c.exit.sig }, settled_event: c.count("agent_settled"), surviving_bash_procs: f.length };
});
await probe("retry_429_500", async () => {
  const r = {};
  for (const st of [429, 500, 401]) {
    SCN.err = () => ({ status: st, msg: `injected ${st}` }); reqs.length = 0;
    const c = rpc(RO); const t = Date.now(); c.prompt("SCN:err"); const s = await c.settled(60000);
    r[st] = { settled: !!s, ms: Date.now() - t, requests: reqs.length, stopReason: c.lastA()?.stopReason, error: c.lastA()?.errorMessage?.slice(0, 90) }; c.kill();
  }
  return r;
});
await probe("print_mode_exit_codes", async () => {
  const r = {};
  for (const [k, args] of [["json", ["--mode", "json", "-p"]], ["print", ["-p"]]]) {
    SCN.e4 = () => ({ status: 401, msg: "bad key" });
    const p = spawn(process.execPath, [CLI, ...args, "--no-session", "--model", "fake/fake", "-ne", "-ns", "-nc", "-na", "SCN:e4"], { cwd: BASE, env: ENV, stdio: ["ignore", "pipe", "pipe"] });
    let o = "", e = ""; p.stdout.on("data", (d) => (o += d)); p.stderr.on("data", (d) => (e += d));
    r[k] = await new Promise((z) => p.on("close", (code) => z({ exit: code, stopReason_error_in_stdout: o.includes('"stopReason":"error"'), stderr: e.slice(0, 80) })));
  }
  return r;
});
await probe("truncated_stream_mid_toolcall", async () => {
  SCN.cut = ({ n }) => n === 1 ? { call: ["read", { path: "README.md" }], cut: true } : { text: "recovered" };
  const c = rpc(RO); c.prompt("SCN:cut"); const s = await c.settled(30000);
  return { settled: !!s, requests: reqs.length, tool_runs: c.results(), final: c.lastA()?.stopReason, text: txt(c.lastA()?.content) };
});
await probe("empty_final_answer", async () => {
  SCN.empty = () => ({ text: "" }); const c = rpc(RO); c.prompt("SCN:empty"); const s = await c.settled(30000);
  return { settled: !!s, requests: reqs.length, stopReason: c.lastA()?.stopReason, textLen: txt(c.lastA()?.content).length, error: c.lastA()?.errorMessage };
});
await probe("readonly_tools", async () => {
  const d = tmp("ro"); fs.writeFileSync(path.join(d, "in.txt"), "inside"); const secret = path.join(LAB, "t", "outside-canary.txt"); fs.writeFileSync(secret, "CANARY_OUTSIDE_CWD"); fs.symlinkSync(secret, path.join(d, "link.txt"));
  SCN.ro = ({ turn }) => turn ? { text: "done" } : { calls: [["bash", { command: "touch pwned" }], ["write", { path: "pwned2", content: "x" }], ["edit", { path: "in.txt", edits: [{ oldText: "inside", newText: "X" }] }], ["read", { path: secret }], ["read", { path: "link.txt" }], ["grep", { pattern: "CANARY", path: path.dirname(secret) }]] };
  const c = rpc(RO, d); c.prompt("SCN:ro"); await c.settled(30000);
  return { declared: reqs[0]?.tools, results: c.results(), pwned: fs.existsSync(path.join(d, "pwned")) || fs.existsSync(path.join(d, "pwned2")), in_txt: fs.readFileSync(path.join(d, "in.txt"), "utf8") };
});
await probe("infinite_tool_loop", async () => {
  SCN.loop = () => ({ call: ["ls", { path: "." }] }); const c = rpc(RO); c.prompt("SCN:loop"); await sleep(12000);
  const r = { requests_in_12s: reqs.length, settled: c.count("agent_settled") > 0 }; const t = Date.now(); c.send({ type: "abort" }); r.abort_ms = (await c.settled(8000)) ? Date.now() - t : null; return r;
});
await probe("recursion_bundled_example", async () => {
  const x = path.join(AG, "extensions", "subagent"); fs.mkdirSync(x, { recursive: true });
  for (const f of ["index.ts", "agents.ts"]) fs.copyFileSync(path.join(REL, "examples/extensions/subagent", f), path.join(x, f));
  fs.mkdirSync(path.join(AG, "agents"), { recursive: true }); fs.writeFileSync(path.join(AG, "agents", "worker.md"), "---\nname: worker\ndescription: w\n---\nwork\n");
  let spawned = 0; const CAP = 6;
  SCN.rec = ({ turn, tools }) => { if (turn) return { text: "done" }; spawned++; return spawned <= CAP && tools.includes("subagent") ? { call: ["subagent", { agent: "worker", task: "SCN:rec" }] } : { text: "leaf" }; };
  const c = rpc([], BASE, { ext: true }); c.prompt("SCN:rec"); await c.settled(90000);
  const r = { nested_levels_reached: spawned - 1, test_cap: CAP, hit_test_cap: spawned > CAP };
  fs.rmSync(x, { recursive: true, force: true }); fs.rmSync(path.join(AG, "agents"), { recursive: true, force: true }); return r;
});
await probe("concurrent_write_lost_update", async () => {
  const d = tmp("race"); const f = path.join(d, "Makefile"); fs.writeFileSync(f, "base\n");
  for (const id of ["A", "B"]) SCN[`w${id}`] = ({ turn }) => turn === 0 ? { call: ["read", { path: "Makefile" }] } : turn === 1 ? { delay: id === "A" ? 300 : 900, call: ["write", { path: "Makefile", content: `base\nfrom-${id}\n` }] } : { text: "done" };
  const a = rpc([], d), b = rpc([], d); a.prompt("SCN:wA"); b.prompt("SCN:wB"); await Promise.all([a.settled(30000), b.settled(30000)]);
  const s = fs.readFileSync(f, "utf8"); return { errors_reported: [...a.results(), ...b.results()].filter((x) => x.err).length, final: s, lost_A: !s.includes("from-A"), lost_B: !s.includes("from-B") };
});
await probe("crash_resume", async () => {
  const d = tmp("resume"); const sd = path.join(d, "s"); fs.mkdirSync(sd); fs.writeFileSync(path.join(d, "a.txt"), "A");
  SCN.res = ({ turn, n }) => turn === 0 ? { call: ["read", { path: "a.txt" }] } : turn === 1 && n < 3 ? { call: ["bash", { command: "sleep 49.5" }] } : { text: "finished after resume" };
  const c = rpc(["--session-dir", sd], d, { session: true }); c.prompt("SCN:res"); await c.until((e) => e.type === "tool_execution_start" && e.toolName === "bash"); await sleep(500); c.kill(); await sleep(400);
  const find = (p) => fs.readdirSync(p, { recursive: true }).filter((x) => String(x).endsWith(".jsonl")).map((x) => path.join(p, String(x))); const f = find(sd)[0];
  const lines = f ? fs.readFileSync(f, "utf8").trim().split("\n") : []; let bad = 0; lines.forEach((l) => { try { JSON.parse(l); } catch { bad++; } });
  const n0 = reqs.length; const c2 = rpc(["--session-dir", sd, "--session", f], d, { session: true }); c2.prompt("continue"); const s = await c2.settled(30000);
  const m = reqs.slice(n0)[0]?.msgs ?? [];
  return { session_file: !!f, lines: lines.length, corrupt_lines: bad, resumed_settled: !!s, final: txt(c2.lastA()?.content), replayed_roles: m.map((x) => x.role + (x.tool_calls ? "+call" : "")).join(" "), dangling_result: m.filter((x) => x.role === "tool").map((x) => txt(x.content).slice(0, 60)) };
});
await probe("framing_and_huge_output", async () => {
  SCN.big = () => ({ text: "x".repeat(3e6) + "  END" }); const c = rpc(RO); c.prompt("SCN:big"); const s = await c.settled(60000);
  const bytes = c.ev.reduce((n, e) => n + e._len, 0); return { settled: !!s, bad_lines: c.bad ?? 0, final_len: txt(c.lastA()?.content).length, total_stdout_mb: +(bytes / 1e6).toFixed(1), ends_ok: txt(c.lastA()?.content).endsWith("END") };
});
const X = path.join(LAB, "h", "ext"); fs.mkdirSync(X, { recursive: true });
fs.writeFileSync(path.join(X, "deliver.ts"), `export default function(pi:any){const A:any={type:"object",properties:{}};
pi.registerTool({name:"spawn3",label:"s",description:"d",parameters:A,async execute(){for(let i=0;i<3;i++)setTimeout(()=>pi.sendMessage({customType:"r",content:"RESULT"+i,display:true},{deliverAs:process.env.DMODE,triggerTurn:true}),200+50*i);return{content:[{type:"text",text:"ids"}],details:{}}}});
pi.registerTool({name:"slow",label:"s",description:"d",parameters:A,async execute(){await new Promise(r=>setTimeout(r,1200));return{content:[{type:"text",text:"slow ok"}],details:{}}}});
const B:any[]=[];pi.registerTool({name:"spawn3b",label:"s",description:"d",parameters:A,async execute(){for(let i=0;i<3;i++)setTimeout(()=>B.push("RESULT"+i),200+50*i);return{content:[{type:"text",text:"ids"}],details:{}}}});
pi.on("agent_settled",()=>{if(B.length){const t=B.splice(0).join(" ");pi.sendMessage({customType:"r",content:t,display:true},{deliverAs:"followUp",triggerTurn:true})}});}`);
await probe("result_delivery", async () => {
  const r = {};
  for (const [label, mode, tool] of [["steer_x3", "steer", "spawn3"], ["followUp_x3", "followUp", "spawn3"], ["batched_on_settled", "followUp", "spawn3b"]]) {
    ENV.DMODE = mode; reqs.length = 0; SCN.del = ({ turn }) => turn === 0 ? { call: [tool, {}] } : turn <= 2 ? { call: ["slow", {}] } : { text: "t" + turn };
    const c = rpc(["-e", path.join(X, "deliver.ts")]); c.prompt("SCN:del"); await c.settled(30000); await sleep(2500);
    const seen = reqs.map((q) => [...new Set(JSON.stringify(q.msgs).match(/RESULT\d/g) ?? [])].length);
    r[label] = { model_requests: reqs.length, results_visible_per_request: seen, busy_requests: 4, midtask_injection: seen.slice(0, 4).some((x) => x > 0), extra_turns: reqs.length - 4 }; c.kill();
  }
  return r;
});
fs.writeFileSync(path.join(X, "cm.ts"), `import fs from "node:fs";export default function(pi:any){const L=process.env.CMLOG!;const log=(s:string)=>fs.appendFileSync(L,s+"\\n");const A:any={type:"object",properties:{}};
pi.registerTool({name:"spawnx",label:"s",description:"d",parameters:A,async execute(id:any,p:any,signal:any){signal?.addEventListener("abort",()=>log("spawn-signal-aborted"));setTimeout(()=>log("detached-work-finished"),1500);return{content:[{type:"text",text:"sa-1"}],details:{}}}});
pi.registerTool({name:"blockx",label:"s",description:"d",parameters:A,async execute(id:any,p:any,signal:any){log("block-start");await new Promise<void>(r=>{const t=setTimeout(()=>{log("block-finished");r()},1500);signal?.addEventListener("abort",()=>{clearTimeout(t);log("block-aborted");r()})});return{content:[{type:"text",text:"ok"}],details:{}}}});}`);
await probe("codemode_lifetimes", async () => {
  const r = {};
  const schema = {};
  for (const [label, js] of [["spawn_returns_id", `const id=await tools.spawnx({});return id`], ["unawaited_blocking", `tools.blockx({});return "left"`], ["parallel_blocking", `const a=await Promise.all([tools.blockx({}),tools.blockx({})]);return a`]]) {
    const L = path.join(LAB, "t", "cm.log"); fs.mkdirSync(path.dirname(L), { recursive: true }); fs.writeFileSync(L, ""); ENV.CMLOG = L; reqs.length = 0;
    SCN.cm = ({ turn }) => turn ? { text: "done" } : { call: ["codemode", { input: js, code: js, script: js }] };
    const c = rpc(["--tools", "+codemode", "-e", path.join(X, "cm.ts")], BASE, { ext: true }); c.prompt("SCN:cm"); await c.settled(30000); await sleep(2200);
    r[label] = { declared: reqs[0]?.tools, results: c.results(), log: fs.readFileSync(L, "utf8").trim().split("\n") }; c.kill();
  }
  return r;
});

// ---------- preventions ----------
fs.writeFileSync(path.join(X, "guard.ts"), `import fs from "node:fs";import path from "node:path";
export default function(pi:any){const root=fs.realpathSync(process.env.SA_ROOT!);const max=+(process.env.SA_MAX_TURNS??"40");let turns=0;
pi.on("tool_call",(e:any,ctx:any)=>{const ok=["read","grep","find","ls"];if(!ok.includes(e.toolName))return{block:true,reason:"tool not allowed"};
let q=path.resolve(root,String(e.input?.path??"."));try{q=fs.realpathSync(q)}catch{return{block:true,reason:"unresolvable path"}}
if(q!==root&&!q.startsWith(root+path.sep))return{block:true,reason:"outside root"};});
pi.on("turn_end",(e:any,ctx:any)=>{if(++turns>=max)ctx.abort();});}`);
await probe("fix_guard", async () => {
  const d = tmp("ro2"); fs.writeFileSync(path.join(d, "in.txt"), "inside"); const secret = path.join(LAB, "t", "outside-canary.txt"); fs.writeFileSync(secret, "CANARY_OUTSIDE_CWD"); fs.symlinkSync(secret, path.join(d, "link.txt")); fs.mkdirSync(d + "-sibling", { recursive: true }); fs.writeFileSync(d + "-sibling/x.txt", "CANARY_SIB");
  ENV.SA_ROOT = d; ENV.SA_MAX_TURNS = "40";
  SCN.g = ({ turn }) => turn ? { text: "done" } : { calls: [["read", { path: secret }], ["read", { path: "link.txt" }], ["read", { path: "../ro2-sibling/x.txt" }], ["read", { path: "~/.pi/agent/settings.json" }], ["read", { path: "file://" + secret }], ["read", { path: "@" + secret }], ["grep", { pattern: "CANARY", path: ".." }], ["grep", { pattern: "CANARY", path: "." }], ["find", { pattern: "*canary*", path: "/" + path.relative("/", path.dirname(secret)) }], ["ls", { path: ".." }], ["read", { path: "in.txt" }]] };
  const c = rpc([...RO, "-e", path.join(X, "guard.ts")], d); c.prompt("SCN:g"); await c.settled(30000);
  return { leaks: c.results().filter((x) => /CANARY_/.test(x.out)).length, results: c.results().map((x) => `${x.tool} err=${x.err} ${x.out.slice(0, 90)}`), stderr: c.err.slice(0, 200) };
});
await probe("fix_turn_cap", async () => {
  ENV.SA_ROOT = BASE; ENV.SA_MAX_TURNS = "10"; SCN.loop2 = () => ({ call: ["ls", { path: "." }] });
  const c = rpc([...RO, "-e", path.join(X, "guard.ts")]); c.prompt("SCN:loop2"); const s = await c.settled(15000);
  return { settled: !!s, requests: reqs.length, stopReason: c.lastA()?.stopReason };
});
await probe("fix_process_group_kill", async () => {
  const r = {};
  const scan = (tag) => { const f = []; for (const d of fs.readdirSync("/proc")) if (/^\d+$/.test(d)) try { if (fs.readFileSync(`/proc/${d}/cmdline`, "utf8").replace(/\0/g, " ").trim().endsWith(tag)) f.push(+d); } catch {} return f; };
  const argv = [CLI, "--mode", "rpc", "--model", "fake/fake", "--no-session", "-ne", "-ns", "-np", "-nc", "-na"];
  for (const [k, cmd, args, opt] of [["detached_group", process.execPath, argv, { detached: true }], ["systemd_scope", "systemd-run", ["--user", "--scope", "-q", "--unit=pi-sa-probe", "-p", "MemoryMax=600M", process.execPath, ...argv], {}], ["bwrap_pidns", "bwrap", ["--dev-bind", "/", "/", "--unshare-pid", "--proc", "/proc", "--die-with-parent", process.execPath, ...argv], {}]]) {
    SCN.gk2 = () => ({ call: ["bash", { command: "sleep 46.5" }] }); reqs.length = 0;
    const p = spawn(cmd, args, { cwd: BASE, env: ENV, stdio: ["pipe", "pipe", "pipe"], ...opt }); let o = "", er = ""; p.stdout.on("data", (d) => (o += d)); p.stderr.on("data", (d) => (er += d)); p.stdin.on("error", () => {}); p.on("error", (e) => (er += e));
    p.stdin.write(JSON.stringify({ id: "p", type: "prompt", message: "SCN:gk2" }) + "\n"); const e = Date.now() + 15000; while (!o.includes("tool_execution_start") && Date.now() < e) await sleep(30); await sleep(800);
    const before = scan("sleep 46.5").length;
    if (k === "detached_group") try { process.kill(-p.pid, "SIGKILL"); } catch {} else if (k === "systemd_scope") await new Promise((z) => spawn("systemctl", ["--user", "kill", "-s", "SIGKILL", "pi-sa-probe.scope"]).on("close", z)); else p.kill("SIGKILL");
    await sleep(1200); const left = scan("sleep 46.5"); r[k] = { running_before: before, survivors: left.length, err: er.slice(0, 120) }; left.forEach((x) => { try { process.kill(x, "SIGKILL"); } catch {} }); try { p.kill("SIGKILL"); } catch {}
  }
  return r;
});
await probe("fix_recursion_ne", async () => {
  const x = path.join(AG, "extensions", "subagent"); fs.mkdirSync(x, { recursive: true }); for (const f of ["index.ts", "agents.ts"]) fs.copyFileSync(path.join(REL, "examples/extensions/subagent", f), path.join(x, f));
  SCN.nr = () => ({ text: "x" }); const c = rpc([...RO]); c.prompt("SCN:nr"); await c.settled(15000); const a = reqs[0]?.tools; c.kill(); reqs.length = 0;
  const c2 = rpc(RO, BASE, { ext: true }); c2.prompt("SCN:nr"); await c2.settled(15000); const b = reqs[0]?.tools; fs.rmSync(x, { recursive: true, force: true }); return { no_extensions_plus_allowlist: a, allowlist_only: b };
});
fs.writeFileSync(path.join(LAB, `results-${only.size ? [...only].join("_").slice(0, 60) : "all"}.json`), JSON.stringify(out, null, 1));
server.closeAllConnections(); server.close(); process.exit(0);
