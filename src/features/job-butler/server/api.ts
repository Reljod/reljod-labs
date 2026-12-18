import "server-only";
import { requireProduct } from "@/features/products/server/visibility";
import {
  sameOrigin,
  withOwner,
  withServices,
} from "@/platform/http/middleware";
import { api, guard } from "@/platform/http/pipeline";
import { jobButler } from "./container";

/**
 * Job Butler's base route stack: same-origin writes, the Access gate and the
 * Owner every row is scoped to, the product's flag (404 while it is hidden
 * from this visitor) and the service.
 */
export const jobButlerApi = api("job-butler")
  .use(sameOrigin())
  .use(withOwner())
  .use(guard(({ access }) => requireProduct(access, "job_butler")))
  .use(withServices(jobButler));
