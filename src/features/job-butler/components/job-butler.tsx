"use client";

import "./job-butler.css";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { attempt } from "@/platform/client/api";
import {
  type Application,
  type ApplicationChange,
  type ApplicationFields,
  ENDED,
  type Memory,
  type Overview,
  STATUS_LABEL,
  STATUSES,
  type Status,
} from "../domain/model";
import { Activity } from "./activity";
import { AddApplicationForm } from "./add-application";
import { butlerApi } from "./api";
import { EmptyDesk } from "./empty-desk";
import { Taste } from "./taste";
import { Today } from "./today";
import { useStillVisible } from "./use-still-visible";
import { type MapHandle, WorldMap } from "./world-map";

export type Viewer = { kind: "host" | "guest" | "e2e"; flagOn: boolean };

type Filters = {
  status: ReadonlySet<Status>;
  watch: boolean;
  fresh: boolean;
  open: boolean;
};
const NO_FILTERS: Filters = {
  status: new Set(),
  watch: false,
  fresh: false,
  open: false,
};

const LOGO = (
  <svg width="26" height="26" viewBox="0 0 26 26" aria-hidden="true">
    <circle cx="13" cy="13" r="12" fill="#ffb547" opacity=".35" />
    <circle cx="13" cy="13" r="7" fill="#ff8a3d" opacity=".7" />
    <circle
      cx="13"
      cy="13"
      r="3.2"
      fill="#fff3d6"
      stroke="#ff6a3d"
      strokeWidth="1.5"
    />
  </svg>
);

const outcome = async <T,>(
  write: () => Promise<T>,
  then: (value: T) => void,
) => {
  const result = await attempt(write);
  if (!result.ok) return result.error;
  then(result.value);
  return null;
};

/** Job Butler: the map, today's short list, the Taste and the log, for one Owner. */
export function JobButler({
  initial,
  viewer,
  today,
}: {
  initial: Overview;
  viewer: Viewer;
  today: string;
}) {
  const [data, setData] = useState(initial);
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [drafts, setDrafts] = useState<ReadonlyMap<string, number>>(new Map());
  const [toast, setToast] = useState<{
    text: string;
    undo?: () => void;
  } | null>(null);
  const toastTimer = useRef(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const map = useRef<MapHandle | null>(null);
  const bindMap = useCallback((h: MapHandle | null) => {
    map.current = h;
  }, []);

  useStillVisible("/butler", viewer.kind === "guest");

  const show = (text: string, undo?: () => void) => {
    setToast({ text, undo });
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 5000);
  };

  // A read in flight never undoes a write: each write bumps `writes`, a new
  // read aborts the one before, and a read that a write overtook is dropped.
  const writes = useRef(0);
  const reading = useRef<AbortController | null>(null);
  useEffect(() => () => reading.current?.abort(), []);

  /** The log and Today come from the server: read them again after a write. */
  const refresh = useCallback(() => {
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    const at = writes.current;
    butlerApi.overview(controller.signal).then(
      (next) => {
        if (!controller.signal.aborted && writes.current === at) setData(next);
      },
      () => {},
    );
  }, []);

  const putApp = (app: Application) => {
    writes.current += 1;
    setData((d) => ({
      ...d,
      applications: d.applications.some((a) => a.id === app.id)
        ? d.applications.map((a) => (a.id === app.id ? app : a))
        : [app, ...d.applications],
    }));
  };
  const putMemory = (m: Memory | null, id?: string) => {
    writes.current += 1;
    setData((d) => ({
      ...d,
      memories: m
        ? d.memories.some((x) => x.id === m.id)
          ? d.memories.map((x) => (x.id === m.id ? m : x))
          : [...d.memories, m]
        : d.memories.filter((x) => x.id !== id),
    }));
  };

  const apps = data.applications;
  const memories = useMemo(
    () =>
      data.memories.map((m) =>
        drafts.has(m.id) ? { ...m, weight: drafts.get(m.id) ?? m.weight } : m,
      ),
    [data.memories, drafts],
  );
  const visible = useMemo(
    () =>
      apps.filter(
        (a) =>
          (!filters.status.size || filters.status.has(a.status)) &&
          (!filters.watch || a.watch) &&
          (!filters.fresh || a.fresh) &&
          (!filters.open || a.open),
      ),
    [apps, filters],
  );
  const anyFilter =
    filters.status.size > 0 || filters.watch || filters.fresh || filters.open;

  const live = apps.filter((a) => !ENDED.has(a.status));
  const counts = Object.fromEntries(
    STATUSES.map((s) => [s, apps.filter((a) => a.status === s).length]),
  );

  const add = (fields: ApplicationFields) =>
    outcome(
      () => butlerApi.upsert(fields),
      ({ application, created }) => {
        putApp(application);
        refresh();
        show(
          created
            ? `${application.company} is on the map`
            : `${application.company} updated`,
        );
        requestAnimationFrame(() => map.current?.focus(application.country));
      },
    );
  const toggleWatch = (app: Application) =>
    outcome(
      () => butlerApi.update(app.id, { watch: !app.watch }),
      (a) => {
        putApp(a);
        refresh();
      },
    );
  const updateApp = (app: Application, change: ApplicationChange) =>
    outcome(
      () => butlerApi.update(app.id, change),
      (a) => {
        putApp(a);
        refresh();
      },
    );
  const archiveApp = (app: Application) =>
    outcome(
      () => butlerApi.archive(app.id),
      () => {
        writes.current += 1;
        setData((d) => ({
          ...d,
          applications: d.applications.filter((a) => a.id !== app.id),
        }));
        refresh();
        show(`Archived ${app.company}`);
      },
    );
  const markSeen = (app: Application) =>
    outcome(
      () => butlerApi.seen(app.id),
      (a) => {
        putApp(a);
        refresh();
      },
    );

  return (
    <div className="jb" data-theme="light">
      <div className="wrap">
        <header className="top">
          <div className="brand">
            {LOGO}
            Job Butler
          </div>
          {viewer.kind === "host" && (
            <span className="pill" title="The job_butler flag in site.flags">
              {viewer.flagOn ? (
                <>
                  <b>Visible</b> · flag on, Guests see their own desk
                </>
              ) : (
                <>
                  <b>Private</b> · hidden by flag
                </>
              )}
            </span>
          )}
          <span className="grow" />
          <span className="conn">
            <i className="off" />
            Claude not connected yet
            {data.settings.curatedAt
              ? ` · Curator ran ${new Date(data.settings.curatedAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`
              : ""}
          </span>
          <button
            type="button"
            className="btn"
            onClick={() => dialog.current?.showModal()}
          >
            Add a job
          </button>
        </header>

        <main>
          <section aria-label="Map of applications">
            {apps.length > 0 && (
              <div className="summary">
                <div className="figs">
                  <div className="fig">
                    <b>{live.length}</b>
                    <span>live applications</span>
                  </div>
                  <div className="fig">
                    <b>{new Set(live.map((a) => a.country)).size}</b>
                    <span>countries</span>
                  </div>
                  <button
                    type="button"
                    className="fig hot"
                    aria-pressed={filters.fresh}
                    onClick={() =>
                      setFilters((f) => ({ ...f, fresh: !f.fresh }))
                    }
                  >
                    <b>{apps.filter((a) => a.fresh).length}</b>
                    <span>new updates</span>
                  </button>
                  <button
                    type="button"
                    className="fig"
                    aria-pressed={filters.watch}
                    onClick={() =>
                      setFilters((f) => ({ ...f, watch: !f.watch }))
                    }
                  >
                    <b>{apps.filter((a) => a.watch).length}</b>
                    <span>on the watchlist</span>
                  </button>
                </div>
                {/* biome-ignore lint/a11y/useSemanticElements: a row of toggle buttons, not a form fieldset */}
                <div
                  className="filters"
                  role="group"
                  aria-label="Filter by status"
                >
                  {STATUSES.map((s) => (
                    <button
                      key={s}
                      type="button"
                      className="chip"
                      aria-pressed={filters.status.has(s)}
                      style={{ "--sc": `var(--s-${s})` } as React.CSSProperties}
                      onClick={() =>
                        setFilters((f) => {
                          const status = new Set(f.status);
                          if (!status.delete(s)) status.add(s);
                          return { ...f, status };
                        })
                      }
                    >
                      <i />
                      {STATUS_LABEL[s]} <small>{counts[s]}</small>
                    </button>
                  ))}
                  <button
                    type="button"
                    className="chip"
                    aria-pressed={filters.open}
                    onClick={() => setFilters((f) => ({ ...f, open: !f.open }))}
                  >
                    Posting open
                  </button>
                  {anyFilter && (
                    <button
                      type="button"
                      className="clear"
                      onClick={() => setFilters(NO_FILTERS)}
                    >
                      Clear
                    </button>
                  )}
                </div>
              </div>
            )}
            <WorldMap
              apps={visible}
              memories={memories}
              filtered={anyFilter}
              onWatch={toggleWatch}
              onSeen={markSeen}
              onUpdate={updateApp}
              onArchive={archiveApp}
              onEmptyBox={() => show("No countries inside that box")}
              handle={bindMap}
            >
              {apps.length === 0 && <EmptyDesk onAdd={add} />}
            </WorldMap>
          </section>

          {apps.length > 0 && data.digest && (
            <Today
              digest={data.digest}
              apps={apps}
              cap={data.settings.digestCap}
              today={today}
              onGo={(app) => {
                document
                  .querySelector(".jb .mapbox")
                  ?.scrollIntoView({ behavior: "smooth", block: "center" });
                map.current?.focus(app.country);
              }}
              onDone={markSeen}
            />
          )}

          <Taste
            memories={memories}
            apps={apps}
            onDraft={(id, weight) =>
              setDrafts((d) => {
                const next = new Map(d);
                if (weight === null) next.delete(id);
                else next.set(id, weight);
                return next;
              })
            }
            onTune={(m, change) =>
              outcome(
                () => butlerApi.tune(m.id, change),
                (saved) => {
                  putMemory(saved);
                  setDrafts((d) => {
                    const next = new Map(d);
                    next.delete(m.id);
                    return next;
                  });
                  refresh();
                },
              )
            }
            onForget={(m) =>
              outcome(
                () => butlerApi.forget(m.id),
                () => {
                  putMemory(null, m.id);
                  refresh();
                  show(
                    `Forgot "${m.body.length > 40 ? `${m.body.slice(0, 40)}…` : m.body}"`,
                    () => {
                      butlerApi.unforget(m.id).then(
                        (back) => {
                          putMemory(back);
                          refresh();
                        },
                        () => show("Couldn't bring it back. Try again."),
                      );
                    },
                  );
                },
              )
            }
            onRemember={(kind, body) =>
              outcome(
                () => butlerApi.remember({ kind, body }),
                (m) => {
                  putMemory(m);
                  refresh();
                },
              )
            }
          />

          <Activity events={data.activity} />
        </main>
        <footer className="foot">
          Job Butler is a Reljod Labs product. Your desk is yours alone: no one
          else sees what you track here.
        </footer>
      </div>

      <dialog
        ref={dialog}
        className="add-dialog"
        aria-labelledby="jb-add-title"
      >
        <h2 id="jb-add-title">Add a job</h2>
        <AddApplicationForm
          onAdd={add}
          onDone={() => dialog.current?.close()}
          onCancel={() => dialog.current?.close()}
        />
      </dialog>

      <output className={`toast${toast ? " on" : ""}`}>
        <span>{toast?.text}</span>
        {toast?.undo && (
          <button
            type="button"
            onClick={() => {
              toast.undo?.();
              setToast(null);
            }}
          >
            Undo
          </button>
        )}
      </output>
    </div>
  );
}
