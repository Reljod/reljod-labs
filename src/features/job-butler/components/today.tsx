"use client";

import { useMemo, useState } from "react";
import { byPressure, candidates } from "../domain/attention";
import { type Application, type Digest, STATUS_LABEL } from "../domain/model";
import { useWrite } from "./use-write";

type Card = { applicationId: string; why: string; act: string };

/**
 * Today: the Curator's short list, never more than the cap. What it held
 * back is one click away, and pulling one in warns when it goes over.
 */
export function Today(props: {
  digest: Digest;
  apps: Application[];
  cap: number;
  today: string;
  onGo(app: Application): void;
  onDone(app: Application): Promise<string | null>;
}) {
  const { digest, apps, cap, today } = props;
  const byId = useMemo(() => new Map(apps.map((a) => [a.id, a])), [apps]);
  const [later, setLater] = useState<ReadonlySet<string>>(new Set());
  const [done, setDone] = useState<ReadonlySet<string>>(new Set());
  const [pulled, setPulled] = useState<Card[]>([]);
  const [heldOpen, setHeldOpen] = useState(false);

  // A pick sent Later and then pulled back in shows once.
  const cards = [...digest.picks, ...pulled].filter(
    (c, i, all) =>
      byId.has(c.applicationId) &&
      !later.has(c.applicationId) &&
      !done.has(c.applicationId) &&
      all.findIndex((x) => x.applicationId === c.applicationId) === i,
  );
  const shown = new Set(cards.map((c) => c.applicationId));
  const held = candidates(apps, today)
    .sort(byPressure(today))
    .filter((a) => !shown.has(a.id) && !done.has(a.id));
  const over = cards.length > cap;

  return (
    <section className="block" aria-labelledby="jb-today">
      <div className="bh">
        <h2 id="jb-today">Today</h2>
        <p className="sub">
          {digest.model
            ? "Picked by the Curator from your updates. Everything else waits."
            : "The most pressing updates, up to your budget. Everything else waits."}
        </p>
        <div className={`meter${over ? " over" : ""}`}>
          {Array.from({ length: Math.max(cap, cards.length) }, (_, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the meter's segments are positions
            <i key={i} className={i < cards.length ? "on" : ""} />
          ))}
          <span>
            {over
              ? `${cards.length} of ${cap}: over budget`
              : `${cards.length} of ${cap}`}
          </span>
        </div>
      </div>
      <div className="today">
        {cards.map((c) => {
          const app = byId.get(c.applicationId);
          return app ? (
            <TodayCard
              key={c.applicationId}
              card={c}
              app={app}
              onGo={props.onGo}
              onDone={async () => {
                const error = await props.onDone(app);
                if (!error)
                  setTimeout(() => setDone((s) => new Set(s).add(app.id)), 450);
                return error;
              }}
              onLater={() => setLater((s) => new Set(s).add(app.id))}
            />
          ) : null;
        })}
        {!cards.length && (
          <div className="card calm">
            <b>That's all for today.</b>Nothing else needs you. Claude and the
            Curator keep watching.
          </div>
        )}
        <div className="card heldcard">
          <div>
            <b>{held.length}</b>
            <div className="sub">held back so you aren't flooded</div>
          </div>
          <button
            type="button"
            className="btn"
            aria-expanded={heldOpen}
            onClick={() => setHeldOpen((o) => !o)}
          >
            {heldOpen ? "Hide" : "Show"} held back
          </button>
        </div>
      </div>
      <div className={`heldlist${heldOpen ? " open" : ""}`}>
        <div>
          <div className="hl">
            {held.length ? (
              held.map((a) => (
                <div key={a.id} className="card hb">
                  <div>
                    <b>{a.company}</b>
                    <span>
                      {later.has(a.id)
                        ? "You moved this to later"
                        : (a.nextStep ??
                          `${a.role}: ${STATUS_LABEL[a.status]}`)}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      setLater((s) => {
                        const n = new Set(s);
                        n.delete(a.id);
                        return n;
                      });
                      setPulled((p) => [
                        ...p.filter((c) => c.applicationId !== a.id),
                        {
                          applicationId: a.id,
                          why: a.nextStep ?? `${a.role}: worth a look`,
                          act: "Done",
                        },
                      ]);
                    }}
                  >
                    Pull in
                  </button>
                </div>
              ))
            ) : (
              <p className="sub">Nothing held back.</p>
            )}
          </div>
          <p className="warn" aria-live="polite">
            {over
              ? `That's ${cards.length} today, over your budget of ${cap}.`
              : ""}
          </p>
        </div>
      </div>
    </section>
  );
}

function TodayCard(props: {
  card: Card;
  app: Application;
  onGo(app: Application): void;
  onDone(): Promise<string | null>;
  onLater(): void;
}) {
  const { card, app } = props;
  const write = useWrite();
  const [leaving, setLeaving] = useState<"" | "done" | "later">("");
  return (
    <div className={`tc${leaving ? ` ${leaving}` : ""}`}>
      <div className="card">
        <div className="who">
          <span>
            {app.company}
            {app.city ? ` · ${app.city}` : ""}
          </span>
          <span
            className="st"
            style={{ "--sc": `var(--s-${app.status})` } as React.CSSProperties}
          >
            {STATUS_LABEL[app.status]}
          </span>
        </div>
        <button type="button" className="why" onClick={() => props.onGo(app)}>
          {card.why}
        </button>
        <div className="acts">
          <button
            type="button"
            className="btn pri"
            disabled={write.pending}
            onClick={() =>
              write.run(async () => {
                const error = await props.onDone();
                if (!error) setLeaving("done");
                return error;
              })
            }
          >
            {write.pending ? "Saving…" : card.act}
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              setLeaving("later");
              setTimeout(props.onLater, 450);
            }}
          >
            Later
          </button>
        </div>
        {write.error && <p className="err">{write.error}</p>}
      </div>
    </div>
  );
}
