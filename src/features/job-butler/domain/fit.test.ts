import { describe, expect, it } from "vitest";
import { fitWith } from "./fit";
import type { Application, Memory } from "./model";

const app = {
  role: "Backend engineer, payments",
  company: "Lumen",
  city: "Sydney",
  workMode: "hybrid",
  pay: null,
  note: null,
  nextStep: null,
  fit: 60,
} as Application;

const memory = (over: Partial<Memory>): Memory => ({
  id: "m",
  kind: "want",
  body: "",
  weight: 3,
  pinned: false,
  source: "you",
  uses: 0,
  createdAt: "",
  ...over,
});

describe("fitWith", () => {
  it("leaves the stored fit alone at the usual weight", () => {
    expect(fitWith(app, [memory({ body: "Backend work", weight: 3 })])).toBe(
      60,
    );
  });
  it("raises the fit for a Want it matches as its weight goes up", () => {
    expect(fitWith(app, [memory({ body: "Backend work", weight: 5 })])).toBe(
      72,
    );
  });
  it("lowers it for an Avoid weighted up, and raises it for one weighted down", () => {
    expect(
      fitWith(app, [memory({ kind: "avoid", body: "payments", weight: 5 })]),
    ).toBe(48);
    expect(
      fitWith(app, [memory({ kind: "avoid", body: "payments", weight: 1 })]),
    ).toBe(72);
  });
  it("ignores Rules and Memories it does not touch", () => {
    expect(
      fitWith(app, [
        memory({ kind: "rule", body: "backend", weight: 5 }),
        memory({ body: "Berlin", weight: 5 }),
      ]),
    ).toBe(60);
  });
  it("keeps strong fits apart instead of tying them at 99", () => {
    const want = [memory({ body: "backend", weight: 5 })];
    const a = fitWith({ ...app, fit: 80 }, want);
    const b = fitWith({ ...app, fit: 88 }, want);
    expect(a).toBeLessThan(b);
    expect(b).toBeLessThan(99);
  });
  it("starts unscored Applications at the middle and stays within 0-99", () => {
    expect(fitWith({ ...app, fit: null }, [])).toBe(50);
    expect(
      fitWith({ ...app, fit: 95 }, [memory({ body: "backend", weight: 5 })]),
    ).toBe(99);
  });
});
