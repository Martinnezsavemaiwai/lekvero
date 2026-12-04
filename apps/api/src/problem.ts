/** RFC 9457 problem details. */
export const PROBLEM_TYPES = {
  'not-found': { status: 404, title: 'Not found' },
  'invalid-request': { status: 400, title: 'Invalid request' },
  'rate-limited': { status: 429, title: 'Too many requests' },
  unavailable: { status: 503, title: 'Service unavailable' },
  internal: { status: 500, title: 'Internal error' },
} as const;
export type ProblemCode = keyof typeof PROBLEM_TYPES;

export class ProblemError extends Error {
  constructor(
    readonly code: ProblemCode,
    readonly detail?: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(detail ?? PROBLEM_TYPES[code].title);
  }
  get status(): number {
    return PROBLEM_TYPES[this.code].status;
  }
}

export function problemBody(code: ProblemCode, instance: string, detail?: string) {
  return {
    type: `urn:lekvero:problem:${code}`,
    title: PROBLEM_TYPES[code].title,
    status: PROBLEM_TYPES[code].status,
    ...(detail ? { detail } : {}),
    instance,
  };
}

/** Errors are cacheable only briefly (a draw can be published a minute later). */
export function problemCacheControl(code: ProblemCode): string {
  switch (code) {
    case 'not-found':
      return 'public, max-age=0, s-maxage=60';
    case 'invalid-request':
      return 'public, max-age=0, s-maxage=3600';
    default:
      return 'no-store';
  }
}
