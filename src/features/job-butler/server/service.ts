import type { Owner } from "@/features/access/domain/owner";
import { ConflictError, LimitError, NotFoundError } from "@/platform/errors";
import { fallbackToday, holdToCap, isDue } from "../domain/attention";
import { LIMITS } from "../domain/limits";
import {
  type Actor,
  type Application,
  type ApplicationChange,
  type ApplicationFields,
  applicationChange,
  applicationFields,
  type Memory,
  type MemoryChange,
  type MemoryFields,
  memoryChange,
  memoryFields,
  type Overview,
  STATUS_LABEL,
  type WatchReport,
  watchReport,
} from "../domain/model";
import { type Clock, type Store, StoreFull } from "./ports";

/**
 * Job Butler's one implementation. The page's REST routes, the MCP tools
 * Claude calls and the Curator's run are thin adapters over these methods,
 * so a rule lives here once. `actor` says who asked: the page passes "you",
 * the MCP server "claude", the Curator "curator".
 */
export interface JobButlerService {
  /** Everything the page shows, for one Owner. A new Owner gets empty lists. */
  overview(owner: Owner): Promise<Overview>;
  applications(owner: Owner): Promise<Application[]>;
  application(owner: Owner, id: string): Promise<Application>;
  /** Adds the posting, or updates it if the Owner already tracks it. */
  upsert(
    owner: Owner,
    actor: Actor,
    fields: ApplicationFields,
  ): Promise<{ application: Application; created: boolean }>;
  update(
    owner: Owner,
    actor: Actor,
    id: string,
    change: ApplicationChange,
  ): Promise<Application>;
  archive(owner: Owner, actor: Actor, id: string): Promise<void>;
  markSeen(owner: Owner, actor: Actor, id: string): Promise<Application>;
  /** Watched Applications whose Watch round is due. */
  due(owner: Owner): Promise<Application[]>;
  /** Claude's Watch result for one Application: still open or not, and what changed. */
  reportWatch(
    owner: Owner,
    actor: Actor,
    id: string,
    report: WatchReport,
  ): Promise<Application>;
  memories(owner: Owner): Promise<Memory[]>;
  remember(owner: Owner, actor: Actor, fields: MemoryFields): Promise<Memory>;
  tune(
    owner: Owner,
    actor: Actor,
    id: string,
    change: MemoryChange,
  ): Promise<Memory>;
  forget(owner: Owner, actor: Actor, id: string): Promise<Memory>;
  unforget(owner: Owner, actor: Actor, id: string): Promise<Memory>;
}

const FULL: Record<StoreFull["what"], string> = {
  applications: `That's ${LIMITS.applicationsPerOwner} Applications. Archive some before adding more.`,
  applicationsKept: `That's ${LIMITS.applicationsKept} Applications kept, archived ones included. They clear 30 days after archiving.`,
  memories: `That's ${LIMITS.memoriesPerOwner} Memories. Forget one before adding another.`,
  memoriesKept: `That's ${LIMITS.memoriesKept} Memories kept, forgotten ones included. They clear 30 days after forgetting.`,
  writes: `That's ${LIMITS.writesPerDay} changes today. The desk takes more tomorrow.`,
};

/** Words a cap the Store hit for the person, and passes every other error on. */
async function capped<T>(write: Promise<T>): Promise<T> {
  try {
    return await write;
  } catch (error) {
    if (error instanceof StoreFull) throw new LimitError(FULL[error.what]);
    throw error;
  }
}

const quote = (text: string) =>
  `"${text.length > 60 ? `${text.slice(0, 59)}…` : text}"`;

function describeChange(app: Application, change: ApplicationChange) {
  if (change.status)
    return `${app.company}: now ${STATUS_LABEL[change.status]}`;
  if (change.watch !== undefined)
    return `${change.watch ? "Watching" : "Stopped watching"} ${app.company}`;
  if (change.open !== undefined)
    return `${app.company}: posting ${change.open ? "open" : "closed"}`;
  return `Updated ${app.company}`;
}

export function createJobButlerService(ports: {
  store: Store;
  clock: Clock;
}): JobButlerService {
  const { store, clock } = ports;
  const today = () => clock.now().toISOString().slice(0, 10);

  async function found<T>(value: Promise<T | null>, what: string): Promise<T> {
    const result = await capped(value);
    if (result === null) throw new NotFoundError(`That ${what} isn't here.`);
    return result;
  }

  // Every interface's input is parsed here too, so MCP, REST and the
  // Curator all get the same trimming, upper-cased country codes and limits.
  const update: JobButlerService["update"] = (owner, actor, id, raw) => {
    const change = applicationChange.parse(raw);
    return found(
      store.changeApplication(
        owner,
        id,
        // The person's own changes are seen as they make them; starring a
        // row is not reading it, so it keeps its place under "Has updates".
        actor === "you" && Object.keys(change).some((k) => k !== "watch")
          ? { ...change, seen: true }
          : change,
        (app) => ({
          actor,
          action: "applications_update",
          summary: describeChange(app, change),
          applicationId: app.id,
          detail: change,
        }),
      ),
      "Application",
    );
  };

  return {
    async overview(owner) {
      const read = await store.read(owner, LIMITS.activityShown);
      const cap = read.settings.digestCap;
      const day = today();
      const digest =
        read.digest && read.digest.day === day
          ? {
              ...read.digest,
              ...holdToCap(
                read.digest.picks,
                read.digest.heldBack,
                read.applications,
                cap,
              ),
            }
          : { day, model: null, ...fallbackToday(read.applications, day, cap) };
      return { ...read, digest };
    },

    applications: (owner) => store.applications(owner),

    application: (owner, id) =>
      found(store.application(owner, id), "Application"),

    async upsert(owner, actor, raw) {
      const fields = applicationFields.parse(raw);
      try {
        return await capped(
          store.upsertApplication(
            owner,
            fields,
            actor === "you",
            (app, created) => ({
              actor,
              action: "applications_upsert",
              summary: created
                ? `Added ${app.company}: ${app.role}`
                : `Updated ${app.company}: ${app.role}`,
              applicationId: app.id,
            }),
          ),
        );
      } catch (error) {
        if ((error as { code?: string }).code === "23505")
          throw new ConflictError("That posting was just added. Try again.");
        throw error;
      }
    },

    update,

    async archive(owner, actor, id) {
      const app = await found(store.application(owner, id), "Application");
      const archived = await capped(
        store.archiveApplication(owner, id, {
          actor,
          action: "applications_archive",
          summary: `Archived ${app.company}: ${app.role}`,
        }),
      );
      if (!archived) throw new NotFoundError("That Application isn't here.");
    },

    markSeen: (owner, actor, id) =>
      found(
        store.changeApplication(owner, id, { seen: true }, (app) => ({
          actor,
          action: "applications_seen",
          summary: `Marked ${app.company} seen`,
          applicationId: app.id,
        })),
        "Application",
      ),

    async due(owner) {
      const now = clock.now();
      return (await store.applications(owner)).filter((a) => isDue(a, now));
    },

    async reportWatch(owner, actor, id, raw) {
      const report = watchReport.parse(raw);
      const before = await found(store.application(owner, id), "Application");
      const flipped = before.open !== report.open;
      // What Claude found goes in the Activity, never over the person's own note.
      return found(
        store.changeApplication(
          owner,
          id,
          {
            checkedAt: clock.now().toISOString(),
            ...(flipped ? { open: report.open } : {}),
          },
          (app) => ({
            actor,
            action: "watchlist_report",
            summary: flipped
              ? `${app.company}: the posting has ${report.open ? "reopened" : "closed"}`
              : report.finding
                ? `${app.company}: ${report.finding}`
                : `${app.company}: checked, nothing new`,
            applicationId: app.id,
            detail: report.finding ? { finding: report.finding } : {},
          }),
        ),
        "Application",
      );
    },

    memories: (owner) => store.memories(owner),

    async remember(owner, actor, raw) {
      const fields = memoryFields.parse(raw);
      return capped(
        store.addMemory(owner, fields, actor, {
          actor,
          action: "memory_remember",
          summary: `Remembered ${quote(fields.body)}`,
        }),
      );
    },

    tune: (owner, actor, id, raw) => {
      const change = memoryChange.parse(raw);
      return found(
        store.changeMemory(owner, id, change, (m) => ({
          actor,
          action: "memory_tune",
          summary:
            change.pinned !== undefined
              ? `${change.pinned ? "Pinned" : "Unpinned"} ${quote(m.body)}`
              : `${quote(m.body)} weight set to ${m.weight}`,
        })),
        "Memory",
      );
    },

    forget: (owner, actor, id) =>
      found(
        store.forgetMemory(owner, id, (m) => ({
          actor,
          action: "memory_forget",
          summary: `Forgot ${quote(m.body)}`,
        })),
        "Memory",
      ),

    unforget: (owner, actor, id) =>
      found(
        store.restoreMemory(owner, id, (m) => ({
          actor,
          action: "memory_restore",
          summary: `Remembered ${quote(m.body)} again`,
        })),
        "Memory",
      ),
  };
}
