import { Type } from "typebox";

/** A Node system error, for telling ENOENT from the rest. */
export const SystemError = Type.Object({ code: Type.String() });
