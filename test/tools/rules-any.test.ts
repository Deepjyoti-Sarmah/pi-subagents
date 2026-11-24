// An any inside a type of the language's harder kinds.
import { type Accepted, type Rejected, testProjects } from "../support/rules.ts";

/** ANY stands for a library's any, without the word and without an alias, whose name would itself be refused. */
const adapter = (text: string) => ({ "src/adapters/x/a.ts": `const k: unique symbol = Symbol("k");\nexport const key = k;\n${text.replaceAll("ANY", "ReturnType<typeof JSON.parse>")}` });

const rejected: Rejected[] = [
  ["an any in a symbol property", "no-any", adapter("export const f = (x: { [k]: ANY }): { [k]: number } => x;")],
  ["an any in a symbol-named method", "no-any", adapter("export const f = (x: { [k](): ANY }): { [k](): number } => x;")],
  ["an any in a well-known symbol's property", "no-any", adapter("export const f = (x: { [Symbol.toStringTag]: ANY }): { [Symbol.toStringTag]: string } => x;")],
  ["an any in a well-known symbol's method", "no-any", adapter("export const f = (x: { [Symbol.toPrimitive](h: string): ANY }): { [Symbol.toPrimitive](h: string): number } => x;")],
  ["an any in a property literally named like a symbol", "no-any", adapter("export const f = (x: { \"__@x\": ANY }): { \"__@x\": number } => x;")],
  ["an any in a property literally named like a symbol, given to a string index", "no-any", adapter("export const f = (x: { \"__@x\": ANY }): Record<string, number> => x;")],
  ["an any in a property that begins with underscores", "no-any", adapter("export const f = (x: { __a: ANY }): { __a: number } => x;")],
  ["an any in a symbol property given to a symbol index", "no-any", adapter("export const f = (x: { [k]: ANY }): { [s: symbol]: number } => x;")],
  ["an any in a symbol index given to an optional symbol property", "no-any", adapter("export const f = (x: { [s: symbol]: ANY }): { [k]?: number } => x;")],
  ["an any in a string index given to an optional property literally named like a symbol", "no-any", adapter("export const f = (x: { [s: string]: ANY }): { \"__@x\"?: number } => x;")],
  ["an any in a constraint's property", "no-any", adapter("export const f = <T extends { a: ANY }>(x: T): { a: number } => x;")],
  ["an any in a constraint that is an array", "no-any", adapter("export const f = <T extends ANY[]>(x: T): number[] => x;")],
  ["an any in a constraint that is a record", "no-any", adapter("export const f = <T extends Record<string, ANY>>(x: T): Record<string, number> => x;")],
  ["an any in a constraint of a constraint", "no-any", adapter("export const f = <T extends { a: ANY }, U extends T>(x: U): { a: number } => x;")],
  ["an any in a constraint inside a container", "no-any", adapter("export const f = <T extends { a: ANY }>(x: T[]): { a: number }[] => x;")],
  ["an any in an async generator given to an async iterable", "no-any", adapter("export const f = (x: AsyncGenerator<ANY>): AsyncIterable<number> => x;")],
  ["an any in an async generator's elements, given to an async iterable", "no-any", adapter("export const f = (x: AsyncGenerator<{ a: ANY }>): AsyncIterable<{ a: number }> => x;")],
  ["an any in an async iterable of its own", "no-any", adapter("export interface Stream { [Symbol.asyncIterator](): AsyncIterator<ANY> }\nexport const f = (x: Stream): AsyncIterable<number> => x;")],
  ["an any in a generator given to an iterator", "no-any", adapter("export const f = (x: Generator<ANY>): Iterator<number> => x;")],
  ["an any in a map's iterator given to an iterator", "no-any", adapter("export const f = (x: Map<string, ANY>): Iterator<number> => x.values();")],
  ["an any in an async generator given to an async iterator", "no-any", adapter("export const f = (x: AsyncGenerator<ANY>): AsyncIterator<number> => x;")],
  ["an any in a conditional type", "no-any", adapter("export const f = <T>(x: T extends string ? ANY : ANY): number => x;")],
  ["an any in a property of a conditional type", "no-any", adapter("export const f = <T>(x: T extends string ? { a: ANY } : { a: ANY; b: 1 }): { a: number } => x;")],
  ["an any in a template-literal index", "no-any", adapter("export const f = (x: { [k: `a${string}`]: ANY }): { [k: `a${string}`]: number } => x;")],
  ["an any in a template-literal index given to a narrower one", "no-any", adapter("export const f = (x: { [k: `a${string}`]: ANY }): { [k: `ab${string}`]: number } => x;")],
  ["an any in a property given to a template-literal index", "no-any", adapter("export const f = (x: { ab: ANY }): { [k: `a${string}`]: number } => x;")],
  ["an any in a template-literal index given to an optional property", "no-any", adapter("export const f = (x: { [k: `a${string}`]: ANY }): { ab?: number } => x;")],
  ["an any in a mapped type over a type parameter", "no-any", adapter("export const f = <K extends string>(x: { [P in K]: ANY }): { [P in K]: number } => x;")],
  ["an any in a mapped type over a type parameter's keys", "no-any", adapter("export const f = <T>(x: { [P in keyof T]: ANY }): { [P in keyof T]: number } => x;")],
  ["an any in a record of a type parameter", "no-any", adapter("export const f = <K extends string>(x: Record<K, ANY>): Record<K, number> => x;")],
  ["an any in a partial record of a type parameter", "no-any", adapter("export const f = <K extends string>(x: Partial<Record<K, ANY>>): Partial<Record<K, number>> => x;")],
  ["an any in a library's type, in a type of this project", "no-any", adapter("export const f = (x: PropertyDescriptor): { value?: number } => x;")],
  ["a loop over any elements, each named", "no-any", adapter("const keep: unknown[] = [];\nexport const f = (x: unknown): void => { if (Array.isArray(x)) for (const item of x) keep.push(item); };")],
];

const accepted: Accepted[] = [
  ["a symbol property beside an any symbol index", adapter("const source = (x: string): { [k]: number; [s: symbol]: unknown } => ({ [k]: x.length });\nexport const f = (x: string): { [k]: number } => source(x);")],
  ["a symbol property beside an any index", adapter("export const f = (x: { [k]: number; [s: symbol]: ANY }): { [k]: number } => x;")],
  ["a property beside an any symbol index", adapter("export const f = (x: { a: number; [s: symbol]: ANY }): { a?: number; b?: number } => x;")],
  ["a property literally named like a symbol, beside an any symbol index", adapter("export const f = (x: { \"__@x\"?: number; [s: symbol]: ANY }): { \"__@x\"?: number; \"__@y\"?: number } => x;")],
  ["a method literally named like an iterator's", adapter("export const f = (x: { a: 1; \"__@iterator@1\"(): ANY[] }): { a: 1; \"__@iterator@1\"(): unknown } => x;")],
  ["type parameters given to themselves and to their constraint", adapter("export const f = <T extends { a: number }>(x: T): { a: number } => x;\nexport const g = <T extends Record<string, unknown>>(x: T): Record<string, unknown> => x;\nexport const h = <T extends ANY[]>(x: T): T => x;\nexport const i = <T>(x: T): T[] => [x];")],
  ["constraints of unknown", adapter("export const f = <T extends { a: ANY }>(x: T): { a: unknown } => x;\nexport const g = <T extends ANY[]>(x: T): readonly unknown[] => x;")],
  ["typed iterators", adapter("export function* g(): Generator<number> { yield 1; }\nexport async function* h(): AsyncGenerator<string> { yield \"a\"; }\nexport const a: Iterator<number> = g();\nexport const b: AsyncIterable<string> = h();\nexport const c: AsyncIterator<string> = h();\nexport const d: Iterable<number> = new Map([[1, 2]]).values();\nexport const e = (x: AsyncGenerator<ANY>): AsyncIterable<unknown> => x;")],
  ["mapped types over a type parameter", adapter("export const f = <T extends object>(x: T): { [K in keyof T]: T[K] } => ({ ...x });\nexport const g = <K extends string>(x: Record<K, number>): Record<K, number> => x;\nexport const h = <T>(x: Partial<T>): Partial<T> => x;\nexport const i = <K extends string>(x: Record<K, ANY>): Record<K, unknown> => x;")],
  ["conditional types", adapter("export const f = <T>(x: T extends string ? number : string): number | string => x;\nexport const g = <T>(x: Extract<T, string>): string => x;")],
  ["a method that takes less than the interface gives", adapter("interface Handler { on(n: number): void }\nexport const f = (x: { on(n: 1 | 2): void }): Handler | string => x;")],
  ["an array of any given for its length", adapter("interface Sized<T> { length: number; tag?: T }\nexport const f = (x: unknown): Sized<string> => Array.isArray(x) ? x : { length: 0 };")],
  ["a promise of any given for its name", adapter("import { Readable } from \"node:stream\";\nexport const f = (x: Readable): { readonly [Symbol.toStringTag]: string } => x.find(() => true);")],
  ["an any given to a constructor that takes any", adapter("export const f = (): unknown => new String(JSON.parse(\"1\"));")],
  ["a library module imported by name at run time", adapter("export const f = (): Promise<typeof import(\"node:fs\")> => import(\"node:fs\");")],
];

testProjects(rejected, accepted);
