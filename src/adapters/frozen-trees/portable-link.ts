// What a symbolic link means, in words that mean the same in a copy of its root.
import * as fs from "node:fs/promises";
import path from "node:path";
import { readLink } from "./read-link.ts";

const MAX_LINKS = 40; // as Linux: more is a loop

/** The text for the copy of the link at `relative` in `root`. Throws if the copy would lead back into the live root. */
export async function portableLink(root: string, relative: string, text: string): Promise<string> {
  const directory = path.dirname(path.join(root, relative));
  const walk = { root, links: 0, stayedInside: true };
  const target = await follow(walk, directory, text);
  if (target === null) return path.basename(relative); // a loop stays one
  if (walk.stayedInside) return text;
  if (isInside(root, target)) return path.relative(directory, target) || ".";
  if (isInside(target, root)) throw new Error(`the link ${relative} leads to ${target}, which holds the root`);
  return target;
}

interface Walk {
  root: string;
  links: number;
  /** No absolute link was used, and the root was never left. */
  stayedInside: boolean;
}

/** Follows every link on the way, one name at a time. Names that do not exist are kept. Null: a loop. */
async function follow(walk: Walk, from: string, text: string): Promise<string | null> {
  let at = path.isAbsolute(text) ? "/" : from;
  if (path.isAbsolute(text)) walk.stayedInside = false;
  for (const name of text.split("/")) {
    if (name === "" || name === ".") continue;
    const next = path.join(at, name);
    const link = name === ".." ? null : await linkText(next);
    if (link !== null && ++walk.links > MAX_LINKS) return null;
    const reached = link === null ? next : await follow(walk, at, link);
    if (reached === null) return null;
    at = reached;
    if (!isInside(walk.root, at)) walk.stayedInside = false;
  }
  return at;
}

async function linkText(file: string): Promise<string | null> {
  const isLink = await fs.lstat(file).then((stat) => stat.isSymbolicLink(), () => false);
  return isLink ? readLink(file) : null;
}

const isInside = (directory: string, file: string): boolean =>
  file === directory || file.startsWith(directory === "/" ? "/" : directory + path.sep);
