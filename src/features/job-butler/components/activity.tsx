"use client";

import { useState } from "react";
import type { Activity as Event } from "../domain/model";
import { when } from "./format";

const WHO = { claude: "Claude", curator: "Curator", you: "You" } as const;
type Who = keyof typeof WHO | "all";

/** Who changed what: Claude over MCP, the Curator and this page all write through one service. */
export function Activity({ events }: { events: Event[] }) {
  const [who, setWho] = useState<Who>("all");
  const list = events
    .filter((e) => who === "all" || e.actor === who)
    .slice(0, 12);
  return (
    <section className="block" aria-labelledby="jb-activity">
      <div className="bh">
        <h2 id="jb-activity">Activity</h2>
        <p className="sub">
          Claude, the Curator and this page all change your data through the
          same service.
        </p>
        {/* biome-ignore lint/a11y/useSemanticElements: a row of toggle buttons, not a form fieldset */}
        <div className="tabs" role="group" aria-label="Show activity from">
          {(["all", "claude", "curator", "you"] as const).map((w) => (
            <button
              key={w}
              type="button"
              className="chip"
              aria-pressed={who === w}
              onClick={() => setWho(w)}
            >
              {w === "all" ? "All" : WHO[w]}
            </button>
          ))}
        </div>
      </div>
      <ul className="act card" aria-live="polite">
        {list.length ? (
          list.map((e, i) => (
            <li key={e.id} className={i === 0 ? "new" : ""}>
              <time dateTime={e.at}>{when(e.at)}</time>
              <span className={`by ${e.actor}`}>{WHO[e.actor]}</span>
              <p>
                {e.summary}
                <code>{e.action}</code>
              </p>
            </li>
          ))
        ) : (
          <li>
            <span />
            <span />
            <p className="sub">
              Nothing yet. Every change lands here, whoever made it.
            </p>
          </li>
        )}
      </ul>
    </section>
  );
}
