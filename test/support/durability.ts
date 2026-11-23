// Watches this process's own fsync calls. Nothing is faked: every call goes through to the kernel.
// What counts as durable is the length a file had when an fsync that later succeeded was issued.
import fs from "node:fs";
import { open } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

export interface Durability {
  /** The durable part of an append-only file. */
  text(file: string): string;
  /** Whether a directory was fsynced. */
  directory(dir: string): boolean;
  /** Called when an fsync is issued, before the data is known to be durable. */
  onSync(callback: (file: string) => void): void;
}

const durableLength = new Map<string, number>();
const callbacks = new Set<(file: string) => void>();

const pathOf = (fd: number): string => fs.readlinkSync(`/proc/self/fd/${fd}`);
const issued = (fd: number): (() => void) => {
  const file = pathOf(fd);
  const size = fs.fstatSync(fd).size;
  for (const callback of callbacks) callback(file);
  return () => void durableLength.set(file, Math.max(size, durableLength.get(file) ?? 0));
};

const handle = await open("/dev/null", "r");
const prototype = Object.getPrototypeOf(handle) as { sync(): Promise<void>; datasync(): Promise<void>; fd: number };
await handle.close();
for (const name of ["sync", "datasync"] as const) {
  const real = prototype[name];
  prototype[name] = async function (this: { fd: number }) {
    const done = issued(this.fd);
    await real.call(this);
    done();
  };
}
for (const name of ["fsyncSync", "fdatasyncSync"] as const) {
  const real = fs[name];
  fs[name] = (fd) => {
    const done = issued(fd);
    real(fd);
    done();
  };
}
for (const name of ["fsync", "fdatasync"] as const) {
  const real = fs[name];
  const watched = (fd: number, callback: fs.NoParamCallback) => {
    const done = issued(fd);
    real(fd, (error) => {
      if (!error) done();
      callback(error);
    });
  };
  Object.assign(fs, { [name]: watched });
}
syncBuiltinESMExports();

export const durability: Durability = {
  text: (file) => fs.readFileSync(file).subarray(0, durableLength.get(file) ?? 0).toString("utf8"),
  directory: (dir) => durableLength.has(dir),
  onSync: (callback) => void callbacks.add(callback),
};
