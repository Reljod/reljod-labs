import { z } from "zod";

/*
 * Job Butler's words (GLOSSARY.md) as types. The REST routes, the MCP tools
 * and the page all speak these shapes; the service is the one place that
 * turns them into rows.
 */

export const STATUSES = [
  "watching",
  "applied",
  "screening",
  "interview",
  "offer",
  "rejected",
  "closed",
] as const;
export type Status = (typeof STATUSES)[number];

export const STATUS_LABEL: Record<Status, string> = {
  watching: "Watching",
  applied: "Applied",
  screening: "Screening",
  interview: "Interview",
  offer: "Offer",
  rejected: "Rejected",
  closed: "Closed",
};

/** Statuses that end an Application: it leaves the live count and the ranking. */
export const ENDED: ReadonlySet<Status> = new Set(["rejected", "closed"]);

/** The steps an Application moves through, for the timeline. */
export const STEPS = ["applied", "screening", "interview", "offer"] as const;

export const WORK_MODES = ["remote", "hybrid", "onsite"] as const;
export type WorkMode = (typeof WORK_MODES)[number];

export const ACTORS = ["claude", "curator", "you"] as const;
/** Who made a change: the person's Claude over MCP, the Curator, or the person on the page. */
export type Actor = (typeof ACTORS)[number];

export const MEMORY_KINDS = ["want", "avoid", "rule"] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

/** One job the person is tracking, in one country. */
export type Application = {
  id: string;
  company: string;
  role: string;
  /** ISO 3166-1 alpha-2, upper case. */
  country: string;
  city: string | null;
  status: Status;
  /** Whether the posting still takes applications. */
  open: boolean;
  /** On the Watchlist: Claude re-checks it on every Watch round. */
  watch: boolean;
  workMode: WorkMode | null;
  pay: string | null;
  sourceUrl: string | null;
  appliedOn: string | null;
  nextStep: string | null;
  nextOn: string | null;
  note: string | null;
  /** The Curator's 0-100 fit against the Taste, or null before it has scored. */
  fit: number | null;
  checkedAt: string | null;
  changedAt: string;
  /** Changed since the person last marked it seen. */
  fresh: boolean;
};

/** Something the Curator remembers about what the person wants. */
export type Memory = {
  id: string;
  kind: MemoryKind;
  body: string;
  /** 1 to 5: how much it moves the fit. Rules are always on. */
  weight: number;
  /** Pinned Memories never fade. */
  pinned: boolean;
  source: Actor;
  uses: number;
  createdAt: string;
};

/** One Pick on Today's short list, and why the Curator chose it. */
export type Pick = { applicationId: string; why: string; act: string };

export type Digest = {
  day: string;
  picks: Pick[];
  heldBack: number;
  model: string | null;
};

export type Activity = {
  id: string;
  actor: Actor;
  /** The service method (and MCP tool) that made the change. */
  action: string;
  summary: string;
  applicationId: string | null;
  at: string;
};

/** Everything the page reads in one request. A new Owner gets it empty. */
export type Overview = {
  applications: Application[];
  memories: Memory[];
  digest: Digest | null;
  activity: Activity[];
  settings: { digestCap: number; curatorOn: boolean; curatedAt: string | null };
};

const text = (max: number) => z.string().trim().min(1).max(max);
const optional = (max: number) => text(max).nullable().optional();
const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-12-18.");

/** What an Application is made from: the fields Claude or the page can set. */
export const applicationFields = z.object({
  company: text(120),
  role: text(160),
  country: z
    .string()
    .trim()
    .transform((c) => c.toUpperCase())
    .pipe(z.string().regex(/^[A-Z]{2}$/, "Use a two-letter country code.")),
  city: optional(80),
  status: z.enum(STATUSES).optional(),
  open: z.boolean().optional(),
  watch: z.boolean().optional(),
  workMode: z.enum(WORK_MODES).nullable().optional(),
  pay: optional(80),
  // Only web links: Claude fills this from postings it reads, and a
  // javascript: or data: link must never reach an href.
  sourceUrl: z
    .url({ protocol: /^https?$/ })
    .max(500)
    .nullable()
    .optional(),
  appliedOn: day.nullable().optional(),
  nextStep: optional(200),
  nextOn: day.nullable().optional(),
  note: z.string().trim().max(2000).nullable().optional(),
});
export type ApplicationFields = z.infer<typeof applicationFields>;

/** A change to an existing Application: any field but the posting's identity. */
export const applicationChange = applicationFields
  .omit({ company: true, role: true, country: true })
  .partial()
  .refine((change) => Object.keys(change).length > 0, "Change something.");
export type ApplicationChange = z.infer<typeof applicationChange>;

export const memoryFields = z.object({
  kind: z.enum(MEMORY_KINDS),
  body: text(200),
  weight: z.number().int().min(1).max(5).optional(),
  pinned: z.boolean().optional(),
});
export type MemoryFields = z.infer<typeof memoryFields>;

export const memoryChange = z
  .object({
    weight: z.number().int().min(1).max(5).optional(),
    pinned: z.boolean().optional(),
  })
  .refine((change) => Object.keys(change).length > 0, "Change something.");
export type MemoryChange = z.infer<typeof memoryChange>;

export const idSchema = z.object({ id: z.uuid() });

/** Claude's Watch round result for one Application. */
export const watchReport = z.object({
  /** Whether the posting still takes applications. */
  open: z.boolean(),
  /** What changed, in a line: it goes in the Activity, not the note. */
  finding: z.string().trim().max(280).nullable().optional(),
});
export type WatchReport = z.infer<typeof watchReport>;
