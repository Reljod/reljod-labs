/*
 * Products are Reljod Labs' real tools, apart from the demos: each sits
 * behind a site flag and shows only to Hosts until its flag is on. With the
 * flag on, any visitor with Access (a Host, or a Guest on a live pass) can
 * open it, and sees only their own data.
 */
export type Product = {
  /** The `site.flags` key that shows it. */
  flag: string;
  name: string;
  href: string;
  blurb: string;
};

export const PRODUCTS = [
  {
    flag: "job_butler",
    name: "Job Butler",
    href: "/butler",
    blurb:
      "Your job search on a world map. Claude keeps it current over MCP; a small Curator keeps today's list short.",
  },
] as const satisfies readonly Product[];

export type ProductFlag = (typeof PRODUCTS)[number]["flag"];

export type VisibleProducts = { products: Product[] };
