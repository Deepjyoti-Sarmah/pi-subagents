/** The machine's memory, in bytes (ticket 17). undefined when it cannot be read. */
export interface Memory {
  read(): { totalBytes: number; availableBytes: number } | undefined;
}
