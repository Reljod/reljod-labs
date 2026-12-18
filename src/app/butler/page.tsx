import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { requireOwner } from "@/features/access/server/gate";
import { JobButler } from "@/features/job-butler/components/job-butler";
import { JobButlerSkeleton } from "@/features/job-butler/components/skeleton";
import { jobButler } from "@/features/job-butler/server/container";
import { flagsOn } from "@/features/products/server/visibility";
import { currentRequest } from "@/platform/request/current";

export const metadata: Metadata = {
  title: "Job Butler",
  description: "Your job search on a world map, kept current by Claude.",
  robots: { index: false, follow: false },
};

/*
 * Job Butler is a product, not a demo: gated like one (the proxy, here, and
 * every route), and 404 for anyone but a Host while its `site.flags` row is
 * off. Each Owner reads only their own desk, so a new one starts blank.
 */
export default function JobButlerPage() {
  return (
    <Suspense fallback={<JobButlerSkeleton />}>
      <JobButlerWithData />
    </Suspense>
  );
}

async function JobButlerWithData() {
  const [{ access, owner }, { mode }] = await Promise.all([
    requireOwner(),
    currentRequest(),
  ]);
  // The flag and the desk are read together, once; the desk only shows if
  // the flag lets this visitor in (a Host and the e2e suite always may).
  // Unreadable flags fail closed.
  const [flags, initial] = await Promise.all([
    flagsOn(["job_butler"]).catch(() => new Set<string>()),
    jobButler(mode).overview(owner),
  ]);
  const flagOn = flags.has("job_butler");
  if (!flagOn && access.kind === "guest") notFound();
  return (
    <JobButler
      initial={initial}
      viewer={{ kind: access.kind, flagOn }}
      today={new Date().toISOString().slice(0, 10)}
    />
  );
}
