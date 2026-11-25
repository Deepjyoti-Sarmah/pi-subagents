/** An expected reason to say no, as opposed to a fault in the tool. */
export class Refusal extends Error {}

export function requireOption(value: string | undefined, name: string): string {
  if (value === undefined || value.trim() === "") throw new Refusal(`--${name} is required`);
  return value;
}
