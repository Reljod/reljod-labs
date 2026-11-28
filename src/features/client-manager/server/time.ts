/**
 * A timestamp the typed client read (`2026-11-27T10:00:00.123456+00:00`) as
 * Client Manager's answers have always carried it: `toISOString()`'s UTC
 * form with milliseconds and a `Z`, from the days its own pool read `Date`s.
 */
export const iso = (value: string): string => new Date(value).toISOString();

/** A timestamp the typed client read, as epoch milliseconds. */
export const epochMs = (value: string): number => new Date(value).getTime();
