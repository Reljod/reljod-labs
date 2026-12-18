# Job Butler glossary

Job Butler is a product, not a demo: one person's job search on a world map, kept current by their own Claude over MCP, with a small Curator that keeps the day's list short.

- **Owner**: whose data it is (`host:<id>` or `guest:<pass id>`, as in Access). Every row belongs to one Owner; a new Owner starts with a blank Desk.
- **Desk**: an Owner's Job Butler, as one row (`job_butler.desks`) every other row cascades from. It holds the Owner's settings (the Digest cap, whether the Curator runs). The purge cron removes a Desk with everything on it.
- **Application**: one job the Owner tracks, in one country: company, role, Status, whether the Posting is open, and whether it is on the Watchlist. The same company, role and country is the same Application (an upsert matches it).
- **Status**: where an Application stands: Watching (not applied), Applied, Screening, Interview, Offer, Rejected, Closed. Rejected and Closed have **ended**: they leave the live count and the ranking.
- **Posting open**: whether the posting still takes applications. Claude finds out on a Watch round.
- **Watchlist**: the Applications Claude re-checks. One is **due** when it is watched, open, not ended and unchecked for `LIMITS.watchEveryDays`.
- **Watch round**: Claude asks what is due (`watchlist_due`), checks each posting, and reports back (`watchlist_report`): still open or closed, and anything new.
- **Fresh**: an Application changed since the Owner last marked it **seen**. The Owner's own changes are seen as they make them; Claude's and the Curator's are fresh.
- **Fit**: 0 to 99, how well an Application matches the Taste. The Curator scores it; the page previews how a moved weight shifts it (`fitWith`).
- **Taste**: what the Curator remembers about the Owner, as **Memories**.
- **Memory**: one thing remembered: a **Want**, an **Avoid** or a **Rule**, with a **weight** of 1 to 5 (3 is usual) and an optional **pin** (a pinned Memory never fades). Forgetting is soft and can be undone.
- **Curator**: the cheap model that tidies Applications, scores Fit against the Taste and picks Today. It suggests; code holds the cap.
- **Today** (the **Digest**): the short list for the day: at most the Owner's **cap** of **Picks**, each with why and what to do. What does not fit is **held back**, counted, never dropped.
- **Activity**: the append-only log of every change, with who made it (**actor**: Claude, the Curator, or the Owner on the page, shown as You) and the service method (and MCP tool) that made it.
- **Product flag**: the `site.flags` row (`job_butler`) that shows Job Butler to anyone with Access. Off, it is a Host's alone and a 404 to everyone else.
