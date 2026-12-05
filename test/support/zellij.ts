// A private zellij server: its own socket dir, HOME, XDG_RUNTIME_DIR and TMPDIR in a temp directory. It never sees the
// user's zellij: every call gets a clean environment that names the private socket dir, and the dir is checked before
// the first call (ticket 16, "zellij isolation proof"). A tab is only made while a client is attached, so a python pty
// (160x40) stands in for the user's terminal.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { until } from "./lab.ts";

/** Where the user's own zellij keeps its sockets. No test may reach them. */
const USER_SOCKETS = ["/run/user/1000/zellij", "/tmp/zellij-1000"];
const CALL_MS = 10_000;
const SESSION = "parent";
/** Where zellij is installed on the owner's machine; PATH is searched after it. */
const ZELLIJ_DIRS = [path.join(os.homedir(), ".local", "bin")];

const Pane = Type.Object({
  id: Type.Number(), is_plugin: Type.Boolean(), title: Type.String(), exited: Type.Boolean(),
  tab_id: Type.Number(), tab_name: Type.String(),
});

/** Attaches `zellij attach <session>` to a 160x40 pty, drains its output, and ends when its stdin closes. */
const PTY_CLIENT = [
  "import os, pty, sys, select, fcntl, termios, struct",
  "pid, fd = pty.fork()",
  "if pid == 0: os.execvp('zellij', ['zellij', 'attach', sys.argv[1]])",
  "fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 160, 0, 0))",
  "while True:",
  "  r, _, _ = select.select([fd, 0], [], [])",
  "  if 0 in r and not os.read(0, 1024): break",
  "  if fd in r:",
  "    try: os.read(fd, 65536)",
  "    except OSError: break",
].join("\n");

export interface ZellijPane { id: string; title: string; exited: boolean; tab: string }

export interface PrivateZellij {
  socketDir: string;
  /** What a parent running inside this session sees: what detection is given instead of process.env. */
  environment: Record<string, string>;
  zellij(...args: string[]): string;
  /** Every terminal pane of the session (plugins left out), ids as `terminal_<n>`. */
  panes(): ZellijPane[];
}

export function startPrivateZellij(t: TestContext): Promise<PrivateZellij> {
  fs.mkdirSync("/tmp/claude-1000", { recursive: true });
  const dir = fs.mkdtempSync("/tmp/claude-1000/zj");
  const home = path.join(dir, "h");
  const socketDir = path.join(dir, "sock");
  const tmp = path.join(dir, "tmp");
  for (const made of [path.join(home, ".config", "zellij"), socketDir, tmp]) fs.mkdirSync(made, { recursive: true });
  // Without these the first-run welcome plugin holds the session and actions wait behind it.
  fs.writeFileSync(path.join(home, ".config", "zellij", "config.kdl"), "show_startup_tips false\nshow_release_notes false\n");
  if (USER_SOCKETS.some((user) => socketDir === user || socketDir.startsWith(`${user}/`))) throw new Error(`refusing the user's zellij: ${socketDir}`);
  const PATH = [...ZELLIJ_DIRS, process.env.PATH ?? "/usr/bin:/bin"].join(":");
  // TMPDIR too: without it zellij logs into the shared /tmp/zellij-<uid>.
  const clean = { PATH, HOME: home, XDG_RUNTIME_DIR: dir, ZELLIJ_SOCKET_DIR: socketDir, TMPDIR: tmp, TERM: "xterm-256color" };
  const zellij = (...args: string[]): string =>
    execFileSync("zellij", args, { env: clean, encoding: "utf8", timeout: CALL_MS, killSignal: "SIGKILL" });
  zellij("attach", "--create-background", SESSION);
  const client = spawn("python3", ["-I", "-c", PTY_CLIENT, SESSION], { env: clean, stdio: ["pipe", "ignore", "ignore"] });
  t.after(async () => {
    try { zellij("kill-session", SESSION); } catch { /* already gone */ }
    if (client.exitCode === null && client.pid !== undefined) client.kill("SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const panes = (): ZellijPane[] => {
    const rows: unknown = JSON.parse(zellij("-s", SESSION, "action", "list-panes", "--json", "--all"));
    return Value.Parse(Type.Array(Pane), rows).filter((row) => !row.is_plugin)
      .map((row) => ({ id: `terminal_${row.id}`, title: row.title, exited: row.exited, tab: row.tab_name }));
  };
  const attached = () => {
    try { return zellij("-s", SESSION, "action", "list-clients").split("\n").filter(Boolean).length > 1; } catch { return false; }
  };
  return until(attached,
    "a client to attach to the private zellij", CALL_MS).then(() => ({
    socketDir, zellij, panes,
    environment: { ZELLIJ: "0", ZELLIJ_SESSION_NAME: SESSION, ZELLIJ_SOCKET_DIR: socketDir, TMPDIR: tmp, PATH, HOME: home },
  }));
}
