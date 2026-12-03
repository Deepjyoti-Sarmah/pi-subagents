// A private herdr core (`hc`) in a short temp runtime directory, with a temp HOME. It never sees the user's herdr: every
// call gets a clean environment (no inherited HC_TERMINAL_SOCKET, HC_TERMINAL_ID or HC_SCOPE) that names the private
// socket, and the socket is checked before the first call (ticket 15, "herdr isolation proof").
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { Type } from "typebox";
import { Value } from "typebox/value";

/** The user's own herdr core. No test may reach it. */
const USER_CORE = "/run/user/1000/herdr-core";
/** Unix socket paths are capped at 107 bytes. */
const SOCKET_MAX = 107;
const CALL_MS = 10_000;
/** Where hc is installed on the owner's machine; PATH is searched first. */
const HC_DIRS = [path.join(os.homedir(), ".local", "bin")];

const Terminal = Type.Object({
  address: Type.String(), name: Type.String(), state: Type.String(),
  parent: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  labels: Type.Optional(Type.Record(Type.String(), Type.String())),
});
const Listing = Type.Object({ terminals: Type.Array(Type.Object({ address: Type.String() })) });

export interface HerdrTerminal {
  address: string;
  name: string;
  state: string;
  parent?: string;
  labels: Record<string, string>;
}

export interface PrivateHerdr {
  socket: string;
  /** What a parent running inside a terminal of this core sees: what detection is given instead of process.env. */
  environment: Record<string, string>;
  hc(...args: string[]): string;
  /** The addresses `hc ls --json <args>` lists. */
  addresses(...args: string[]): string[];
  /** Every terminal, finished ones too, with its labels. */
  terminals(): HerdrTerminal[];
  /** The screen and history of one terminal. */
  read(terminal: string): string;
}

export interface PrivateHerdrOptions {
  /** Whether hc may type notes into parent terminals. Default false, the backstop of the isolation proof. */
  notes?: boolean;
}

export function startPrivateHerdr(t: TestContext, options: PrivateHerdrOptions = {}): PrivateHerdr {
  fs.mkdirSync("/tmp/claude-1000", { recursive: true });
  const runtime = fs.mkdtempSync("/tmp/claude-1000/hc");
  const home = path.join(runtime, "h");
  fs.mkdirSync(path.join(home, ".config", "herdr-core"), { recursive: true });
  fs.writeFileSync(path.join(home, ".config", "herdr-core", "config.toml"), `notes = ${options.notes === true}\nnotes_quiet = 0\n`);
  const socket = path.join(runtime, "herdr-core", "default.sock");
  if (socket === USER_CORE || socket.startsWith(`${USER_CORE}/`)) throw new Error(`refusing the user's herdr core: ${socket}`);
  if (Buffer.byteLength(socket) > SOCKET_MAX) throw new Error(`socket path too long for a unix socket: ${socket}`);
  const PATH = [...HC_DIRS, process.env.PATH ?? "/usr/bin:/bin"].join(":");
  const clean = { PATH, HOME: home, XDG_RUNTIME_DIR: runtime, HC_SOCKET: socket };
  const hc = (...args: string[]): string =>
    execFileSync("hc", args, { env: clean, encoding: "utf8", timeout: CALL_MS, killSignal: "SIGKILL" });
  hc("server", "status", "--json");
  t.after(() => {
    try { hc("server", "stop", "--json"); } catch { /* already gone */ }
    fs.rmSync(runtime, { recursive: true, force: true });
  });
  /** The addresses `hc ls` prints for these arguments. */
  const addresses = (...args: string[]): string[] =>
    Value.Parse(Listing, JSON.parse(hc("ls", "--json", ...args))).terminals.map((row) => row.address);
  const terminals = (): HerdrTerminal[] => addresses("--all").map((address) => {
    const full = Value.Parse(Terminal, JSON.parse(hc("get", address, "--json")));
    return { address: full.address, name: full.name, state: full.state, labels: full.labels ?? {}, ...(full.parent ? { parent: full.parent } : {}) };
  });
  // The parent: a stand-in agent that reports itself idle (OSC 7501), so hc would type notes into it, then echoes them.
  const parent = Value.Parse(Terminal, JSON.parse(hc("run", "--bg", "--json", "--name", "parent", "--", "sh", "-c", "printf '\\033]7501;state=idle\\033\\\\'; exec cat")));
  return {
    socket, hc, terminals, addresses,
    read: (terminal) => hc("read", terminal),
    environment: { HC_TERMINAL_SOCKET: socket, HC_TERMINAL_ID: parent.address, PATH, HOME: home },
  };
}
