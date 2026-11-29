export interface Exit {
  code: number | null;
  signal: string | null;
}

export interface StartedProcess {
  readonly pid: number;
  /** Once it is gone. What it wrote may not have been read yet. */
  readonly exited: Promise<Exit>;
  /** Once it is gone and what it wrote was read. A descendant that holds its pipes open delays this only briefly. */
  readonly ended: Promise<Exit>;
  write(text: string): void;
  endInput(): void;
  /** Kills it, and the group it leads if it was started with one. */
  kill(): void;
}

export type ProcessStart = { kind: "started"; process: StartedProcess } | { kind: "unstartable"; reason: string };

/** Starts a process. Whatever is wrong with it, or with the system, is an outcome: this neither throws nor rejects. */
export type StartProcess = (options: {
  command: readonly string[];
  directory: string;
  env: Readonly<Record<string, string>>;
  input: "pipe" | "none";
  /** Optional directory descriptor exposed as fd 3 to a sandbox launcher. */
  rootDirectoryFd?: number;
  /** Whether it leads a process group of its own. */
  group: "own" | "ours";
  onOutput(data: Uint8Array): void;
  onErrors(data: Uint8Array): void;
}) => Promise<ProcessStart>;
