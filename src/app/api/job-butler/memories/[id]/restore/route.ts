import { idSchema } from "@/features/job-butler/domain/model";
import { jobButlerApi } from "@/features/job-butler/server/api";
import { params } from "@/platform/http/middleware";

/** Undoes a forget. */
export const POST = jobButlerApi
  .use(params(idSchema))
  .handle(({ services, owner, path }) =>
    services.unforget(owner, "you", path.id),
  );
