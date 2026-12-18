"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { getJson } from "@/platform/client/api";
import type { Product, VisibleProducts } from "../domain/catalog";

const EVERY_MS = 15000;

/**
 * The landing page's Products band, above the tour: Reljod Labs' real
 * tools, apart from the demos. The page stays static; the band asks
 * `/api/products` what this visitor may see, and asks again while the tab is
 * open, so flipping a flag in Supabase shows or hides it within seconds.
 */
export function ProductsBand() {
  const [products, setProducts] = useState<Product[]>([]);
  useEffect(() => {
    let controller: AbortController | null = null;
    const read = () => {
      if (document.visibilityState !== "visible") return;
      controller?.abort();
      controller = new AbortController();
      getJson<VisibleProducts>("/api/products", {
        signal: controller.signal,
      }).then(
        (r) => setProducts(r.products),
        () => {},
      );
    };
    read();
    const timer = window.setInterval(read, EVERY_MS);
    document.addEventListener("visibilitychange", read);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", read);
      controller?.abort();
    };
  }, []);
  if (!products.length) return null;
  return (
    <section
      aria-labelledby="products-title"
      className="border-ink border-b-2 bg-paper"
    >
      <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-6 gap-y-3 px-4 py-4 sm:px-6">
        <h2 id="products-title" className="eyebrow">
          Products
        </h2>
        <ul className="flex flex-1 flex-wrap gap-3">
          {products.map((p) => (
            <li key={p.href}>
              <Link
                href={p.href}
                className="outline-box press flex items-center gap-3 rounded-sm bg-marble px-4 py-3 shadow-hard-sm hover:shadow-hard-md"
              >
                <span
                  aria-hidden="true"
                  className="relative grid size-7 place-items-center"
                >
                  <span className="absolute inset-0 rounded-full bg-brass/40 motion-safe:animate-pulse" />
                  <span className="size-3 rounded-full border-2 border-ink bg-[#fff3d6]" />
                </span>
                <span>
                  <span className="block font-bold">{p.name}</span>
                  <span className="block max-w-md text-ink-muted text-sm">
                    {p.blurb}
                  </span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
