import { describe, expect, it } from "vitest";
import { fallbackToday, holdToCap, isDue } from "./attention";
import type { Application } from "./model";

const app = (over: Partial<Application>): Application => ({
  id: over.id ?? "a",
  company: "Kestrel",
  role: "Platform engineer",
  country: "AU",
  city: "Sydney",
  status: "applied",
  open: true,
  watch: false,
  workMode: null,
  pay: null,
  sourceUrl: null,
  appliedOn: null,
  nextStep: null,
  nextOn: null,
  note: null,
  fit: null,
  checkedAt: null,
  changedAt: "2026-12-18T00:00:00Z",
  fresh: false,
  ...over,
});

describe("isDue", () => {
  const now = new Date("2026-12-18T12:00:00Z");
  it("is due when watched and never checked", () => {
    expect(isDue(app({ watch: true }), now)).toBe(true);
  });
  it("waits until the Watch interval has passed", () => {
    expect(
      isDue(app({ watch: true, checkedAt: "2026-12-17T12:00:00Z" }), now),
    ).toBe(false);
    expect(
      isDue(app({ watch: true, checkedAt: "2026-12-16T12:00:00Z" }), now),
    ).toBe(true);
  });
  it("is never due when closed, ended or unwatched", () => {
    expect(isDue(app({ watch: true, open: false }), now)).toBe(false);
    expect(isDue(app({ watch: true, status: "rejected" }), now)).toBe(false);
    expect(isDue(app({}), now)).toBe(false);
  });
});

describe("fallbackToday", () => {
  const today = "2026-12-18";
  it("never shows more than the cap and counts the rest as held back", () => {
    const apps = Array.from({ length: 6 }, (_, i) =>
      app({ id: `a${i}`, fresh: true }),
    );
    const out = fallbackToday(apps, today, 3);
    expect(out.picks).toHaveLength(3);
    expect(out.heldBack).toBe(3);
  });
  it("puts a due next step before a later stage", () => {
    const out = fallbackToday(
      [
        app({ id: "offer", status: "offer", fresh: true }),
        app({
          id: "due",
          nextOn: "2026-12-18",
          nextStep: "Send the take-home",
        }),
      ],
      today,
      1,
    );
    expect(out.picks[0]).toEqual({
      applicationId: "due",
      why: "Send the take-home",
      act: "Done",
    });
  });
  it("leaves ended Applications out", () => {
    expect(
      fallbackToday([app({ status: "closed", fresh: true })], today, 3).picks,
    ).toEqual([]);
  });
});

describe("holdToCap", () => {
  it("trims the Curator's picks to the cap and drops gone ones", () => {
    const apps = [
      app({ id: "a" }),
      app({ id: "b" }),
      app({ id: "c", status: "closed" }),
    ];
    const picks = ["a", "b", "c", "gone"].map((id) => ({
      applicationId: id,
      why: "",
      act: "",
    }));
    expect(holdToCap(picks, 2, apps, 1)).toEqual({
      picks: [picks[0]],
      heldBack: 3,
    });
  });
});
