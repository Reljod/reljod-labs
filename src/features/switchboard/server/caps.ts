import "server-only";
import { database, sql } from "@/db";
import { LimitError } from "@/platform/errors";
import { type Cap, capLock, pgRateLimiter } from "@/platform/rate/limiter";
import { LIMITS, voiceRefusal } from "../domain/limits";
import type { SwitchboardRate } from "./ports";

const callRefusal = `That's ${LIMITS.callsPerHour} Calls this hour. Try again soon.`;

const callCaps: Cap<"call">[] = [
  {
    scope: "visitor",
    window: "hour",
    max: LIMITS.callsPerHour,
    message: callRefusal,
  },
];

/** The visitor's hourly caps, in `switchboard.rate_hits` (which also records the Owner). */
const hourly = pgRateLimiter<"call" | "turn">({
  table: "switchboard.rate_hits",
  owner: true,
  caps: {
    call: callCaps,
    turn: [
      {
        scope: "visitor",
        window: "hour",
        max: LIMITS.turnsPerHour,
        message: `That's ${LIMITS.turnsPerHour} Turns and tool calls this hour. Try again soon.`,
      },
    ],
  },
});

/**
 * Switchboard's caps in Postgres (never process memory). The hourly ones are
 * the shared limiter's. A voice Call is not: it also counts against the
 * Owner's voice Calls today, whatever IP they come from, which the shared
 * limiter (per visitor or for everyone) cannot express. It takes the
 * visitor's `call` place and a `voice` place in one transaction, under
 * advisory locks taken in one order (the shared limiter's `call` lock, the
 * Owner's, everyone's), and writes both hits only when all three caps have
 * room, so a refusal on one spends none (ADR 0029, decision 6).
 */
export const switchboardRate: SwitchboardRate = {
  take: (kind, { owner, visitor }) => hourly.take(kind, visitor, { owner }),

  async takeVoiceCall({ owner, visitor }) {
    if (visitor.trusted) return;
    const refusal = await database()
      .transaction()
      .execute(async (tx) => {
        const lock = (key: string) =>
          sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(
            tx,
          );
        // The very lock the shared limiter takes for a text Call's `call` cap,
        // so the two never both take the visitor's last Call place.
        await lock(capLock("switchboard", "call", visitor, callCaps));
        await lock(`swb:owner:${owner}:voice`);
        await lock("swb:all:voice");
        const hits = () =>
          tx
            .selectFrom("switchboard.rate_hits")
            .select((eb) =>
              eb.cast<number>(eb.fn.countAll(), "integer").as("n"),
            );
        const hourAgo = sql<string>`now() - interval '1 hour'`;
        const dayAgo = sql<string>`now() - interval '1 day'`;
        const use = await tx
          .selectNoFrom([
            hits()
              .where("visitor_hash", "=", visitor.hash)
              .where("kind", "=", "call")
              .where("created_at", ">", hourAgo)
              .$asScalar()
              .as("visitorHour"),
            hits()
              .where("owner", "=", owner)
              .where("kind", "=", "voice")
              .where("created_at", ">", dayAgo)
              .$asScalar()
              .as("ownerToday"),
            hits()
              .where("kind", "=", "voice")
              .where("created_at", ">", dayAgo)
              .$asScalar()
              .as("everyoneToday"),
          ])
          .executeTakeFirst();
        // Counts are never null; a scalar subquery is typed as if it could be.
        const used = {
          visitorHour: use?.visitorHour ?? 0,
          ownerToday: use?.ownerToday ?? 0,
          everyoneToday: use?.everyoneToday ?? 0,
        };
        if (used.visitorHour >= LIMITS.callsPerHour) return callRefusal;
        const voice = voiceRefusal(used);
        if (voice) return voice;
        await tx
          .insertInto("switchboard.rate_hits")
          .values([
            { owner, visitor_hash: visitor.hash, kind: "call" },
            { owner, visitor_hash: visitor.hash, kind: "voice" },
          ])
          .execute();
        return null;
      });
    if (refusal) throw new LimitError(refusal);
  },

  async used(visitor) {
    const used = await hourly.used(visitor, ["call", "turn"]);
    return {
      call: { used: used.call, perHour: LIMITS.callsPerHour },
      turn: { used: used.turn, perHour: LIMITS.turnsPerHour },
    };
  },
};
