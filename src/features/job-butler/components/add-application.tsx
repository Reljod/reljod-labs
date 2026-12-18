"use client";

import { useState } from "react";
import {
  type ApplicationFields,
  STATUS_LABEL,
  STATUSES,
  type Status,
} from "../domain/model";
import { useWrite } from "./use-write";

/**
 * The countries the form offers, named here rather than by Intl, whose
 * names differ between the server and browsers. Claude can add any country.
 */
const COUNTRIES: [string, string][] = Object.entries({
  AE: "United Arab Emirates",
  AR: "Argentina",
  AT: "Austria",
  AU: "Australia",
  BE: "Belgium",
  BR: "Brazil",
  CA: "Canada",
  CH: "Switzerland",
  CL: "Chile",
  CN: "China",
  CO: "Colombia",
  CZ: "Czechia",
  DE: "Germany",
  DK: "Denmark",
  EE: "Estonia",
  ES: "Spain",
  FI: "Finland",
  FR: "France",
  GB: "United Kingdom",
  GR: "Greece",
  HK: "Hong Kong",
  HU: "Hungary",
  ID: "Indonesia",
  IE: "Ireland",
  IL: "Israel",
  IN: "India",
  IT: "Italy",
  JP: "Japan",
  KE: "Kenya",
  KR: "South Korea",
  LT: "Lithuania",
  LU: "Luxembourg",
  LV: "Latvia",
  MX: "Mexico",
  MY: "Malaysia",
  NG: "Nigeria",
  NL: "Netherlands",
  NO: "Norway",
  NZ: "New Zealand",
  PH: "Philippines",
  PK: "Pakistan",
  PL: "Poland",
  PT: "Portugal",
  QA: "Qatar",
  RO: "Romania",
  SA: "Saudi Arabia",
  SE: "Sweden",
  SG: "Singapore",
  TH: "Thailand",
  TR: "Türkiye",
  TW: "Taiwan",
  UA: "Ukraine",
  US: "United States",
  VN: "Vietnam",
  ZA: "South Africa",
}).sort((a, b) => a[1].localeCompare(b[1], "en"));

/** Add one Application by hand: the same write Claude makes with `applications_upsert`. */
export function AddApplicationForm(props: {
  onAdd(fields: ApplicationFields): Promise<string | null>;
  onDone?(): void;
  /** Shown beside the submit button when the form sits in a dialog. */
  onCancel?(): void;
}) {
  const write = useWrite();
  const [form, setForm] = useState({
    company: "",
    role: "",
    country: "",
    city: "",
    status: "watching" as Status,
  });
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) =>
    setForm((f) => ({ ...f, [k]: e.target.value }));
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        write.run(async () => {
          const error = await props.onAdd({
            company: form.company,
            role: form.role,
            country: form.country,
            city: form.city.trim() || null,
            status: form.status,
          });
          if (!error) {
            setForm({
              company: "",
              role: "",
              country: "",
              city: "",
              status: "watching",
            });
            props.onDone?.();
          }
          return error;
        });
      }}
    >
      <label>
        Company
        <input
          required
          maxLength={120}
          value={form.company}
          onChange={set("company")}
          autoComplete="off"
        />
      </label>
      <label>
        Role
        <input
          required
          maxLength={160}
          value={form.role}
          onChange={set("role")}
          autoComplete="off"
        />
      </label>
      <label>
        Country
        <select required value={form.country} onChange={set("country")}>
          <option value="">Choose…</option>
          {COUNTRIES.map(([code, name]) => (
            <option key={code} value={code}>
              {name}
            </option>
          ))}
        </select>
      </label>
      <label>
        City
        <input
          maxLength={80}
          value={form.city}
          onChange={set("city")}
          autoComplete="off"
        />
      </label>
      <label className="wide">
        Status
        <select value={form.status} onChange={set("status")}>
          {STATUSES.map((s) => (
            <option key={s} value={s}>
              {STATUS_LABEL[s]}
            </option>
          ))}
        </select>
      </label>
      <div className="row-end">
        {props.onCancel && (
          <button type="button" className="btn" onClick={props.onCancel}>
            Cancel
          </button>
        )}
        <button type="submit" className="btn pri" disabled={write.pending}>
          {write.pending ? "Adding…" : "Add to the map"}
        </button>
        {write.error && <p className="err">{write.error}</p>}
      </div>
    </form>
  );
}
