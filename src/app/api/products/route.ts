import { currentAccess } from "@/features/access/server/gate";
import type { VisibleProducts } from "@/features/products/domain/catalog";
import { visibleProducts } from "@/features/products/server/visibility";
import { json } from "@/platform/http/respond";

/**
 * The products this visitor may see, for the landing page's Products band
 * and an open product page watching its own flag. Public, never cached: the
 * answer follows `site.flags` on every request.
 */
export async function GET() {
  const access = await currentAccess();
  let products: VisibleProducts["products"] = [];
  try {
    products = await visibleProducts(access);
  } catch (error) {
    // Before the flags table exists, a product shows to no one: fail closed.
    console.error("products: reading site.flags failed", error);
  }
  return json({ products } satisfies VisibleProducts);
}
