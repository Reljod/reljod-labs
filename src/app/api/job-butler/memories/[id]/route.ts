import { idSchema, memoryChange } from "@/features/job-butler/domain/model";
import { jobButlerApi } from "@/features/job-butler/server/api";
import { body, params } from "@/platform/http/middleware";

const route = jobButlerApi.use(params(idSchema));

/** A Memory's weight, or whether it is pinned. */
export const PATCH = route
  .use(body(memoryChange))
  .handle(({ services, owner, path, body }) =>
    services.tune(owner, "you", path.id, body),
  );

/** Forgets it (soft, and undoable with `restore`). */
export const DELETE = route.handle(({ services, owner, path }) =>
  services.forget(owner, "you", path.id),
);
