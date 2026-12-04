/**
 * Headless run of mockup/index.html's inline script over the real artifact:
 * stubs DOM/canvas/fetch, then drives the rAF loop (with Play toggled on) and
 * a full timeline sweep. Any viewer-side runtime error shows up here with a
 * stack — no browser needed.  node scripts/sim-viewer.mjs [artifactPath] [--fx]
 * (--fx: stub images decode, so the SVG trefoil art and the icon
 * tint/outline pipeline execute too; default runs the fallback paths)
 */
import { readFileSync } from "node:fs";
import "node:child_process";

const artifact = process.argv[2] ?? "mockup/battle4.zkr";

// ---------- DOM stubs ----------
function makeClassList() {
  const s = new Set();
  return { add: (c) => s.add(c), remove: (c) => s.delete(c), contains: (c) => s.has(c),
    /* toggle(cls, force) with the DOM's return value, matching the page's
       button .on-class toggles */
    toggle(cls, force) {
      const want = force === undefined ? !s.has(cls) : !!force;
      if (want) s.add(cls); else s.delete(cls);
      return want;
    } };
}
const elements = new Map();
function makeEl(id, kind = "div") {
  const el = {
    id, kind, checked: true, textContent: "", innerHTML: "", value: 0, max: 100,
    scrollTop: 0, disabled: false, className: "", classList: makeClassList(),
    children: [],
    width: 800, height: 600, clientWidth: 800, clientHeight: 460,
    naturalWidth: 0, naturalHeight: 0, complete: false,
    appendChild(c) { this.children.push(c); return c; },
    onclick: null, oninput: null,
    getContext() { return makeCx(); },
    querySelector() { return makeEl("q", "span"); },
    querySelectorAll() { return []; },
    style: {},
    addEventListener() {},
  };
  return el;
}
let cxCalls = 0, cxErrors = [];
function makeCx() {
  const nul = () => {};
  const guard = (name) => (...args) => {
    cxCalls++;
    for (const a of args) {
      if (typeof a === "number" && !Number.isFinite(a)) {
        cxErrors.push(`canvas ${name} non-finite arg: ${args}`);
        throw new Error(`canvas ${name}() non-finite arg: ${args.join(",")}`);
      }
      // browsers throw IndexSizeError on negative arc radius
      if (name === "arc" && typeof args[2] === "number" && args[2] < 0) {
        cxErrors.push(`arc negative radius ${args[2]}`);
        throw new Error(`canvas arc() negative radius ${args[2]}`);
      }
      if (name === "drawImage") {
        /* browsers throw IndexSizeError only on non-positive draw SIZE
           args — negative dx/dy offsets are legal (the canvas clips).
           9-arg form: sx sy sw sh dx dy dw dh (sw/sh non-positive throws
           too); 5-arg: dx dy dw dh; 3-arg: whole image, nothing to
           check. The old guard misread dy/dw as w/h and false-failed on
           legally off-canvas blasts (measured: Trinity at x=0.069 draws
           at dx=-30) */
        const W = args.length >= 9 ? [args[3], args[4], args[7], args[8]]
          : args.length >= 5 ? [args[3], args[4]] : [];
        for (const w of W) {
          if (w !== undefined && (!Number.isFinite(w) || w <= 0)) {
            cxErrors.push(`drawImage bad size args: ${args}`);
            throw new Error(`canvas drawImage() bad size args: ${args.join(",")}`);
          }
        }
      }
    }
  };
  return new Proxy({ globalAlpha: 1, lineWidth: 1, setLineDash: nul, strokeStyle: "", fillStyle: "",
    /* TextMetrics stub: the per-type silo stock label measures its
       numbers and " + " joins to center them; browsers return a real
       TextMetrics object, so the estimate only needs to be finite */
    measureText: (s) => ({ width: String(s).length * 7 }) }, {
    get(t, p) {
      if (p in t) return t[p];
      return guard(String(p));
    },
    set(t, p, v) { t[p] = v; return true; },
  });
}

const byId = new Map();
globalThis.document = {
  getElementById(id) {
    if (!byId.has(id)) byId.set(id, makeEl(id));
    return byId.get(id);
  },
  querySelector() { return makeEl("q", "span"); },
  querySelectorAll() { return []; },
  createElement(tag) { return makeEl("dyn-" + tag, tag); },
  addEventListener() {},
};

// window/globalThis script bits
const listens = [];
globalThis.window = globalThis;
globalThis.addEventListener = (ev, fn) => listens.push([ev, fn]);
/* --fx puts the stub Image in "decoded" mode: every loaded image settles
   complete:true with 64x64 dimensions, so the icon tint/outline pipeline
   and the SVG FX art (nuke_blast/intercept trefoils) actually execute in
   the smoke — by default images stay undecoded and the page's plain-dot
   fallback paths are what run. Real bytes for the fx fetch come from the
   URL fix below ("fx/..." resolves under mockup/). */
const FX_MODE = process.argv.includes("--fx");
class Image {
  constructor() { this._src = ""; this._handlers = {}; this._ok = false; this._w = 0; this._h = 0; }
  set onload(f) { this._handlers.load = f; }
  get src() { return this._src; }
  set src(v) {
    this._src = v;
    if (FX_MODE && v) { this._ok = true; this._w = this._h = 64; }
  }
  get complete() { return this._ok; }
  get naturalWidth() { return this._w; }
  get naturalHeight() { return this._h; }
}
globalThis.Image = Image;
// ZKR_PROFILE: the page's PROF segments time performance.now() diffs, which
// are always 0 on the sim clock (constant within a frame) - switch to wall
// time so the profile measures real milliseconds
globalThis.performance = { now: () => (process.env.ZKR_PROFILE ? Date.now() : simTimeMs) };
let simTimeMs = 0;
const rafQueue = [];
globalThis.requestAnimationFrame = (fn) => { rafQueue.push(fn); return rafQueue.length; };

// fetch: serve the real bytes without HTTP (exact ArrayBuffer — Buffer.buffer
// may be Node's shared pool for small files). Missing files resolve as a
// soft 404 (same shape a browser gives) — page-side loaders must degrade,
// never throw: the draw loop is the thing under test here.
globalThis.fetch = (url) => {
  let p = String(url).startsWith("http") ? "mockup/" + String(url).split("/").pop() : String(url);
  /* page fetches the SVG art relative ("fx/...") - the harness cwd is the
     repo root, not mockup/, so resolve the prefix (feeds --fx mode) */
  if (p.startsWith("fx/")) p = "mockup/" + p;
  let data;
  try {
    data = readFileSync(p === "battle4.zkr" ? artifact : p);
  } catch (e) {
    return Promise.resolve({ ok: false, status: 404,
      text: () => Promise.resolve(""), arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) });
  }
  const ab = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
  return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(data.toString("utf8")),
    arrayBuffer: () => Promise.resolve(ab) });
};

// ---------- run the page script ----------
const html = readFileSync("mockup/index.html", "utf8");
const m = /<script>\s*([\s\S]*)<\/script>\s*<\/body>/m.exec(html);
if (!m) { console.error("could not extract inline script"); process.exit(1); }
const src = m[1];
await import("../mockup/replay.js");

// run the page's inline script in this scope with our stubs
try {
  // eslint-disable-next-line no-eval
  (0, eval)(src);
} catch (e) {
  console.error("PAGE SCRIPT THREW DURING LOAD:", e.stack ?? e);
  process.exit(2);
}

// wait for the async artifact load: deflate-decompressing the POS/PROJ
// sections of a real artifact takes a variable 0.2-1 s on a busy machine,
// so poll for readiness (globalThis.MODEL is null while loading) — a fixed
// 200 ms sleep reported "0 canvas calls" flakes on slow runs
let waitedMs = 0;
while (!globalThis.MODEL && waitedMs < 15000) {
  await new Promise((r) => setTimeout(r, 25));
  waitedMs += 25;
}
if (!globalThis.MODEL) {
  console.error("artifact did not load within 15 s — fetch/parse chain failed or hung");
  process.exit(6);
}
console.log("after load: typeof MODEL =",
  (globalThis.MODEL && typeof globalThis.MODEL.units === "object" && Array.isArray(globalThis.MODEL.units)) ? "model (ready)" : "loaded",
  "| typeof ZkrReplay =", typeof globalThis.ZkrReplay,
  "| rafQueue =", rafQueue.length,
  "| unresolved:", globalThis.__zkrSimSeen,
  "| waited:", waitedMs, "ms");
const byIdReal = globalThis.document.getElementById;

// drive: press play, run 600 frames of the animation loop
const playBtn = byIdReal("playBtn");
const timelineEl = byIdReal("timeline");
try {
  if (playBtn.onclick) playBtn.onclick();
  for (let i = 0; i < 600; i++) {
    simTimeMs += 16.67;
    const q = rafQueue.splice(0);
    for (const fn of q) fn(simTimeMs);
  }
  console.log("animation: 600 rAF frames OK");
} catch (e) {
  console.error("ANIMATION LOOP THREW:", e.stack ?? e);
  process.exit(3);
}
try {
  for (let t = 0; t <= 1520; t += 10) {
    timelineEl.value = t;
    if (timelineEl.oninput) timelineEl.oninput.call(timelineEl, { target: { value: t } });
  }
  console.log("seek: full timeline sweep OK");
} catch (e) {
  console.error("SEEK THREW:", e.stack ?? e);
  process.exit(4);
}
console.log("canvas calls:", cxCalls, "canvas guard errors:", cxErrors.length ? cxErrors.slice(0, 5) : "none");
console.log("simState:", JSON.stringify(byIdReal("simState").textContent));
console.log("chip:", JSON.stringify(byIdReal("chip").textContent));
// mid-game check: seek to t=600 and count what the page shows
try {
  timelineEl.value = 600;
  if (timelineEl.oninput) timelineEl.oninput.call(timelineEl, { target: { value: 600 } });
  const ucRows = String(byIdReal("unitCounts").innerHTML || "").match(/data-units="(\d+)"/g) || [];
  console.log("mid-game t=600s unit rows:", ucRows.length, ucRows.join(","), "| frame=", byIdReal("frameInfo").textContent, " clock:", byIdReal("clock").textContent,
    "| team table rows:", String(byIdReal("teamRows").innerHTML || "").match(/<tr/g)?.length ?? 0,
    "| cursors drawn:", globalThis.CURSOR_N ?? 0);
} catch (e) {
  console.error("MID-GAME SEEK THREW:", e.stack ?? e);
  process.exit(5);
}

// end-of-game awards check: the awards card is spoiler-gated past gameOverTm -
// seek to the very end and confirm it reveals (canvas rows drawn via the
// window.AWARD_ROWS probe the page sets in drawAwardsOverlay)
try {
  const model = globalThis.MODEL;
  const go = model ? model.gameOverTm : -1;
  const t = model && model.END > 0 ? model.END : 1520;
  timelineEl.value = t;
  if (timelineEl.oninput) timelineEl.oninput.call(timelineEl, { target: { value: t } });
  const rows = globalThis.AWARD_ROWS ?? 0;
  const runners = globalThis.AWARD_RUNNERS ?? 0;
  console.log("end-game t=" + t + "s awards: rows=" + rows,
    "gameOverTm=" + go, "runner-up medals=" + runners);
  if (!(rows > 0)) {
    console.error("END-GAME AWARDS CHECK FAILED: no award rows drawn at end game");
    process.exit(6);
  }
  if (!(runners > 0)) {
    console.error("END-GAME AWARDS CHECK FAILED: no runner-up medals drawn (custom top-3 dropped?)");
    process.exit(6);
  }
} catch (e) {
  console.error("END-GAME AWARDS CHECK THREW:", e.stack ?? e);
  process.exit(6);
}

// healthv2 sweep: exercise the damage-shade branch (damageShade on real team
// colours + the bounded tint cache) against the real artifact, past real
// deaths/wreck markers; then restore the v1 default
try {
  byIdReal("hpv1").checked = false;
  byIdReal("hpv2").checked = true;
  const before = cxCalls;
  for (let i = 0; i < 200; i++) {
    simTimeMs += 16.67;
    const q = rafQueue.splice(0);
    for (const fn of q) fn(simTimeMs);
  }
  for (let t = 0; t <= 1520; t += 40) {
    timelineEl.value = t;
    if (timelineEl.oninput) timelineEl.oninput.call(timelineEl, { target: { value: t } });
  }
  console.log("healthv2 sweep OK: +", cxCalls - before, "canvas calls, guard errors:", cxErrors.length ? cxErrors.slice(0, 5) : "none");
} catch (e) {
  console.error("HEALTHV2 SWEEP THREW:", e.stack ?? e);
  process.exit(7);
} finally {
  byIdReal("hpv1").checked = true;
  byIdReal("hpv2").checked = false;
}

// army-tab + tracker probes: the dead-units toggle defaults OFF (no red
// counts, no dead-only tiles), the commander leads each block, the mobile
// army sits on its own line, and the player tracker renders army blocks
try {
  const rowsEl = byIdReal("armyRows");
  const rowsHtml = String(rowsEl.innerHTML || "");
  const blk = rowsHtml.match(/class="uarm[^"]*" data-vc="[^"]*" data-nm="[^"]*" data-def="([^"]*)"/);
  console.log("army probes: deadToggle=" + (/id="armyDead"/.test(html) && !/id="armyDead"[^>]*checked/.test(html)) +
    " cfgOpen=" + /cfg-menu open/.test(html) +
    " redCounts=" + (rowsHtml.match(/class="r"/g) || []).length +
    " lineBreaks=" + (rowsHtml.match(/class="p-brk"/g) || []).length +
    " firstTile=" + (blk ? blk[1] : "none"));
  globalThis.PT_SET = { 0: 1 };
  if (typeof globalThis.renderPTrack === "function") {
    globalThis.renderPTrack(globalThis.MODEL, 600);
    let ptHtml = String(byIdReal("ptBody").innerHTML || "");
    const pics = (ptHtml.match(/<img /g) || []).length;
    globalThis.PT_COMPACT = true;
    globalThis.renderPTrack(globalThis.MODEL, 600);
    ptHtml = String(byIdReal("ptBody").innerHTML || "");
    const cmpTiles = (ptHtml.match(/class="uarm cmp/g) || []).length;
    globalThis.PT_COMPACT = false;
    const pd = byIdReal("ptDead");
    if (pd && typeof pd.onclick === "function") {
      globalThis.PT_SET = { 0: 1 };
      pd.onclick.call(pd, { stopPropagation() {} });
      globalThis.renderPTrack(globalThis.MODEL, 600);
      console.log("tracker dead-on: redCounts=" +
        (String(byIdReal("ptBody").innerHTML || "").match(/class="r"/g) || []).length);
      pd.onclick.call(pd, { stopPropagation() {} });
    } else {
      console.error("TRACKER PROBE FAILED: ptDead onclick not bound");
      process.exit(8);
    }
    console.log("tracker probes: blocks=" +
      (ptHtml.match(/class="army-blk/g) || []).length +
      " pics=" + pics + " compactTiles=" + cmpTiles +
      " playerX=" + (ptHtml.match(/class="p-x"/g) || []).length +
      " wide(800px)=", byIdReal("ptBody").classList.contains("pt-wide"),
      "grip=", /id="ptGrip"/.test(html),
      "statsGear=", /id="cmpGear"/.test(html) && /id="cmpRowsMenu"/.test(html));
  } else {
    console.error("ARMY PROBE FAILED: renderPTrack missing");
    process.exit(8);
  }
  // dead-units toggle ON end-to-end: onchange flips ARMY_DEAD, rebuilds
  // the grid, red counts + greyed dead-only tiles appear
  const ad = byIdReal("armyDead");
  if (ad && typeof ad.onchange === "function") {
    ad.checked = true;
    ad.onchange.call(ad);
    const on = String(byIdReal("armyRows").innerHTML || "");
    console.log("army dead-on: redCounts=" + (on.match(/class="r"/g) || []).length +
      " greyTiles=" + (on.match(/uarm-dead/g) || []).length);
    ad.checked = false;
    ad.onchange.call(ad);
  } else {
    console.error("ARMY PROBE FAILED: armyDead onchange not bound");
    process.exit(8);
  }
} catch (e) {
  console.error("ARMY PROBES THREW:", e.stack ?? e);
  process.exit(8);
}

// cmp-HUD probes: rows blank (–) before their first datum, the new
// cumulative Energy-produced row exists, and data appears by mid-game
try {
  const cmpEl = byIdReal("cmpHud");
  cmpEl._statSeen = null; // replay a first-ever frame at t=0
  timelineEl.value = 0;
  timelineEl.oninput.call(timelineEl, { target: { value: 0 } });
  const c0 = String(cmpEl.innerHTML || "");
  timelineEl.value = 600;
  timelineEl.oninput.call(timelineEl, { target: { value: 600 } });
  const c6 = String(cmpEl.innerHTML || "");
  console.log("cmp probes: blankRows@0=" + (c0.match(/>–</g) || []).length +
    " rows@600=" + (c6.match(/class=\"cmp-row\"/g) || []).length +
    " energyRow=" + (c6.indexOf("Energy produced") >= 0) +
    " blank@600=" + (c6.match(/>–</g) || []).length) +
    " rowX=" + (c6.match(/cmp-row-x/g) || []).length +
    " panelMenuOptions=" + (byIdReal("panelMenu").innerHTML.match(/<option/g) || []).length;
  // per-row close: hide "Army value" (si=1) through the real state path,
  // count the rendered rows drop from 6 to 5
  globalThis.CMP_CLOSED = { 1: 1 };
  timelineEl.value = 700;
  timelineEl.oninput.call(timelineEl, { target: { value: 700 } });
  const c7 = String(byIdReal("cmpHud").innerHTML || "");
  console.log("cmp closed-row: rows@700=" + (c7.match(/class=\"cmp-row\"/g) || []).length +
    " armyRowGone=" + (c7.indexOf("Army value") < 0));
  globalThis.CMP_CLOSED = {};
} catch (e) {
  console.error("CMP PROBES THREW:", e.stack ?? e);
  process.exit(9);
}

// the loading veil: the harness's Image stubs have no load listeners, so
// the preloader's short poll settles them; the page's poll timers only
// run once this script's synchronous drive yields, so wait past the
// 500 ms cap before reading the veil state
try {
  await new Promise((r) => setTimeout(r, 700));
  const veil = byIdReal("loadVeil");
  console.log("veil probes: hidden=" + (veil.style.display === "none") +
    " txt=" + JSON.stringify(byIdReal("loadVeilTxt").textContent));
} catch (e) {
  console.error("VEIL PROBE THREW:", e.stack ?? e);
  process.exit(10);
}

// selection highlight: select a real live unit and draw - the ring code
// path must run without canvas guard errors (a dead selection exercises
// the death-anchor branch too)
try {
  const model = globalThis.MODEL;
  const alive = (model.units || []).find((u) => u.track && u.track.n && (u.died === undefined || u.died < 0));
  const dead = (model.units || []).find((u) => u.died > 0 && u.track && u.track.n);
  const before = cxErrors.length;
  if (alive) { globalThis.SEL = alive; globalThis.drawFrame(); }
  if (dead) { globalThis.SEL = dead; globalThis.drawFrame(); }
  globalThis.SEL = null; globalThis.drawFrame();
  console.log("sel probes: alive=" + !!alive + " dead=" + !!dead +
    " guardErrors=" + (cxErrors.length - before));
} catch (e) {
  console.error("SEL PROBE THREW:", e.stack ?? e);
  process.exit(11);
}

// ZKR_PROFILE=1: rank the page's own PROF segments over a burst of frames at
// the current position - PROF.agg holds the last >=700 ms profiling window,
// which is exactly the hotspot list we want for the perf pass
if (process.env.ZKR_PROFILE) {
  const frames = Number(process.env.ZKR_PROFILE) || 240;
  // press play (the sweeps pause at their last seek) so the loop actually
  // draws: the governor skips paused+unmoved ticks and PROF would stay empty
  if (playBtn.onclick) playBtn.onclick();
  for (let i = 0; i < frames; i++) {
    simTimeMs += 16.67;
    const q = rafQueue.splice(0);
    for (const fn of q) fn(simTimeMs);
  }
  const prof = globalThis.PROF;
  if (prof && prof.agg) {
    const names = Object.keys(prof.agg).filter((n) => n !== "frame total");
    const tot = prof.agg["frame total"] || { s: 0, n: 0 };
    names.sort((a, b) => (prof.agg[b].s || 0) - (prof.agg[a].s || 0));
    console.log("--- profile over last " + (tot.n || 0) + " frames, "
      + ((tot.s / (tot.n || 1)).toFixed(2)) + " ms/frame avg ---");
    for (const nm of names.slice(0, 12)) {
      const a = prof.agg[nm];
      const avg = (a.s || 0) / (a.n || 1);
      const pct = tot.s ? (100 * (a.s || 0) / tot.s) : 0;
      console.log("  " + nm.padEnd(12) + " " + avg.toFixed(3) + " ms/seg  "
        + (a.n || 0) + " calls  " + pct.toFixed(1) + "% of frame time");
    }
  } else {
    console.log("no PROF data");
  }
}
