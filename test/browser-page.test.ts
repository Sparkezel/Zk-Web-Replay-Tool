/**
 * ZkLib testbed browser — mockup/browser.js + the tab toggle in
 * mockup/index.html.
 *
 * Two layers are covered:
 *  1. markup contract: the tab buttons and the browser section exist, the
 *     script tag order is right, and the big inline page script is still the
 *     only bare <script> (viewer-page.test.ts extracts exactly that one);
 *  2. browser.js itself: pure helpers, plus an init()/toggle smoke test run
 *     against stub DOM with a rejecting fetch — a live page with a dead
 *     network must never throw during init or view switching.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as path from "node:path";

import "../mockup/browser.js";
const ZB = (globalThis as Record<string, unknown>).ZklibBrowser as Record<string, (...a: unknown[]) => unknown> & {
  state: Record<string, unknown>;
};

const page = (): string => readFileSync(path.join("mockup", "index.html"), "utf8");

test("markup: tab buttons, browser section, script order", () => {
  const html = page();
  assert.match(html, /id="tabViewer"/);
  assert.match(html, /id="tabBrowser"/);
  assert.match(html, /id="viewerView"/);
  assert.match(html, /<section id="browserView"/);
  // browser UI ids referenced by browser.js
  for (const id of ["zkQ", "zkPlayer", "zkMap", "zkMinPlayers", "zkMaxPlayers",
    "zkRating", "zkSearchBtn", "zkMoreBtn", "zkDaemon", "zkApiBase",
    "zkMeta", "zkGrid"]) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id} in markup`);
  }
  // browser.js loads before replay.js, and the inline page script stays last
  const b = html.indexOf('<script src="browser.js">');
  const r = html.indexOf('<script src="replay.js">');
  const inline = html.lastIndexOf("<script>");
  assert.ok(b !== -1 && r !== -1 && inline !== -1 && b < r && r < inline,
    "script order must be browser.js, replay.js, inline page script");
  // viewer-page.test.ts extracts the FIRST bare <script>; nothing new may
  // shadow it
  assert.equal(html.indexOf("<script>"), inline);
});

test("thumbnailUrl: ZK minimap pattern (spaces -> underscores)", () => {
  assert.equal(ZB.thumbnailUrl("Banana Republic v1.0.1"),
    "https://zero-k.info/Resources/Banana_Republic_v1.0.1.thumbnail.jpg");
  assert.equal(ZB.thumbnailUrl("Adamantine Mountain 2"),
    "https://zero-k.info/Resources/Adamantine_Mountain_2.thumbnail.jpg");
});

test("apiQuery: always newest-first with fields, passes through filters", () => {
  const q = ZB.apiQuery({}) as string;
  assert.ok(q.startsWith("order=desc&limit=100&fields="));
  assert.ok(q.includes("mapId"));          // field list
  const q2 = ZB.apiQuery({ rating: "Casual", minPlayers: "4", maxPlayers: "8", mapId: 58456 }) as string;
  assert.ok(q2.includes("rating=Casual"));
  assert.ok(q2.includes("minPlayers=4"));
  assert.ok(q2.includes("maxPlayers=8"));
  assert.ok(q2.includes("mapId=58456"));
  const q3 = ZB.apiQuery({ rating: "", minPlayers: "", maxPlayers: "", mapId: null }) as string;
  assert.ok(!q3.includes("rating="));
  assert.ok(!q3.includes("minPlayers="));
  assert.ok(!q3.includes("mapId="));
});

test("mergePage: appends and dedupes by battleId", () => {
  const rows = [{ battleId: 1 }, { battleId: 2 }];
  const merged = ZB.mergePage(rows, { replays: [{ battleId: 2 }, { battleId: 3 }] }) as Array<{ battleId: number }>;
  assert.deepEqual(merged.map((r) => r.battleId), [1, 2, 3]);
  assert.deepEqual(ZB.mergePage(rows, null), rows);
});

test("rowMatchesLobby: case-insensitive substring, blank matches all", () => {
  const row = { lobby: "[A] Palladium (minelo 2.2k+)" };
  assert.equal(ZB.rowMatchesLobby(row, "palladium"), true);
  assert.equal(ZB.rowMatchesLobby(row, "PALLADIUM"), true);
  assert.equal(ZB.rowMatchesLobby(row, "zk(tag)"), false);
  assert.equal(ZB.rowMatchesLobby(row, ""), true);
  assert.equal(ZB.rowMatchesLobby({ lobby: undefined }, "x"), false);
});

test("detailHasPlayer: finds players and spectators in a detail", () => {
  const detail = {
    metadata: {
      teams: [
        { number: 1, players: [{ name: "Helwor" }, { name: "Aquanim" }] },
        { number: 2, players: [{ name: "Fenomen" }] },
      ],
      spectators: [{ name: "Polk091" }],
    },
  };
  assert.equal(ZB.detailHasPlayer(detail, "helwor"), true);
  assert.equal(ZB.detailHasPlayer(detail, "polk"), true);   // spectator
  assert.equal(ZB.detailHasPlayer(detail, "feno"), true);   // substring
  assert.equal(ZB.detailHasPlayer(detail, "snuggle"), false);
  assert.equal(ZB.detailHasPlayer(null, "helwor"), false);
  assert.equal(ZB.detailHasPlayer(detail, ""), false);
});

/* ---------- init()/toggle smoke test with stub DOM + dead network ---------- */

interface StubEl {
  id: string; style: Record<string, string>; value: string;
  listeners: Map<string, Array<() => void>>;
  classList: { toggle(cls: string, force?: boolean): boolean };
  innerHTML: string; textContent: string;
  addEventListener(ev: string, fn: () => void): void;
}
function makeStubEl(id: string): StubEl {
  const e = {
    id, style: {} as Record<string, string>, value: "",
    listeners: new Map<string, Array<() => void>>(),
    classList: { toggle(cls: string, _force?: boolean) { return true; } },
    innerHTML: "", textContent: "",
    addEventListener(ev: string, fn: () => void) {
      const l = e.listeners.get(ev) ?? [];
      l.push(fn);
      e.listeners.set(ev, l);
    },
  };
  return e;
}
function fire(e: StubEl, ev: string): void {
  for (const fn of e.listeners.get(ev) ?? []) fn();
}

test("init + view toggle survive a stubbed DOM and a rejecting fetch", async () => {
  const els = new Map<string, StubEl>();
  const byId = (id: string): StubEl => {
    if (!els.has(id)) els.set(id, makeStubEl(id));
    return els.get(id)!;
  };
  const g = globalThis as Record<string, unknown>;
  const prevFetch = g.fetch;
  const prevDoc = g.document;
  g.document = { getElementById: byId, addEventListener() {} };
  g.fetch = () => Promise.reject(new Error("network down (test)"));

  try {
    // fresh module state would double-register handlers; the imported module
    // already auto-skipped init (no document at import), so init now is the
    // first and only run for this state object
    ZB.state.rows = [];
    assert.doesNotThrow(() => ZB.init());

    const tabBrowser = byId("tabBrowser");
    const tabViewer = byId("tabViewer");
    const viewerView = byId("viewerView");
    const browserView = byId("browserView");

    fire(tabBrowser, "click");
    assert.equal(viewerView.style.display, "none");
    assert.equal(browserView.style.display, "");

    // let the auto loadFirst() settle: fetch rejects -> renderError path
    await new Promise((r) => setTimeout(r, 10));
    assert.match(String(byId("zkGrid").innerHTML), /search failed/);

    fire(tabViewer, "click");
    assert.equal(viewerView.style.display, "");
    assert.equal(browserView.style.display, "none");

    // lobby typing re-renders the (error) grid without throwing
    fire(byId("zkQ"), "input");
    await new Promise((r) => setTimeout(r, 300));   // > 250ms debounce
    assert.doesNotThrow(() => ZB.render());
  } finally {
    g.fetch = prevFetch;
    g.document = prevDoc;
  }
});
