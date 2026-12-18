import { memoryFields } from "@/features/job-butler/domain/model";
import { jobButlerApi } from "@/features/job-butler/server/api";
import { body } from "@/platform/http/middleware";

export const GET = jobButlerApi.handle(({ services, owner }) =>
  services.memories(owner),
);

/** Something the Curator should remember about what the Owner wants. */
export const POST = jobButlerApi
  .use(body(memoryFields))
  .handle(({ services, owner, body }) => services.remember(owner, "you", body));
