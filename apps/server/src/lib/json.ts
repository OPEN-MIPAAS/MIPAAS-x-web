/**
 * JSON stored in text columns. Reads never throw (a corrupt value is treated as absent) and writes
 * that would exceed a column budget are replaced by a marker instead of being cut mid-value: a
 * truncated JSON string can no longer be parsed and used to break the pages that read it.
 */

export function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (raw === null || raw === undefined || raw === '') {
    return fallback;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}


/** JSON text no longer than `maxLength`, or a small marker object when the value is too large. */
export function boundedJson(value: unknown, maxLength = 4000): string {
  const serialised = JSON.stringify(value);
  if (serialised.length <= maxLength) {
    return serialised;
  }
  return JSON.stringify({ truncated: true, original_length: serialised.length });
}


/** A JSON array of strings from a text column, keeping only strings. */
export function stringList(raw: string | null | undefined): string[] {
  const parsed = parseJson<unknown>(raw, []);
  return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
}
