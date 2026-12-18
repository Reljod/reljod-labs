import { applicationFields } from "@/features/job-butler/domain/model";
import { jobButlerApi } from "@/features/job-butler/server/api";
import { body } from "@/platform/http/middleware";

/** The Owner's live Applications. */
export const GET = jobButlerApi.handle(({ services, owner }) =>
  services.applications(owner),
);

/** Adds a posting, or updates the one the Owner already tracks. */
export const POST = jobButlerApi
  .use(body(applicationFields))
  .handle(({ services, owner, body }) => services.upsert(owner, "you", body));
