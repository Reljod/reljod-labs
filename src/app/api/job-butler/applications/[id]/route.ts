import {
  applicationChange,
  idSchema,
} from "@/features/job-butler/domain/model";
import { jobButlerApi } from "@/features/job-butler/server/api";
import { body, params } from "@/platform/http/middleware";

const route = jobButlerApi.use(params(idSchema));

export const GET = route.handle(({ services, owner, path }) =>
  services.application(owner, path.id),
);

/** Status, the posting's state, the Watchlist flag, the next step, the note. */
export const PATCH = route
  .use(body(applicationChange))
  .handle(({ services, owner, path, body }) =>
    services.update(owner, "you", path.id, body),
  );

/** Archives it (soft: the purge cron removes it with the Owner's Desk). */
export const DELETE = route.handle(({ services, owner, path }) =>
  services.archive(owner, "you", path.id),
);
