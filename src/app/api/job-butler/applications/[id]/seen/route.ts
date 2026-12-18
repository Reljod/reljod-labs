import { idSchema } from "@/features/job-butler/domain/model";
import { jobButlerApi } from "@/features/job-butler/server/api";
import { params } from "@/platform/http/middleware";

/** Marks the Application's latest change seen. */
export const POST = jobButlerApi
  .use(params(idSchema))
  .handle(({ services, owner, path }) =>
    services.markSeen(owner, "you", path.id),
  );
