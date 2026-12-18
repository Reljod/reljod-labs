"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { butlerApi } from "./api";

const EVERY_MS = 5000;

/**
 * Leaves the page as soon as the product's flag hides it from this visitor:
 * asks every few seconds while the tab is visible, and at once when it comes
 * back into view. A Host always stays (the product never hides from them).
 */
export function useStillVisible(href: string, enabled: boolean) {
  const router = useRouter();
  useEffect(() => {
    if (!enabled) return;
    let timer = 0;
    let controller: AbortController | null = null;
    const check = async () => {
      if (document.visibilityState !== "visible") return;
      controller?.abort();
      controller = new AbortController();
      try {
        const { products } = await butlerApi.products(controller.signal);
        if (!products.some((p) => p.href === href)) router.replace("/");
      } catch {
        // Offline or aborted: try again on the next tick.
      }
    };
    timer = window.setInterval(check, EVERY_MS);
    document.addEventListener("visibilitychange", check);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
      controller?.abort();
    };
  }, [href, enabled, router]);
}
