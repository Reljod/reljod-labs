import type { Overview } from "@/features/job-butler/domain/model";
import { jobButlerApi } from "@/features/job-butler/server/api";

/** Everything the page shows for this Owner, in one read. */
export const GET = jobButlerApi.handle(
  ({ services, owner }): Promise<Overview> => services.overview(owner),
);
