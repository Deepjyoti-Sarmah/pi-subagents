import { Type, type Static } from "typebox";

type Branded = string & { readonly __brand: "RunId" };
export const RunId = Type.Unsafe<Branded>(
  Type.String({ pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$" }),
);
export type RunId = Static<typeof RunId>;
