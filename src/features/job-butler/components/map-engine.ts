import type { World } from "./world";

/*
 * The map's moving parts, kept outside React: a frame of zoom or pan touches
 * a viewBox, a few transforms and the badges, never a render. The page
 * hands it what to light (`light`) and hears back what was selected.
 */

const NS = "http://www.w3.org/2000/svg";
const W0 = 1000;
const H0 = 500;
const MAX_ZOOM = 18;

/** One lit country: how many Applications, how many fresh, and its 0-1 light. */
export type Lit = {
  n: number;
  fresh: number;
  t: number;
  tip: [string, number][];
};

export type Box = { x: number; y: number; width: number; height: number };

type Els = {
  box: HTMLDivElement;
  svg: SVGSVGElement;
  badges: HTMLDivElement;
  selrect: HTMLDivElement;
  tip: HTMLDivElement;
  panel: HTMLElement;
  ctrls: HTMLElement;
  lightby: HTMLElement;
  hint: HTMLElement;
};

type Lantern = {
  g: SVGGElement;
  h: SVGCircleElement;
  p: SVGCircleElement;
  k: SVGCircleElement;
  t: number;
  on: boolean;
  fresh: boolean;
};

const STACK = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true"><circle cx="9" cy="12" r="6"/><circle cx="15" cy="12" r="6"/></svg>`;

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const overlap = (
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number },
) =>
  Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) *
  Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

export class MapEngine {
  private W = 0;
  private H = 0;
  private k = 1;
  private cx = W0 / 2;
  private cy = H0 / 2;
  private kmin = 1;
  private raf = 0;
  private tween = 0;
  private groups = new Map<string, SVGGElement>();
  private lanterns = new Map<string, Lantern>();
  private lit = new Map<string, Lit>();
  private kindled = false;
  private selIds = new Set<string>();
  private selBox: Box | null = null;
  private rect: { x0: number; y0: number; x1: number; y1: number } | null =
    null;
  private drawnRect = false;
  private selmode = false;
  private open = false;
  private lastPos: string | null = null;
  private pts = new Map<number, [number, number]>();
  private drag:
    | {
        t: "pan";
        sx: number;
        sy: number;
        cx: number;
        cy: number;
        g: Element | null;
      }
    | { t: "sel"; sx: number }
    | null = null;
  private pinch: { d: number; k: number } | null = null;
  private moved = false;
  private reduced: MediaQueryList;
  private observer: ResizeObserver;
  private cleanup: (() => void)[] = [];

  constructor(
    private els: Els,
    private world: World,
    private on: {
      select(ids: string[] | null): void;
      tool(on: boolean): void;
      empty(): void;
    },
  ) {
    this.reduced = matchMedia("(prefers-reduced-motion: reduce)");
    this.draw();
    this.measure();
    this.k = this.kmin;
    this.apply();
    this.observer = new ResizeObserver(() => {
      const atHome = Math.abs(this.k - this.kmin) < 1e-6;
      this.measure();
      if (atHome) this.k = this.kmin;
      this.apply();
    });
    this.observer.observe(els.box);
    this.listen();
  }

  destroy() {
    this.observer.disconnect();
    cancelAnimationFrame(this.raf);
    cancelAnimationFrame(this.tween);
    for (const off of this.cleanup) off();
  }

  /* ---------- drawing ---------- */

  private draw() {
    let grat = "";
    for (let x = 0; x <= W0; x += 50) grat += `M${x} 0V${H0}`;
    for (let y = 0; y <= H0; y += 50) grat += `M0 ${y}H${W0}`;
    const countries = [...this.world.countries.values()]
      .map(
        (c) =>
          `<g class="cg" data-id="${esc(c.id)}">${c.paths.map((d) => `<path d="${d}"/>`).join("")}</g>`,
      )
      .join("");
    this.els.svg.innerHTML = `<defs>
      <radialGradient id="jb-glow"><stop offset="0" stop-color="#ffc56b" stop-opacity=".95"/><stop offset=".3" stop-color="#ff9a4a" stop-opacity=".6"/><stop offset=".65" stop-color="#ff6a3d" stop-opacity=".18"/><stop offset="1" stop-color="#ff6a3d" stop-opacity="0"/></radialGradient>
      <radialGradient id="jb-ring"><stop offset=".55" stop-color="#ff6a3d" stop-opacity="0"/><stop offset=".8" stop-color="#ff6a3d" stop-opacity=".55"/><stop offset="1" stop-color="#ff6a3d" stop-opacity="0"/></radialGradient></defs>
      <path class="grat" d="${grat}" vector-effect="non-scaling-stroke"/>
      <g>${countries}</g><g class="lights"></g>`;
    for (const g of this.els.svg.querySelectorAll<SVGGElement>(".cg"))
      this.groups.set(g.dataset.id ?? "", g);
  }

  private measure() {
    this.W = this.els.box.clientWidth;
    this.H = this.els.box.clientHeight;
    this.kmin = Math.min(this.W / W0, this.H / 470);
  }

  private clamp() {
    const { W, H } = this;
    this.k = Math.max(this.kmin, Math.min(this.kmin * MAX_ZOOM, this.k));
    const hw = W / 2 / this.k;
    const hh = H / 2 / this.k;
    this.cx = hw * 2 >= W0 ? W0 / 2 : Math.max(hw, Math.min(W0 - hw, this.cx));
    this.cy = hh * 2 >= H0 ? H0 / 2 : Math.max(hh, Math.min(H0 - hh, this.cy));
  }

  private toMap(sx: number, sy: number): [number, number] {
    return [
      this.cx - this.W / 2 / this.k + sx / this.k,
      this.cy - this.H / 2 / this.k + sy / this.k,
    ];
  }

  private toScreen(mx: number, my: number): [number, number] {
    return [
      (mx - (this.cx - this.W / 2 / this.k)) * this.k,
      (my - (this.cy - this.H / 2 / this.k)) * this.k,
    ];
  }

  private apply() {
    if (!(this.W > 0 && this.H > 0)) return;
    if (![this.k, this.cx, this.cy].every(Number.isFinite)) {
      this.k = this.kmin;
      this.cx = W0 / 2;
      this.cy = H0 / 2;
    }
    this.clamp();
    const { W, H, k, cx, cy } = this;
    this.els.svg.setAttribute(
      "viewBox",
      `${cx - W / 2 / k} ${cy - H / 2 / k} ${W / k} ${H / k}`,
    );
    if (!this.raf)
      this.raf = requestAnimationFrame(() => {
        this.raf = 0;
        this.size();
        this.drawBadges();
        this.drawRect();
        this.place();
      });
  }

  private zoomAt(f: number, sx: number, sy: number) {
    const [mx, my] = this.toMap(sx, sy);
    this.k *= f;
    this.clamp();
    this.cx = mx - (sx - this.W / 2) / this.k;
    this.cy = my - (sy - this.H / 2) / this.k;
    this.apply();
  }

  private fly(tk: number, tx: number, ty: number, ms = 700) {
    cancelAnimationFrame(this.tween);
    if (this.reduced.matches) {
      this.k = tk;
      this.cx = tx;
      this.cy = ty;
      this.apply();
      return;
    }
    const k0 = this.k;
    const x0 = this.cx;
    const y0 = this.cy;
    const t0 = performance.now();
    const step = (t: number) => {
      let p = Math.min(1, (t - t0) / ms);
      p = p < 0.5 ? 4 * p * p * p : 1 - (-2 * p + 2) ** 3 / 2;
      this.k = k0 * (tk / k0) ** p;
      this.cx = x0 + (tx - x0) * p;
      this.cy = y0 + (ty - y0) * p;
      this.apply();
      if (p < 1) this.tween = requestAnimationFrame(step);
    };
    this.tween = requestAnimationFrame(step);
  }

  private flyBox(b: Box | null, pad = 0.6) {
    if (!(b && b.width > 0 && b.height > 0 && this.W > 0)) return;
    const tk = Math.max(
      this.kmin,
      Math.min(
        this.kmin * MAX_ZOOM,
        Math.min(this.W / b.width, this.H / b.height) * pad,
      ),
    );
    this.fly(tk, b.x + b.width / 2, b.y + b.height / 2);
  }

  private bboxOf(ids: readonly string[]): Box {
    let x0 = 1e9;
    let y0 = 1e9;
    let x1 = -1e9;
    let y1 = -1e9;
    for (const id of ids) {
      const g = this.groups.get(id);
      if (!g) continue;
      const b = g.getBBox();
      x0 = Math.min(x0, b.x);
      y0 = Math.min(y0, b.y);
      x1 = Math.max(x1, b.x + b.width);
      y1 = Math.max(y1, b.y + b.height);
    }
    return {
      x: x0,
      y: y0,
      width: Math.max(x1 - x0, 8),
      height: Math.max(y1 - y0, 8),
    };
  }

  /* ---------- light ---------- */

  /** Lights the map: one entry per country with Applications in view. */
  light(lit: Map<string, Lit>) {
    this.lit = lit;
    const order = [...lit.entries()]
      .sort((a, b) => b[1].t - a[1].t)
      .map(([id]) => id);
    const layer = this.els.svg.querySelector(".lights");
    for (const [id, g] of this.groups) {
      const v = lit.get(id);
      g.classList.toggle("has", !!v);
      g.style.setProperty("--t", (v?.t ?? 0).toFixed(3));
      let L = this.lanterns.get(id);
      const country = this.world.countries.get(id);
      if (!L && v && layer && country) {
        const lg = document.createElementNS(NS, "g");
        lg.setAttribute("class", "ln");
        lg.setAttribute(
          "transform",
          `translate(${country.centre[0]} ${country.centre[1]})`,
        );
        lg.innerHTML = `<g class="kin"><circle class="h" r="1" fill="url(#jb-glow)"/><circle class="p" r="1" fill="url(#jb-ring)"/><circle class="k" r="1" fill="#fff3d6" stroke="#ff6a3d" stroke-width=".35"/></g>`;
        layer.appendChild(lg);
        const kin = lg.firstElementChild as SVGGElement;
        kin.style.animationDelay = `${this.kindled ? 0 : 200 + order.indexOf(id) * 130}ms`;
        L = {
          g: lg,
          h: lg.querySelector(".h") as SVGCircleElement,
          p: lg.querySelector(".p") as SVGCircleElement,
          k: lg.querySelector(".k") as SVGCircleElement,
          t: 0,
          on: false,
          fresh: false,
        };
        this.lanterns.set(id, L);
      }
      if (L) {
        L.t = v?.t ?? 0;
        L.on = !!v;
        L.fresh = !!v && v.fresh > 0;
      }
    }
    this.kindled = true;
    this.size();
    this.drawBadges();
  }

  private size() {
    const zf = (this.kmin / this.k) ** 0.72;
    for (const L of this.lanterns.values()) {
      const R = (11 + 30 * L.t) * zf;
      const r = (1.6 + 2.6 * L.t) * zf;
      L.h.style.transform = `scale(${L.on ? R : 0.01})`;
      L.h.style.opacity = String(L.on ? 0.45 + 0.55 * L.t : 0);
      L.k.style.transform = `scale(${L.on ? r : 0.01})`;
      L.k.style.opacity = L.on ? "1" : "0";
      L.p.style.setProperty("--R", (R * 0.7).toFixed(2));
      L.g.classList.toggle("fresh", L.on && L.fresh);
    }
  }

  /** Count badges, merged where they would overlap on screen. */
  private drawBadges() {
    type Cluster = {
      ids: string[];
      x: number;
      y: number;
      n: number;
      fresh: number;
    };
    const items: Cluster[] = [];
    for (const [id, v] of this.lit) {
      const c = this.world.countries.get(id);
      if (!c) continue;
      const [x, y] = this.toScreen(...c.centre);
      items.push({ ids: [id], x, y, n: v.n, fresh: v.fresh });
    }
    items.sort((a, b) => b.n - a.n);
    const clusters: Cluster[] = [];
    for (const it of items) {
      const near = clusters.find(
        (c) => Math.hypot(c.x - it.x, c.y - it.y) < 38,
      );
      if (near) {
        near.ids.push(it.ids[0]);
        near.n += it.n;
        near.fresh += it.fresh;
        const m = near.ids.length;
        near.x = (near.x * (m - 1) + it.x) / m;
        near.y = (near.y * (m - 1) + it.y) / m;
      } else clusters.push({ ...it, ids: [...it.ids] });
    }
    const { W, H } = this;
    this.els.badges.innerHTML = clusters
      .filter((c) => c.x > -20 && c.y > -20 && c.x < W + 20 && c.y < H + 20)
      .map((c) => {
        const names = c.ids
          .map((i) => this.world.countries.get(i)?.name ?? i)
          .join(", ");
        const on =
          this.selIds.size > 0 && c.ids.every((i) => this.selIds.has(i));
        const label = `${names}: ${c.n} application${c.n > 1 ? "s" : ""}${c.fresh ? `, ${c.fresh} with updates` : ""}`;
        return `<button class="bdg${on ? " on" : ""}" data-ids="${c.ids.join(",")}" title="${esc(names)}" style="transform:translate(${(c.x - 16).toFixed(1)}px,${(c.y - 38).toFixed(1)}px)" aria-label="${esc(label)}">${c.ids.length > 1 ? STACK : ""}${c.n}${c.fresh ? `<span class="dot"></span>` : ""}</button>`;
      })
      .join("");
  }

  /* ---------- selection ---------- */

  private drawRect() {
    const { selrect } = this.els;
    if (!this.rect || !this.drawnRect) {
      selrect.style.display = "none";
      return;
    }
    const r = this.rect;
    const [a, b] = this.toScreen(Math.min(r.x0, r.x1), Math.min(r.y0, r.y1));
    const [c, d] = this.toScreen(Math.max(r.x0, r.x1), Math.max(r.y0, r.y1));
    Object.assign(selrect.style, {
      display: "block",
      transform: `translate(${a}px,${b}px)`,
      width: `${c - a}px`,
      height: `${d - b}px`,
    });
  }

  private select(ids: string[], box: Box, fromRect = false) {
    this.selIds = new Set(ids);
    this.selBox = box;
    if (!fromRect) {
      this.rect = null;
      this.drawnRect = false;
    }
    this.drawRect();
    for (const [id, g] of this.groups)
      g.classList.toggle("sel", this.selIds.has(id));
    this.els.svg.classList.toggle("dim", this.selIds.size > 0);
    this.drawBadges();
    const first = !this.open;
    this.open = true;
    this.els.panel.classList.add("open");
    this.els.hint.classList.add("off");
    this.on.select(ids);
    requestAnimationFrame(() => this.place(first));
  }

  /** Selects countries from outside the map (a Today card): flies there too. */
  focus(ids: string[]) {
    const known = ids.filter((id) => this.groups.has(id));
    if (!known.length) return;
    const box = this.bboxOf(known);
    this.flyBox(box, 0.5);
    this.select(known, box);
  }

  close() {
    this.open = false;
    this.lastPos = null;
    this.els.panel.classList.remove("open");
    this.selIds = new Set();
    this.rect = null;
    this.drawnRect = false;
    this.drawRect();
    for (const g of this.groups.values()) g.classList.remove("sel");
    this.els.svg.classList.remove("dim");
    this.drawBadges();
    this.on.select(null);
  }

  /** Puts the panel in the free zone: away from the selection and the controls. */
  place(first = false) {
    const { panel, box, ctrls, lightby } = this.els;
    if (!this.open || !this.selBox) return;
    const sheet = innerWidth <= 640;
    panel.classList.toggle("sheet", sheet);
    if (sheet) {
      panel.style.transform = "";
      return;
    }
    const pw = panel.offsetWidth;
    const ph = panel.offsetHeight;
    const m = 12;
    const { W, H } = this;
    const b = this.selBox;
    const [a, bb] = this.toScreen(b.x, b.y);
    const [c, d] = this.toScreen(b.x + b.width, b.y + b.height);
    const S = { x: a - 12, y: bb - 12, w: c - a + 24, h: d - bb + 24 };
    const B = box.getBoundingClientRect();
    const rectIn = (el: Element) => {
      const r = el.getBoundingClientRect();
      return {
        x: r.left - B.left - 8,
        y: r.top - B.top - 8,
        w: r.width + 16,
        h: r.height + 16,
      };
    };
    const K = rectIn(ctrls);
    const L = rectIn(lightby);
    const candidates: [number, number, "r" | "l" | "c"][] = [
      [W - pw - m, m, "r"],
      [W - pw - m, H - ph - m, "r"],
      [K.x + K.w + 4, m, "l"],
      [K.x + K.w + 4, Math.max(m, H - ph - L.h - m), "l"],
      [(W - pw) / 2, m, "c"],
      [(W - pw) / 2, H - ph - m, "c"],
    ];
    let best: { x: number; y: number; s: string; score: number } | null = null;
    for (const [x, y, s] of candidates) {
      const R = { x, y, w: pw, h: ph };
      const score =
        overlap(R, S) +
        0.8 * overlap(R, K) +
        0.8 * overlap(R, L) +
        (s === "r" ? 0 : s === "l" ? 20 : 40);
      if (!best || score < best.score) best = { x, y, s, score };
    }
    if (!best) return;
    const pos = `translate(${Math.round(best.x)}px,${Math.round(best.y)}px)`;
    if (first) {
      const off = best.s === "l" ? -40 : 40;
      panel.style.transition = "none";
      panel.style.transform = `translate(${Math.round(best.x + off)}px,${Math.round(best.y)}px)`;
      void panel.offsetWidth;
      panel.style.transition = "";
    }
    if (pos !== this.lastPos) {
      panel.style.transform = pos;
      this.lastPos = pos;
    }
  }

  /* ---------- controls ---------- */

  zoomIn() {
    this.fly(
      Math.min(this.kmin * MAX_ZOOM, this.k * 1.8),
      this.cx,
      this.cy,
      400,
    );
  }
  zoomOut() {
    this.fly(Math.max(this.kmin, this.k / 1.8), this.cx, this.cy, 400);
  }
  reset() {
    this.fly(this.kmin, W0 / 2, H0 / 2, 600);
  }
  setTool(on: boolean) {
    this.selmode = on;
    this.els.box.classList.toggle("selmode", on);
    this.on.tool(on);
  }
  get tool() {
    return this.selmode;
  }

  /* ---------- pointer ---------- */

  private listen() {
    const { svg, box, badges, tip } = this.els;
    const add = <K extends keyof HTMLElementEventMap>(
      el: EventTarget,
      type: K | string,
      fn: (e: never) => void,
      opts?: AddEventListenerOptions,
    ) => {
      el.addEventListener(type, fn as EventListener, opts);
      this.cleanup.push(() =>
        el.removeEventListener(type, fn as EventListener, opts),
      );
    };
    const local = (e: PointerEvent | MouseEvent): [number, number] => {
      const r = box.getBoundingClientRect();
      return [e.clientX - r.left, e.clientY - r.top];
    };

    add(svg, "pointermove", (e: PointerEvent) => {
      if (e.pointerType !== "mouse" || this.drag) {
        tip.style.opacity = "0";
        return;
      }
      const g = (e.target as Element).closest(".cg") as SVGGElement | null;
      const id = g?.dataset.id;
      const c = id ? this.world.countries.get(id) : null;
      if (!c || !id) {
        tip.style.opacity = "0";
        return;
      }
      const v = this.lit.get(id);
      tip.replaceChildren();
      const b = document.createElement("b");
      b.textContent = c.name;
      tip.append(b);
      const rows: [string, string | number, boolean?][] = v
        ? [
            ...v.tip.map(([l, n]) => [l, n] as [string, number]),
            ...(v.fresh
              ? [["New updates", v.fresh, true] as [string, number, boolean]]
              : []),
          ]
        : [["No applications", ""]];
      for (const [label, n, hot] of rows) {
        const row = document.createElement("div");
        if (hot) row.className = "new";
        const l = document.createElement("span");
        l.textContent = label;
        const r = document.createElement("span");
        r.textContent = String(n);
        row.append(l, r);
        tip.append(row);
      }
      let [x, y] = local(e);
      x += 16;
      y += 16;
      if (x + 200 > this.W) x -= 220;
      if (y + tip.offsetHeight > this.H) y -= tip.offsetHeight + 30;
      tip.style.transform = `translate(${x}px,${y}px)`;
      tip.style.opacity = "1";
    });
    add(svg, "pointerleave", () => {
      tip.style.opacity = "0";
    });

    add(svg, "pointerdown", (e: PointerEvent) => {
      svg.setPointerCapture(e.pointerId);
      const p = local(e);
      this.pts.set(e.pointerId, p);
      this.moved = false;
      cancelAnimationFrame(this.tween);
      tip.style.opacity = "0";
      if (this.pts.size === 2) {
        const [a, b] = [...this.pts.values()];
        this.pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]), k: this.k };
        this.drag = null;
        return;
      }
      if (this.selmode || e.shiftKey) {
        const [mx, my] = this.toMap(...p);
        this.drag = { t: "sel", sx: p[0] };
        this.rect = { x0: mx, y0: my, x1: mx, y1: my };
        this.drawnRect = true;
        this.drawRect();
      } else {
        this.drag = {
          t: "pan",
          sx: p[0],
          sy: p[1],
          cx: this.cx,
          cy: this.cy,
          g: (e.target as Element).closest(".cg"),
        };
        box.classList.add("panning");
      }
    });

    add(svg, "pointermove", (e: PointerEvent) => {
      if (!this.pts.has(e.pointerId)) return;
      const p = local(e);
      this.pts.set(e.pointerId, p);
      if (this.pinch && this.pts.size === 2) {
        const [a, b] = [...this.pts.values()];
        const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
        this.zoomAt(
          (this.pinch.k * d) / this.pinch.d / this.k,
          (a[0] + b[0]) / 2,
          (a[1] + b[1]) / 2,
        );
        this.moved = true;
        return;
      }
      const drag = this.drag;
      if (!drag) return;
      if (drag.t === "pan") {
        const dx = p[0] - drag.sx;
        const dy = p[1] - drag.sy;
        if (Math.abs(dx) + Math.abs(dy) > 4) this.moved = true;
        this.cx = drag.cx - dx / this.k;
        this.cy = drag.cy - dy / this.k;
        this.apply();
      } else if (this.rect) {
        const [mx, my] = this.toMap(...p);
        this.rect.x1 = mx;
        this.rect.y1 = my;
        if (Math.abs(p[0] - drag.sx) > 4) this.moved = true;
        this.drawRect();
      }
    });

    const up = (e: PointerEvent) => {
      this.pts.delete(e.pointerId);
      if (this.pts.size < 2) this.pinch = null;
      box.classList.remove("panning");
      const drag = this.drag;
      if (!drag) return;
      this.drag = null;
      if (drag.t === "sel") this.finishRect();
      else if (!this.moved) {
        const g = drag.g as SVGGElement | null;
        if (g?.dataset.id) this.select([g.dataset.id], g.getBBox());
        else if (this.selIds.size) this.close();
      }
    };
    add(svg, "pointerup", up);
    add(svg, "pointercancel", up);

    add(svg, "dblclick", (e: MouseEvent) => {
      const g = (e.target as Element).closest(".cg") as SVGGElement | null;
      if (!g?.dataset.id) return;
      const b = g.getBBox();
      this.flyBox(b, 0.5);
      this.select([g.dataset.id], b);
    });

    add(
      svg,
      "wheel",
      (e: WheelEvent) => {
        e.preventDefault();
        const [x, y] = local(e);
        this.zoomAt(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0018)), x, y);
      },
      { passive: false },
    );

    add(badges, "click", (e: MouseEvent) => {
      const b = (e.target as Element).closest<HTMLButtonElement>(".bdg");
      const ids = b?.dataset.ids?.split(",");
      if (!ids?.length) return;
      if (ids.length > 1) {
        const box = this.bboxOf(ids);
        this.flyBox(box, 0.55);
        this.select(ids, box);
      } else {
        const g = this.groups.get(ids[0]);
        if (g) this.select(ids, g.getBBox());
      }
    });

    add(window, "keydown", (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (this.open) this.close();
      if (this.selmode) this.setTool(false);
    });
  }

  private finishRect() {
    const r = this.rect;
    if (!this.moved || !r) {
      this.rect = null;
      this.drawnRect = false;
      this.drawRect();
      return;
    }
    const x0 = Math.min(r.x0, r.x1);
    const x1 = Math.max(r.x0, r.x1);
    const y0 = Math.min(r.y0, r.y1);
    const y1 = Math.max(r.y0, r.y1);
    this.rect = { x0, y0, x1, y1 };
    const ids = [...this.world.countries.values()]
      .filter(
        (c) =>
          c.centre[0] >= x0 &&
          c.centre[0] <= x1 &&
          c.centre[1] >= y0 &&
          c.centre[1] <= y1,
      )
      .map((c) => c.id);
    if (!ids.length) {
      this.rect = null;
      this.drawnRect = false;
      this.drawRect();
      this.on.empty();
      return;
    }
    const box = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
    this.select(ids, box, true);
    if (
      box.width * this.k < this.W * 0.45 &&
      box.height * this.k < this.H * 0.45
    )
      this.flyBox(
        {
          x: box.x - box.width * 0.15,
          y: box.y,
          width: box.width * 1.9,
          height: box.height,
        },
        0.85,
      );
    if (this.selmode) this.setTool(false);
    this.els.hint.classList.add("off");
  }
}
