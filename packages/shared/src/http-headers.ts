/**
 * Response headers worth keeping for provenance. Everything else (cookies, auth
 * headers, WAF/session tokens) is dropped. Single source of truth for the GLO
 * client and the database layer.
 */
export const ALLOWED_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  'date',
  'content-type',
  'content-length',
  'cache-control',
  'etag',
  'last-modified',
  'expires',
  'age',
  'x-cache',
]);

/** Lower-cases names and keeps only allow-listed headers; reports what was dropped. */
export function filterResponseHeaders(headers: Readonly<Record<string, string>>): {
  readonly kept: Record<string, string>;
  readonly dropped: string[];
} {
  const kept: Record<string, string> = {};
  const dropped: string[] = [];
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (ALLOWED_RESPONSE_HEADERS.has(lower)) kept[lower] = value;
    else dropped.push(lower);
  }
  return { kept, dropped };
}
