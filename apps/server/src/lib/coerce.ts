/**
 * Reading loosely typed request input.
 *
 * Request bodies arrive as `unknown`. These helpers turn one field into the value a service
 * expects, with the same forgiving rules the clients have always relied on (a missing or blank
 * field is "not given"), and never trust a field's type: objects and arrays are not text.
 */

export type Input = Record<string, unknown>;

/** The body as a plain object; anything else (null, an array, a string) is an empty object. */
export function asInput(value: unknown): Input {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Input) : {};
}


export function has(input: Input, key: string): boolean {
  return Object.hasOwn(input, key);
}


/** Text of a scalar field ('' for missing, null, objects and arrays). */
export function text(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  return '';
}


/** Trimmed text cut to `max` characters, or null when blank. */
export function cleanText(value: unknown, max: number): string | null {
  const trimmed = text(value).trim().slice(0, max);
  return trimmed === '' ? null : trimmed;
}


/** Truthiness with the rules clients were written against: false, 0, '', [], {} and null are false. */
export function truthy(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  if (value !== null && typeof value === 'object') {
    return Object.keys(value).length > 0;
  }
  return Boolean(value);
}


/** Integer query parameter, or `fallback` when missing or not an integer. */
export function intParam(value: unknown, fallback: number): number {
  const raw = text(value).trim();
  if (!/^-?\d{1,9}$/u.test(raw)) {
    return fallback;
  }
  return Number.parseInt(raw, 10);
}


/** Integer query parameter, or null when missing or not an integer. */
export function optionalInt(value: unknown): number | null {
  const raw = text(value).trim();
  return /^-?\d{1,9}$/u.test(raw) ? Number.parseInt(raw, 10) : null;
}


export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}


/** "1" / "true" switch in a query string. */
export function flag(value: unknown): boolean {
  const raw = text(value).toLowerCase();
  return raw === '1' || raw === 'true';
}


/** A LIKE pattern that matches `term` literally anywhere (escapes %, _ and the escape character). */
export function containsPattern(term: string): string {
  return `%${term.replace(/[\\%_]/gu, (c) => `\\${c}`)}%`;
}
