import type { PrivateFile } from "../schema/child-config.ts";
import type { PrivateFileRemovalFailure } from "../schema/run-facts.ts";

export interface OwnPrivateFile {
  /** Writes a file only this user can open. Rejects if the name is taken. */
  write(text: string): Promise<PrivateFile>;
  /** Removes what `write` made, even by half, and nothing else. Says why it is not removed, or null if it is. Never rejects. */
  remove(): Promise<PrivateFileRemovalFailure | null>;
}

export interface PrivateFiles {
  /** Writes nothing yet. */
  prepare(name: string): OwnPrivateFile;
}
