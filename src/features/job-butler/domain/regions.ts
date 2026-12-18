/*
 * Names for an area of the map: one country by its own name, several in one
 * region by the region, otherwise a count. Codes are ISO 3166-1 alpha-2.
 */
const REGIONS: Record<string, string> = {
  "North America": "US CA MX GL PM BM",
  "Central America and the Caribbean":
    "GT BZ SV HN NI CR PA CU JM HT DO PR BS TC KY VG VI AI AG KN MS DM LC VC BB GD TT AW CW SX MF BL",
  "South America": "CO VE GY SR EC PE BO BR PY UY AR CL FK GS",
  Europe:
    "GB IE IS NO SE FI DK EE LV LT PL DE NL BE LU FR MC AD ES PT IT SM VA MT CH LI AT CZ SK HU SI HR BA RS ME MK AL GR BG RO MD UA BY RU CY JE GG IM FO AX",
  "Middle East": "TR SY LB IL PS JO IQ IR SA KW BH QA AE OM YE",
  Africa:
    "MA DZ TN LY EG EH MR ML NE TD SD SS ER ET DJ SO KE UG RW BI TZ MZ MW ZM ZW BW NA ZA LS SZ MG MU SC KM AO CD CG GA GQ CM CF NG BJ TG GH CI LR SL GN GW SN GM CV BF ST SH",
  "Central Asia": "KZ UZ TM KG TJ AF",
  "South Asia": "IN PK BD LK NP BT MV IO",
  "East Asia": "CN JP KR KP MN TW HK MO",
  "Southeast Asia": "TH VN LA KH MM MY SG ID PH BN TL",
  Oceania:
    "AU NZ PG FJ SB VU NC PF WS TO KI TV NR PW FM MH MP GU AS CK NU PN NF HM WF",
  Caucasus: "GE AM AZ",
};

const REGION_OF: Record<string, string> = Object.fromEntries(
  Object.entries(REGIONS).flatMap(([region, codes]) =>
    codes.split(" ").map((code) => [code, region]),
  ),
);

export const regionOf = (code: string): string | null =>
  REGION_OF[code] ?? null;

/** What to call a set of countries in the panel's heading. */
export function areaName(
  codes: readonly string[],
  nameOf: (code: string) => string,
  withApplications: ReadonlySet<string>,
): string {
  if (codes.length === 1) return nameOf(codes[0]);
  const lit = codes.filter((c) => withApplications.has(c));
  const use = lit.length ? lit : codes;
  if (use.length === 1) return nameOf(use[0]);
  const regions = new Set(use.map(regionOf));
  const [only] = regions;
  return regions.size === 1 && only ? only : `${use.length} countries`;
}
