"use client";

import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { fitWith } from "../domain/fit";
import {
  type Application,
  type ApplicationChange,
  type Memory,
  STATUS_LABEL,
  STATUSES,
} from "../domain/model";
import { areaName, regionOf } from "../domain/regions";
import { type Lit, MapEngine } from "./map-engine";
import { PanelRows } from "./panel-rows";
import { loadWorld, type World } from "./world";

export type LightBy = "count" | "fit" | "fresh";

const SCALE: Record<LightBy, [string, string]> = {
  count: ["Fewer", "More"],
  fit: ["Weaker fit", "Strong fit"],
  fresh: ["Quiet", "Just moved"],
};

const RECENT_MS = 3 * 86_400_000;

function lightOf(apps: Application[], memories: Memory[], by: LightBy) {
  const per = new Map<string, Application[]>();
  for (const a of apps) per.set(a.country, [...(per.get(a.country) ?? []), a]);
  const now = Date.now();
  const value = (list: Application[]) =>
    by === "count"
      ? list.length
      : by === "fit"
        ? Math.max(...list.map((a) => fitWith(a, memories)))
        : list.filter((a) => a.fresh).length +
          list.filter((a) => now - Date.parse(a.changedAt) < RECENT_MS).length *
            0.35;
  const values = new Map([...per].map(([id, list]) => [id, value(list)]));
  const lo = by === "fit" ? 40 : 0;
  const hi = by === "fit" ? 95 : Math.max(1, ...values.values());
  const lit = new Map<string, Lit>();
  for (const [id, list] of per) {
    const v = values.get(id) ?? 0;
    lit.set(id, {
      n: list.length,
      fresh: list.filter((a) => a.fresh).length,
      t: Math.max(0.08, Math.min(1, (v - lo) / (hi - lo))),
      tip: STATUSES.flatMap((s) => {
        const n = list.filter((a) => a.status === s).length;
        return n ? [[STATUS_LABEL[s], n] as [string, number]] : [];
      }),
    });
  }
  return lit;
}

export type MapHandle = { focus(country: string): void };

export function WorldMap(props: {
  apps: Application[];
  memories: Memory[];
  filtered: boolean;
  onWatch(app: Application): Promise<string | null>;
  onSeen(app: Application): Promise<string | null>;
  onUpdate(app: Application, change: ApplicationChange): Promise<string | null>;
  onArchive(app: Application): Promise<string | null>;
  onEmptyBox(): void;
  handle?: (h: MapHandle | null) => void;
  /** Laid over the map: the empty state. */
  children?: ReactNode;
}) {
  const { apps, memories, filtered, handle } = props;
  const box = useRef<HTMLDivElement>(null);
  const svg = useRef<SVGSVGElement>(null);
  const badges = useRef<HTMLDivElement>(null);
  const selrect = useRef<HTMLDivElement>(null);
  const tip = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLElement>(null);
  const ctrls = useRef<HTMLDivElement>(null);
  const lightby = useRef<HTMLDivElement>(null);
  const hint = useRef<HTMLDivElement>(null);
  const engine = useRef<MapEngine | null>(null);
  const emptyBox = useRef(props.onEmptyBox);
  emptyBox.current = props.onEmptyBox;

  const [world, setWorld] = useState<World | null>(null);
  const [failed, setFailed] = useState(false);
  const [by, setBy] = useState<LightBy>("count");
  const [selection, setSelection] = useState<string[] | null>(null);
  const [tool, setTool] = useState(false);

  useEffect(() => {
    let live = true;
    loadWorld().then(
      (w) => live && setWorld(w),
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    const els = {
      box: box.current,
      svg: svg.current,
      badges: badges.current,
      selrect: selrect.current,
      tip: tip.current,
      panel: panel.current,
      ctrls: ctrls.current,
      lightby: lightby.current,
      hint: hint.current,
    };
    if (!world || Object.values(els).some((el) => !el)) return;
    const e = new MapEngine(
      els as Required<{
        [K in keyof typeof els]: NonNullable<(typeof els)[K]>;
      }>,
      world,
      {
        select: setSelection,
        tool: setTool,
        empty: () => emptyBox.current(),
      },
    );
    engine.current = e;
    handle?.({ focus: (country) => e.focus([country]) });
    return () => {
      handle?.(null);
      e.destroy();
      engine.current = null;
    };
  }, [world, handle]);

  // Keyboard focus follows the panel: into it when an area opens, and back
  // to the badge that opened it (or the map) when it closes. Badges are
  // redrawn as the view moves, so they are found again by their countries.
  const opener = useRef<string | null>(null);
  // The badge last focused opened the panel; picked by mouse or box, there
  // is no badge to go back to.
  useEffect(() => {
    const remember = (e: FocusEvent) => {
      opener.current = (e.target as HTMLElement).dataset.ids ?? null;
    };
    const forget = () => {
      opener.current = null;
    };
    const [map, marks] = [svg.current, badges.current];
    marks?.addEventListener("focusin", remember);
    map?.addEventListener("pointerdown", forget);
    return () => {
      marks?.removeEventListener("focusin", remember);
      map?.removeEventListener("pointerdown", forget);
    };
  }, []);
  const opened = selection !== null;
  useEffect(() => {
    if (opened) {
      requestAnimationFrame(() => panel.current?.focus());
      return;
    }
    const inside =
      document.activeElement === document.body ||
      panel.current?.contains(document.activeElement);
    if (!inside) return;
    const back = opener.current
      ? badges.current?.querySelector<HTMLElement>(
          `[data-ids="${CSS.escape(opener.current)}"]`,
        )
      : null;
    (back ?? ctrls.current?.querySelector<HTMLElement>("button"))?.focus();
  }, [opened]);

  const lit = useMemo(() => lightOf(apps, memories, by), [apps, memories, by]);
  useEffect(() => {
    if (world) engine.current?.light(lit);
  }, [lit, world]);

  const selected = useMemo(() => {
    if (!selection) return null;
    const ids = new Set(selection);
    const list = apps.filter((a) => ids.has(a.country));
    const countries = new Set(list.map((a) => a.country));
    const nameOf = (c: string) => world?.countries.get(c)?.name ?? c;
    return {
      ids: selection,
      list,
      title: areaName(selection, nameOf, countries),
      sub: list.length
        ? countries.size > 1
          ? `${countries.size} countries with applications`
          : selection.length > 1
            ? `${selection.length} countries in this area`
            : (regionOf(selection[0]) ?? "")
        : "",
    };
  }, [selection, apps, world]);

  // The panel's height changes with its rows: find it a free spot again.
  useEffect(() => {
    if (selected) requestAnimationFrame(() => engine.current?.place());
  }, [selected]);

  const [lo, hi] = SCALE[by];
  return (
    <div className="mapbox" ref={box}>
      <svg
        className="map"
        ref={svg}
        role="img"
        aria-label="World map: countries glow by number of job applications"
      />
      {!world && (
        <div className="loading">
          {failed
            ? "The map didn't load. Refresh to try again."
            : "Drawing the map…"}
        </div>
      )}
      <div className="badges" ref={badges} />
      <div className="selrect" ref={selrect} />
      {/* biome-ignore lint/a11y/useSemanticElements: a row of toggle buttons, not a form fieldset */}
      <div className="ctrls" ref={ctrls} role="group" aria-label="Map controls">
        <button
          type="button"
          aria-label="Zoom in"
          onClick={() => engine.current?.zoomIn()}
        >
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="M12 5v14M5 12h14" />
          </svg>
        </button>
        <button
          type="button"
          aria-label="Zoom out"
          onClick={() => engine.current?.zoomOut()}
        >
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="M5 12h14" />
          </svg>
        </button>
        <button
          type="button"
          aria-label="Show the whole world"
          onClick={() => engine.current?.reset()}
        >
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="9" />
            <path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18" />
          </svg>
        </button>
        <hr />
        <button
          type="button"
          aria-pressed={tool}
          aria-label="Select an area"
          onClick={() => engine.current?.setTool(!engine.current.tool)}
        >
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3M10 4h4M10 20h4M4 10v4M20 10v4" />
          </svg>
        </button>
      </div>
      <div className="lightby" ref={lightby}>
        {/* biome-ignore lint/a11y/useSemanticElements: a row of toggle buttons, not a form fieldset */}
        <div className="seg" role="group" aria-label="Light the map by">
          {(["count", "fit", "fresh"] as const).map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={by === m}
              onClick={() => setBy(m)}
            >
              {m === "count" ? "Count" : m === "fit" ? "Best fit" : "Fresh"}
            </button>
          ))}
        </div>
        <span className="scale" aria-hidden="true">
          <span>{lo}</span>
          <i />
          <span>{hi}</span>
        </span>
      </div>
      <div className="hint" ref={hint}>
        Hold <kbd>Shift</kbd> and drag to select an area
      </div>
      <div className="tip" ref={tip} role="tooltip" />
      <aside
        className="panel"
        ref={panel}
        aria-label="Selected area"
        tabIndex={-1}
      >
        {selected && (
          <>
            <div className="ph">
              <div>
                <h3>{selected.title}</h3>
                {selected.sub && <p>{selected.sub}</p>}
              </div>
              <button
                type="button"
                className="x"
                aria-label="Close panel"
                onClick={() => engine.current?.close()}
              >
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.4"
                  strokeLinecap="round"
                  aria-hidden="true"
                >
                  <path d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>
            </div>
            {selected.list.length ? (
              <>
                <div className="pstats">
                  <div>
                    <b>{selected.list.length}</b>
                    <span>Total</span>
                  </div>
                  <div className="hot">
                    <b>{selected.list.filter((a) => a.fresh).length}</b>
                    <span>New</span>
                  </div>
                  <div>
                    <b>
                      {
                        selected.list.filter(
                          (a) =>
                            a.status === "interview" || a.status === "offer",
                        ).length
                      }
                    </b>
                    <span>Late stage</span>
                  </div>
                  <div>
                    <b>{selected.list.filter((a) => a.watch).length}</b>
                    <span>Watched</span>
                  </div>
                </div>
                <PanelRows
                  apps={selected.list}
                  memories={memories}
                  onWatch={props.onWatch}
                  onSeen={props.onSeen}
                  onUpdate={props.onUpdate}
                  onArchive={props.onArchive}
                  onResize={() =>
                    setTimeout(() => engine.current?.place(), 380)
                  }
                />
              </>
            ) : (
              <div className="empty">
                <p>
                  No applications here
                  {filtered ? " with these filters" : " yet"}.
                </p>
                <p>
                  Ask Claude:{" "}
                  <span className="mono">
                    find roles in {selected.title} for me
                  </span>
                </p>
              </div>
            )}
          </>
        )}
      </aside>
      {props.children}
    </div>
  );
}
