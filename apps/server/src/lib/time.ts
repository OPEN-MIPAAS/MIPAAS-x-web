/**
 * Dates and times. Every timestamp is UTC; calendar days are 'YYYY-MM-DD' strings so they never
 * shift with the server's time zone (a patient's "today" can be a day ahead of UTC).
 */
import { invalid } from './errors.ts';
import { text } from './coerce.ts';

const DAY_MS = 86_400_000;
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/u;
const ISO_DATE_TIME =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?<zone>Z|[+-]\d{2}:?\d{2})?$/iu;

export function now(): Date {
  return new Date();
}


export function iso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null;
}


export function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}


/** 'YYYY-MM-DD' shifted by `days` (negative goes back). */
export function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}


export function addMs(date: Date, ms: number): Date {
  return new Date(date.getTime() + ms);
}


/** Whole days from `from` to `to` (both 'YYYY-MM-DD'). */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}


/** The UTC calendar day of a timestamp. */
export function dayOf(date: Date): string {
  return date.toISOString().slice(0, 10);
}


function isRealDay(value: string): boolean {
  const match = ISO_DAY.exec(value);
  if (!match) {
    return false;
  }
  const [, y, m, d] = match.map(Number) as [number, number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}


/**
 * A calendar day from user input ('YYYY-MM-DD', anything after the 10th character ignored), or null
 * when blank. Rejects impossible dates, years before 1900 and dates more than five years ahead.
 */
export function parseDay(value: unknown, field: string, options: { required?: boolean } = {}): string | null {
  const raw = text(value).trim();
  if (raw === '') {
    if (options.required) {
      throw invalid(`'${field}' is required.`);
    }
    return null;
  }
  const day = raw.slice(0, 10);
  if (!isRealDay(day)) {
    throw invalid(`'${field}' must be a date (YYYY-MM-DD).`);
  }
  if (Number(day.slice(0, 4)) < 1900 || day > addDays(todayUtc(), 366 * 5)) {
    throw invalid(`'${field}' is out of range.`);
  }
  return day;
}


/** The client's local "today" from a query parameter, falling back to the UTC date. */
export function dayParam(value: unknown): string {
  return parseDay(value, 'date') ?? todayUtc();
}


/** An ISO 8601 date-time; without an offset it is read as UTC. Null when blank. */
export function parseDateTime(value: unknown, field: string): Date | null {
  const raw = text(value).trim();
  if (raw === '') {
    return null;
  }
  const match = ISO_DATE_TIME.exec(raw);
  const parsed = match ? new Date(match.groups?.zone ? raw : `${raw}Z`) : null;
  if (!parsed || Number.isNaN(parsed.getTime())) {
    throw invalid(`'${field}' must be an ISO date-time.`);
  }
  return parsed;
}


/** Age in whole years on `today` for a 'YYYY-MM-DD' date of birth. */
export function ageOn(dateOfBirth: string, today: string = todayUtc()): number {
  const [by, bm, bd] = dateOfBirth.split('-').map(Number) as [number, number, number];
  const [ty, tm, td] = today.split('-').map(Number) as [number, number, number];
  return ty - by - (tm < bm || (tm === bm && td < bd) ? 1 : 0);
}
