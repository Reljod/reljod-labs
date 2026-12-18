"use client";

import { useCallback, useState } from "react";
import { fitWith } from "../domain/fit";
import {
  type Application,
  type ApplicationChange,
  type Memory,
  STATUS_LABEL,
  STATUSES,
  STEPS,
} from "../domain/model";
import { shortDate } from "./format";
import { useWrite } from "./use-write";

const STAR = (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="M12 3l2.7 5.6 6.1.8-4.5 4.2 1.1 6.1L12 16.8l-5.4 2.9 1.1-6.1-4.5-4.2 6.1-.8z" />
  </svg>
);

type Actions = {
  memories: Memory[];
  onWatch(app: Application): Promise<string | null>;
  onSeen(app: Application): Promise<string | null>;
  onUpdate(app: Application, change: ApplicationChange): Promise<string | null>;
  onArchive(app: Application): Promise<string | null>;
  onResize(): void;
};

/** The panel's list: updates first, then each status in order. */
export function PanelRows({
  apps,
  ...actions
}: { apps: Application[] } & Actions) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const toggle = (id: string) => {
    setExpanded((s) => {
      const next = new Set(s);
      if (!next.delete(id)) next.add(id);
      return next;
    });
    actions.onResize();
  };
  const fresh = apps.filter((a) => a.fresh);
  const rest = apps.filter((a) => !a.fresh);
  const row = (a: Application) => (
    <Row
      key={a.id}
      app={a}
      open={expanded.has(a.id)}
      toggle={toggle}
      {...actions}
    />
  );
  return (
    <div className="pbody">
      {fresh.length > 0 && (
        <>
          <div className="grp up">
            <span>Has updates</span>
            <span>{fresh.length}</span>
          </div>
          {fresh.map(row)}
        </>
      )}
      {STATUSES.map((s) => {
        const list = rest.filter((a) => a.status === s);
        if (!list.length) return null;
        return (
          <div key={s}>
            <div className="grp">
              <span>{STATUS_LABEL[s]}</span>
              <span>{list.length}</span>
            </div>
            {list.map(row)}
          </div>
        );
      })}
    </div>
  );
}

function Timeline({ app }: { app: Application }) {
  const at = STEPS.indexOf(app.status as (typeof STEPS)[number]);
  return (
    <div className="tl">
      {STEPS.map((s, i) => {
        if (app.status === "watching")
          return <div key={s}>{STATUS_LABEL[s]}</div>;
        if (app.status === "rejected" || app.status === "closed")
          return (
            <div key={s} className={i < 2 ? "on" : i === 3 ? "end" : ""}>
              {i === 3 ? STATUS_LABEL[app.status] : STATUS_LABEL[s]}
            </div>
          );
        return (
          <div key={s} className={i < at ? "on" : i === at ? "cur" : ""}>
            {STATUS_LABEL[s]}
          </div>
        );
      })}
    </div>
  );
}

function Row({
  app,
  open,
  toggle,
  memories,
  onWatch,
  onSeen,
  onUpdate,
  onArchive,
}: { app: Application; open: boolean; toggle(id: string): void } & Actions) {
  const watch = useWrite();
  const seen = useWrite();
  const change = useWrite();
  const archive = useWrite();
  // The confirm exists only while it asks, so closed rows carry no dialog.
  const [asking, setAsking] = useState(false);
  const confirm = useCallback((el: HTMLDialogElement | null) => {
    if (el && !el.open) el.showModal();
  }, []);
  return (
    <div className={`row${open ? " ex" : ""}`}>
      <div className="rh">
        <button
          type="button"
          className="rb"
          aria-expanded={open}
          onClick={() => toggle(app.id)}
        >
          <span className="co">
            {app.fresh && <i role="img" aria-label="New update" />}
            {app.company}
          </span>
          <span
            className="st"
            style={{ "--sc": `var(--s-${app.status})` } as React.CSSProperties}
          >
            {STATUS_LABEL[app.status]}
          </span>
          <span className="ro">{app.role}</span>
          <span className="ci">{app.city ?? ""}</span>
        </button>
        <button
          type="button"
          className="wt"
          aria-pressed={app.watch}
          disabled={watch.pending}
          aria-label={`${app.watch ? "Remove from" : "Add to"} watchlist: ${app.company}`}
          onClick={() => watch.run(() => onWatch(app))}
        >
          {STAR}
        </button>
      </div>
      {watch.error && (
        <p className="err" style={{ padding: "0 12px 8px" }}>
          {watch.error}
        </p>
      )}
      <div className="xp">
        <div>
          <div className="xin">
            <div className="tags">
              <span className={`tag ${app.open ? "ok" : "cl"}`}>
                {app.open ? "Posting open" : "Posting closed"}
              </span>
              {app.workMode && (
                <span className="tag">
                  {app.workMode[0].toUpperCase() + app.workMode.slice(1)}
                </span>
              )}
              {app.pay && <span className="tag">{app.pay}</span>}
              {/* Fit is the Curator's score; until it has one, none is shown. */}
              {app.fit !== null && (
                <span className="tag">Fit {fitWith(app, memories)}</span>
              )}
            </div>
            {app.nextStep && (
              <div className="next">
                <b>Next</b>
                <span>
                  {app.nextStep}
                  {app.nextOn ? ` · ${shortDate(app.nextOn)}` : ""}
                </span>
              </div>
            )}
            {app.note && <p>{app.note}</p>}
            <Timeline app={app} />
            <div className="meta">
              {app.appliedOn
                ? `Applied ${shortDate(app.appliedOn)}`
                : "Not applied yet"}{" "}
              · updated {shortDate(app.changedAt)}
              {app.sourceUrl && (
                <>
                  {" · "}
                  <a
                    href={app.sourceUrl}
                    target="_blank"
                    rel="noreferrer noopener"
                  >
                    posting
                  </a>
                </>
              )}
            </div>
            <div className="acts">
              <label>
                <span>Status</span>
                <select
                  value={app.status}
                  disabled={change.pending}
                  onChange={(e) => {
                    const status = e.currentTarget
                      .value as Application["status"];
                    change.run(() => onUpdate(app, { status }));
                  }}
                >
                  {STATUSES.map((s) => (
                    <option key={s} value={s}>
                      {STATUS_LABEL[s]}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                className="btn"
                disabled={change.pending}
                onClick={() =>
                  change.run(() => onUpdate(app, { open: !app.open }))
                }
              >
                {change.pending
                  ? "Saving…"
                  : app.open
                    ? "Mark posting closed"
                    : "Mark posting open"}
              </button>
              {app.fresh && (
                <button
                  type="button"
                  className="btn"
                  disabled={seen.pending}
                  onClick={() => seen.run(() => onSeen(app))}
                >
                  {seen.pending ? "Marking…" : "Mark seen"}
                </button>
              )}
              <button
                type="button"
                className="btn"
                onClick={() => setAsking(true)}
              >
                Archive
              </button>
            </div>
            {(change.error || seen.error) && (
              <p className="err">{change.error ?? seen.error}</p>
            )}
            {asking && (
              <dialog
                ref={confirm}
                onClose={() => setAsking(false)}
                className="add-dialog"
                aria-labelledby={`archive-${app.id}`}
              >
                <h2 id={`archive-${app.id}`}>Archive {app.company}?</h2>
                <p>
                  {app.role} leaves the map and the lists. It stays in the
                  Activity, and is cleared for good 30 days after archiving.
                </p>
                {archive.error && <p className="err">{archive.error}</p>}
                <div className="acts">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => setAsking(false)}
                  >
                    Keep it
                  </button>
                  <button
                    type="button"
                    className="btn pri"
                    disabled={archive.pending}
                    onClick={async () => {
                      const failure = await archive.run(() => onArchive(app));
                      if (!failure) setAsking(false);
                    }}
                  >
                    {archive.pending ? "Archiving…" : "Archive"}
                  </button>
                </div>
              </dialog>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
