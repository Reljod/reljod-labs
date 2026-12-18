import { LIMITS } from "./limits";
import { type Application, ENDED, type Pick, type Status } from "./model";

/*
 * The attention budget is code, not the model's mood: whatever the Curator
 * suggests, Today never holds more than the Owner's cap, and what it leaves
 * out is counted as held back, never dropped.
 */

const STAGE: Record<Status, number> = {
  offer: 5,
  interview: 4,
  screening: 3,
  applied: 2,
  watching: 1,
  rejected: 0,
  closed: 0,
};

/** Whether a watched Application is due for Claude's next Watch round. */
export function isDue(app: Application, now: Date): boolean {
  if (!app.watch || !app.open || ENDED.has(app.status)) return false;
  if (!app.checkedAt) return true;
  const age = now.getTime() - new Date(app.checkedAt).getTime();
  return age >= LIMITS.watchEveryDays * 86_400_000;
}

/** What could go on Today: fresh, or with a next step on or before `today`. */
export function candidates(apps: Application[], today: string) {
  return apps.filter(
    (a) =>
      !ENDED.has(a.status) &&
      (a.fresh || (a.nextOn !== null && a.nextOn <= today)),
  );
}

/** Most pressing first: a date due, then stage, then fit. */
export function byPressure(today: string) {
  return (a: Application, b: Application) => {
    const due = Number(dueBy(b, today)) - Number(dueBy(a, today));
    if (due) return due;
    const stage = STAGE[b.status] - STAGE[a.status];
    if (stage) return stage;
    return (b.fit ?? 0) - (a.fit ?? 0);
  };
}

const dueBy = (a: Application, today: string) =>
  a.nextOn !== null && a.nextOn <= today;

/**
 * Today without a Curator run (or when the Curator is off): the most
 * pressing candidates up to the cap, and how many wait.
 */
export function fallbackToday(
  apps: Application[],
  today: string,
  cap: number,
): { picks: Pick[]; heldBack: number } {
  const ranked = candidates(apps, today).sort(byPressure(today));
  return {
    picks: ranked.slice(0, cap).map((a) => ({
      applicationId: a.id,
      why: a.nextStep ?? `${a.role}: something changed`,
      act: a.nextStep ? "Done" : "Open",
    })),
    heldBack: Math.max(0, ranked.length - cap),
  };
}

/**
 * The Curator's picks held to the cap and to Applications that still exist
 * and are live; anything over the cap is added to the held-back count.
 */
export function holdToCap(
  picks: Pick[],
  heldBack: number,
  apps: Application[],
  cap: number,
): { picks: Pick[]; heldBack: number } {
  const live = new Set(
    apps.filter((a) => !ENDED.has(a.status)).map((a) => a.id),
  );
  const kept = picks.filter((p) => live.has(p.applicationId));
  return {
    picks: kept.slice(0, cap),
    heldBack: heldBack + Math.max(0, kept.length - cap),
  };
}
