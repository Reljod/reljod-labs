import { Hanken_Grotesk } from "next/font/google";
import type { ReactNode } from "react";

const hanken = Hanken_Grotesk({
  subsets: ["latin"],
  weight: ["300", "400", "500", "600", "700"],
  variable: "--font-hanken",
  display: "swap",
});

/** Job Butler's own type: a product, drawn apart from the demos' Colonnade look. */
export default function JobButlerLayout({ children }: { children: ReactNode }) {
  return <div className={hanken.variable}>{children}</div>;
}
