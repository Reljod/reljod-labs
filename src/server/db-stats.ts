/** Process-wide, so pools built in any bundle chunk (the proxy's too) add to one count. */
const scope = globalThis as { __labsDbStatements?: { n: number } };
scope.__labsDbStatements ??= { n: 0 };
const counter = scope.__labsDbStatements;

/**
 * Statement counts for the benchmark (`scripts/bench-api.mts`), on only with
 * `DB_STATS=1`; every pool passes `dbStats.count` as its postgres.js `debug`
 * hook. The count is per process, so it is exact for a benchmark that sends
 * one request at a time. Each REST answer carries the statements its
 * handler ran in `x-db-queries`, and `GET /api/bench/db-stats` the total.
 *
 * Its own module (not `src/server/postgres.ts`) so a route that only reads
 * the count does not import the pool.
 */
export const dbStats = {
  enabled: process.env.DB_STATS === "1",
  count: () => {
    counter.n += 1;
  },
  snapshot: () => counter.n,
  annotate(response: Response, since: number) {
    try {
      response.headers.set("x-db-queries", String(counter.n - since));
    } catch {
      // A redirect's headers are immutable; it ran no query worth counting.
    }
  },
};
