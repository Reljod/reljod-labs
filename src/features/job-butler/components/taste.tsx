"use client";

import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { fitWith } from "../domain/fit";
import {
  type Application,
  ENDED,
  type Memory,
  type MemoryKind,
} from "../domain/model";
import { useWrite } from "./use-write";

const KINDS: [MemoryKind, string][] = [
  ["want", "Wants"],
  ["avoid", "Avoids"],
  ["rule", "Rules"],
];

const SOURCE = { you: "You", claude: "Claude", curator: "Curator" } as const;

const PIN = (
  <svg
    width="17"
    height="17"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M9 3h6l-1 6 4 4H6l4-4zM12 13v8" />
  </svg>
);
const BIN = (
  <svg
    width="17"
    height="17"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    aria-hidden="true"
  >
    <path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" />
  </svg>
);

/**
 * Taste: what the Curator remembers, and the open roles ranked by it. A
 * slider re-ranks at once (`fitWith`); the weight is saved when it settles.
 */
export function Taste(props: {
  memories: Memory[];
  apps: Application[];
  onDraft(id: string, weight: number | null): void;
  onTune(
    m: Memory,
    change: { weight?: number; pinned?: boolean },
  ): Promise<string | null>;
  onForget(m: Memory): Promise<string | null>;
  onRemember(kind: MemoryKind, body: string): Promise<string | null>;
}) {
  const { memories, apps } = props;
  return (
    <section className="block" aria-labelledby="jb-taste">
      <div className="bh">
        <h2 id="jb-taste">Taste</h2>
        <p className="sub">
          What the Curator remembers about you. Move a weight and the ranking
          and map follow.
        </p>
      </div>
      <div className="taste">
        <div className="card">
          {memories.length === 0 && (
            <p className="sub">
              Nothing remembered yet. Tell it what you want, avoid, or never
              budge on. Once Claude is connected, it adds to this as you talk.
            </p>
          )}
          {KINDS.map(([kind, label]) => {
            const list = memories
              .filter((m) => m.kind === kind)
              .sort(
                (a, b) =>
                  Number(b.pinned) - Number(a.pinned) || b.weight - a.weight,
              );
            if (!list.length) return null;
            return (
              <Fragment key={kind}>
                <div className="kind">{label}</div>
                <div className="mem">
                  {list.map((m) => (
                    <MemoryRow key={m.id} memory={m} {...props} />
                  ))}
                </div>
              </Fragment>
            );
          })}
          <AddMemory onRemember={props.onRemember} />
        </div>
        <div className="card">
          <div className="kind">Open roles, ranked by your taste</div>
          <Ranking apps={apps} memories={memories} />
        </div>
      </div>
    </section>
  );
}

function MemoryRow({
  memory: m,
  onDraft,
  onTune,
  onForget,
}: {
  memory: Memory;
  onDraft(id: string, weight: number | null): void;
  onTune(
    m: Memory,
    change: { weight?: number; pinned?: boolean },
  ): Promise<string | null>;
  onForget(m: Memory): Promise<string | null>;
}) {
  const pin = useWrite();
  const forget = useWrite();
  const weight = useWrite();
  const [out, setOut] = useState(false);
  const timer = useRef(0);
  const v = (m.weight / 5) * 100;
  return (
    <div className={`m ${m.kind}${out ? " out" : ""}`}>
      <p>{m.body}</p>
      <div className="ra">
        <button
          type="button"
          className="ico"
          aria-pressed={m.pinned}
          disabled={pin.pending}
          aria-label={`${m.pinned ? "Unpin" : "Pin"}: ${m.body}`}
          onClick={() => pin.run(() => onTune(m, { pinned: !m.pinned }))}
        >
          {PIN}
        </button>
        <button
          type="button"
          className="ico"
          disabled={forget.pending}
          aria-label={`Forget: ${m.body}`}
          onClick={() =>
            forget.run(async () => {
              setOut(true);
              const error = await onForget(m);
              if (error) setOut(false);
              return error;
            })
          }
        >
          {BIN}
        </button>
      </div>
      {m.kind === "rule" ? (
        <small>{SOURCE[m.source]} · always on</small>
      ) : (
        <>
          <label className="w">
            <span className="sr">Weight for {m.body}</span>
            <input
              type="range"
              min={1}
              max={5}
              step={1}
              defaultValue={m.weight}
              style={{ "--v": `${v}%` } as React.CSSProperties}
              onChange={(e) => {
                const value = Number(e.target.value);
                e.target.style.setProperty("--v", `${(value / 5) * 100}%`);
                const out = e.target.nextElementSibling;
                if (out) out.textContent = String(value);
                onDraft(m.id, value);
                window.clearTimeout(timer.current);
                timer.current = window.setTimeout(async () => {
                  const error = await weight.run(() =>
                    onTune(m, { weight: value }),
                  );
                  if (error) onDraft(m.id, null);
                }, 600);
              }}
            />
            <output>{m.weight}</output>
          </label>
          <small>
            {SOURCE[m.source]}
            {m.pinned ? " · pinned, never fades" : ""}
            {weight.error ? ` · ${weight.error}` : ""}
          </small>
        </>
      )}
      {(pin.error || forget.error) && (
        <p className="err">{pin.error ?? forget.error}</p>
      )}
    </div>
  );
}

function AddMemory({
  onRemember,
}: {
  onRemember(kind: MemoryKind, body: string): Promise<string | null>;
}) {
  const write = useWrite();
  const [body, setBody] = useState("");
  const [kind, setKind] = useState<MemoryKind>("want");
  return (
    <form
      className="add"
      onSubmit={(e) => {
        e.preventDefault();
        const text = body.trim();
        if (!text) return;
        write.run(async () => {
          const error = await onRemember(kind, text);
          if (!error) setBody("");
          return error;
        });
      }}
    >
      <label htmlFor="jb-add-memory" className="sr">
        New memory
      </label>
      <input
        id="jb-add-memory"
        value={body}
        maxLength={200}
        onChange={(e) => setBody(e.target.value)}
        placeholder="Tell it something, like: prefer teams under 50"
        autoComplete="off"
      />
      <label htmlFor="jb-add-kind" className="sr">
        Kind
      </label>
      <select
        id="jb-add-kind"
        value={kind}
        onChange={(e) => setKind(e.target.value as MemoryKind)}
      >
        <option value="want">Want</option>
        <option value="avoid">Avoid</option>
        <option value="rule">Rule</option>
      </select>
      <button className="btn pri" type="submit" disabled={write.pending}>
        {write.pending ? "Remembering…" : "Remember"}
      </button>
      {write.error && <p className="err">{write.error}</p>}
    </form>
  );
}

/** The top open roles by fit; rows glide to their new place when the order changes. */
function Ranking({
  apps,
  memories,
}: {
  apps: Application[];
  memories: Memory[];
}) {
  const list = useMemo(
    () =>
      apps
        .filter((a) => a.open && !ENDED.has(a.status))
        .map((a) => ({ a, f: fitWith(a, memories), base: fitWith(a, []) }))
        .sort((x, y) => y.f - x.f)
        .slice(0, 6),
    [apps, memories],
  );
  const ol = useRef<HTMLOListElement>(null);
  const tops = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    const items = ol.current?.querySelectorAll<HTMLLIElement>("li") ?? [];
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const next = new Map<string, number>();
    for (const li of items) {
      const id = li.dataset.a ?? "";
      const y1 = li.getBoundingClientRect().top;
      next.set(id, y1);
      const y0 = tops.current.get(id);
      if (reduced) continue;
      if (y0 === undefined)
        li.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 300 });
      else if (Math.abs(y0 - y1) > 1)
        li.animate(
          [{ transform: `translateY(${y0 - y1}px)` }, { transform: "none" }],
          {
            duration: 450,
            easing: "cubic-bezier(.2,.8,.2,1)",
          },
        );
    }
    tops.current = next;
  });
  useEffect(() => () => tops.current.clear(), []);
  if (!list.length)
    return <p className="sub">Open roles show here once you track some.</p>;
  return (
    <ol className="rank" ref={ol}>
      {list.map(({ a, f, base }, i) => {
        const d = f - base;
        return (
          <li key={a.id} data-a={a.id}>
            <span className="n">{i + 1}</span>
            <div>
              <b>{a.company}</b>
              <span>
                {a.role}
                {a.city ? ` · ${a.city}` : ""}
              </span>
            </div>
            <div
              className="fit"
              title={
                a.fit === null
                  ? "Not scored yet: this is only the Taste's pull"
                  : undefined
              }
            >
              <b>{a.fit === null ? `~${f}` : f}</b>{" "}
              {d !== 0 && (
                <span className={d > 0 ? "up" : "dn"}>
                  {d > 0 ? `+${d}` : d}
                </span>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
