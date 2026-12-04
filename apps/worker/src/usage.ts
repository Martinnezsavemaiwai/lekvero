/** A command-line mistake: the CLI prints the message and the usage text, exit code 2. */
export class UsageError extends Error {}

export function id(arg: string | undefined, what = 'result-set id'): number {
  if (!arg || !/^[0-9]+$/.test(arg)) throw new UsageError(`Expected a numeric ${what}.`);
  return Number(arg);
}
