/** One country on the map, built from `public/job-butler/world.json`. */
export type Country = {
  id: string;
  name: string;
  /** SVG path data, one per landmass, in the map's 1000 x 500 space. */
  paths: string[];
  /** Where its lantern and badge sit: the centre of its largest landmass. */
  centre: [number, number];
};

export type World = { countries: Map<string, Country> };

type Raw = { id: string; n: string; d: string; c: [number, number] };

let loading: Promise<World> | null = null;

/** The world map, fetched once per page (a static file the browser caches). */
export function loadWorld(): Promise<World> {
  loading ??= fetch("/job-butler/world.json")
    .then((r) => {
      if (!r.ok) throw new Error(`world.json: ${r.status}`);
      return r.json() as Promise<Raw[]>;
    })
    .then(build)
    .catch((error) => {
      loading = null;
      throw error;
    });
  return loading;
}

const names =
  typeof Intl !== "undefined" && "DisplayNames" in Intl
    ? new Intl.DisplayNames(["en"], { type: "region" })
    : null;

/** A country's name in English, from its ISO code. */
export function countryName(code: string, fallback = code) {
  if (!/^[A-Z]{2}$/.test(code)) return fallback;
  try {
    return names?.of(code) ?? fallback;
  } catch {
    return fallback;
  }
}

function build(raw: Raw[]): World {
  const countries = new Map<string, Country & { biggest: number }>();
  for (const r of raw) {
    let c = countries.get(r.id);
    if (!c) {
      c = {
        id: r.id,
        name: countryName(r.id, r.n),
        paths: [],
        centre: r.c,
        biggest: 0,
      };
      countries.set(r.id, c);
    }
    c.paths.push(r.d);
    if (r.d.length > c.biggest) {
      c.biggest = r.d.length;
      c.centre = r.c;
    }
  }
  return { countries };
}
