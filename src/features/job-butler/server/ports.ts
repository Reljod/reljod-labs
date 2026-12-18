import type { Owner } from "@/features/access/domain/owner";
import type {
  Activity,
  Actor,
  Application,
  ApplicationChange,
  ApplicationFields,
  Digest,
  Memory,
  MemoryChange,
  MemoryFields,
  Overview,
} from "../domain/model";

/** What a write records about itself, in the same transaction. */
export type EventNote = {
  actor: Actor;
  action: string;
  summary: string;
  applicationId?: string | null;
  detail?: Record<string, unknown>;
};

/** What a write would pass: thrown by the Store, worded by the service. */
export class StoreFull extends Error {
  constructor(
    readonly what:
      | "applications"
      | "applicationsKept"
      | "memories"
      | "memoriesKept"
      | "writes",
  ) {
    super(`job_butler: ${what} is full`);
  }
}

/**
 * Job Butler's saved data, always scoped to one Owner. Every write that
 * changes something records its Event in the same transaction, and creates
 * the Owner's Desk on the first write. Every write locks the Desk and takes
 * the caps in `LIMITS` inside its transaction, throwing `StoreFull`.
 */
export interface Store {
  read(
    owner: Owner,
    activityShown: number,
  ): Promise<Omit<Overview, "digest"> & { digest: Digest | null }>;
  applications(owner: Owner): Promise<Application[]>;
  application(owner: Owner, id: string): Promise<Application | null>;
  /** Inserts the posting, or changes the live one with the same company, role and country. */
  upsertApplication(
    owner: Owner,
    fields: ApplicationFields,
    seen: boolean,
    event: (app: Application, created: boolean) => EventNote,
  ): Promise<{ application: Application; created: boolean }>;
  changeApplication(
    owner: Owner,
    id: string,
    change: ApplicationChange & { checkedAt?: string; seen?: boolean },
    event: (app: Application) => EventNote,
  ): Promise<Application | null>;
  /** Soft delete: the purge cron removes the row with its Desk. */
  archiveApplication(
    owner: Owner,
    id: string,
    event: EventNote,
  ): Promise<boolean>;
  addMemory(
    owner: Owner,
    fields: MemoryFields,
    source: Actor,
    event: EventNote,
  ): Promise<Memory>;
  changeMemory(
    owner: Owner,
    id: string,
    change: MemoryChange,
    event: (m: Memory) => EventNote,
  ): Promise<Memory | null>;
  forgetMemory(
    owner: Owner,
    id: string,
    event: (m: Memory) => EventNote,
  ): Promise<Memory | null>;
  restoreMemory(
    owner: Owner,
    id: string,
    event: (m: Memory) => EventNote,
  ): Promise<Memory | null>;
  memories(owner: Owner): Promise<Memory[]>;
  activity(owner: Owner, limit: number): Promise<Activity[]>;
}

export type Clock = { now(): Date };
