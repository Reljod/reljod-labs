/**
 * A timestamp the typed client read (`2026-11-27T10:00:00.123456+00:00`) as
 * Harness's answers have always carried it: `toISOString()`'s UTC form with
 * milliseconds and a `Z`, from the days its own pool read `Date`s.
 */
export const iso = (value: string): string => new Date(value).toISOString();

/** `iso`, keeping a null. */
export const isoOrNull = (value: string | null): string | null =>
  value === null ? null : iso(value);
