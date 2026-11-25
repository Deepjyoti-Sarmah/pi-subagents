// Which paths pi's tools open as they are given (pi 1.6.0, resolveToCwd).
import { Type, type Static } from "typebox";

/**
 * An absolute path pi would not rewrite: it makes plain spaces of Unicode ones. U+FFFD is refused too: it stands for
 * bytes that are not UTF-8, so the path would name something else than what was resolved.
 */
export const StablePath = Type.String({ pattern: "^/[^\\u00a0\\u2000-\\u200a\\u202f\\u205f\\u3000\\ufffd]*$" });
export type StablePath = Static<typeof StablePath>;
