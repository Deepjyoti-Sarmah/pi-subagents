import type { PrivateFile } from "../schema/child-config.ts";

export interface PrivateFiles {
  /** Writes a file only this user can open. Rejects, leaving nothing of its own, if the name is taken. */
  write(name: string, text: string): Promise<{ written: PrivateFile; remove(): Promise<void> }>;
}
