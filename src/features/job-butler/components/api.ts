import type { VisibleProducts } from "@/features/products/domain/catalog";
import { getJson, send } from "@/platform/client/api";
import type {
  Application,
  ApplicationChange,
  ApplicationFields,
  Memory,
  MemoryChange,
  MemoryFields,
  Overview,
} from "../domain/model";

/** The browser's way to Job Butler's REST routes: the same service Claude reaches over MCP. */
const BASE = "/api/job-butler";

export const butlerApi = {
  overview: (signal?: AbortSignal) =>
    getJson<Overview>(`${BASE}/overview`, { signal }),
  upsert: (fields: ApplicationFields) =>
    send<{ application: Application; created: boolean }>(
      "POST",
      `${BASE}/applications`,
      fields,
    ),
  update: (id: string, change: ApplicationChange) =>
    send<Application>("PATCH", `${BASE}/applications/${id}`, change),
  archive: (id: string) => send("DELETE", `${BASE}/applications/${id}`),
  seen: (id: string) =>
    send<Application>("POST", `${BASE}/applications/${id}/seen`),
  remember: (fields: MemoryFields) =>
    send<Memory>("POST", `${BASE}/memories`, fields),
  tune: (id: string, change: MemoryChange) =>
    send<Memory>("PATCH", `${BASE}/memories/${id}`, change),
  forget: (id: string) => send<Memory>("DELETE", `${BASE}/memories/${id}`),
  unforget: (id: string) =>
    send<Memory>("POST", `${BASE}/memories/${id}/restore`),
  products: (signal?: AbortSignal) =>
    getJson<VisibleProducts>("/api/products", { signal }),
};
