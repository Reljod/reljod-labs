"use client";

import type { ApplicationFields } from "../domain/model";
import { AddApplicationForm } from "./add-application";

/**
 * A new Owner's first view: the map is dark until something is tracked.
 * Lays over the map, so the world stays in sight behind it.
 */
export function EmptyDesk({
  onAdd,
}: {
  onAdd(fields: ApplicationFields): Promise<string | null>;
}) {
  return (
    <div className="void">
      <div className="card">
        <h2>Your map is dark.</h2>
        <p className="sub">
          Every job you track lights its country. Nothing here is shared: this
          desk is yours alone.
        </p>
        <ol>
          <li>
            <span>
              <b>Connect Claude</b> to Job Butler's MCP server, so it can add
              and update jobs as you talk.
            </span>
          </li>
          <li>
            <span>
              <b>Tell it what you're after.</b> Try{" "}
              <code>track the roles I applied to this month</code>.
            </span>
          </li>
          <li>
            <span>
              <b>Or add one here</b> to light the first lantern.
            </span>
          </li>
        </ol>
        <AddApplicationForm onAdd={onAdd} />
      </div>
    </div>
  );
}
