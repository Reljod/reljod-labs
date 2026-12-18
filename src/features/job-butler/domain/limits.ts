/**
 * Job Butler's caps, taken at every entry point (page, REST, MCP) inside the
 * write's own transaction, under a lock on the Owner's Desk, so two requests
 * at once cannot both slip under one.
 */
export const LIMITS = {
  /** Live (not archived) Applications one Owner may track. */
  applicationsPerOwner: 600,
  /** Applications kept in all, archived ones included, until the purge clears them. */
  applicationsKept: 1500,
  /** Memories one Owner may keep. More than this drowns the fit, not sharpens it. */
  memoriesPerOwner: 60,
  /** Memories kept in all, forgotten ones included. */
  memoriesKept: 200,
  /** Writes (each one an Event) one Owner may make in a day: enough for any real search, not for a loop. */
  writesPerDay: 1000,
  /** Events the page shows. */
  activityShown: 40,
  /** Today's short list when the Desk has not set its own. */
  digestCap: 3,
  /** Days without a Watch round before a watched Application is due again. */
  watchEveryDays: 2,
} as const;
