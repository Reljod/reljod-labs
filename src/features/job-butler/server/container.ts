import "server-only";
import { container } from "@/platform/services/container";
import { createJobButlerService } from "./service";
import { postgresStore } from "./store";

/**
 * Job Butler's composition root. Nothing here costs money yet, so stubbed
 * e2e requests get the same adapters; the Curator's model joins as a port
 * with a scripted stand-in when it lands.
 */
export const jobButler = container(() =>
  createJobButlerService({
    store: postgresStore,
    clock: { now: () => new Date() },
  }),
);
