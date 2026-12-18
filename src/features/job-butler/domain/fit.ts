import type { Application, Memory } from "./model";

/*
 * A preview of how the Taste moves an Application's fit, before the Curator
 * re-scores it. The stored fit already counts every Memory at its usual
 * weight (3), so only a weight moved away from 3 shifts it here: each Want or
 * Avoid whose words appear in the Application pushes the fit by how far its
 * weight moved. Pure and cheap, so the page re-ranks as a slider moves.
 */

/** Where Applications start before the Curator has scored them. */
export const UNSCORED = 50;
/** The weight the Curator's score assumes for every Memory. */
export const NEUTRAL = 3;
const STEP = 6;

const words = (text: string) =>
  text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 3);

function haystack(app: Application) {
  return [
    app.role,
    app.company,
    app.city,
    app.workMode,
    app.pay,
    app.note,
    app.nextStep,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

/** Whether a Memory is about this Application at all. */
export function touches(memory: Memory, app: Application) {
  if (memory.kind === "rule") return false;
  const hay = haystack(app);
  return words(memory.body).some((w) => hay.includes(w));
}

/**
 * The fit with the Taste applied: 0 to 99. The Taste's pull is spent from
 * the room left above (or below) the stored fit, so a strong pull nears the
 * end of the scale without piling every role up at 99 in a tie.
 */
export function fitWith(app: Application, memories: readonly Memory[]) {
  const fit = app.fit ?? UNSCORED;
  let pull = 0;
  for (const m of memories) {
    if (!touches(m, app)) continue;
    pull += (m.kind === "avoid" ? -1 : 1) * (m.weight - NEUTRAL) * STEP;
  }
  const room = pull > 0 ? 99 - fit : fit;
  const moved = room > 0 ? room * Math.tanh(pull / room) : 0;
  return Math.max(0, Math.min(99, Math.round(fit + moved)));
}
