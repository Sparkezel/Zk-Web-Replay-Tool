/**
 * The stats graph expansion: every team-stat field travels in the ECO
 * section (metric selector), ecoAt reads any metric at any probe time,
 * and armyAt builds the per-def built/lost table at the probe.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
require("../mockup/replay.js");
const ZkrReplay = globalThis.ZkrReplay;

test("ecoAt: nearest team-stat row at or before the probe (15 s cadence)", () => {
  const ts = { series: { metalProduced: [[0, 100], [15, 500], [30, 1200]], unitsKilled: [[0, 0], [15, 3], [30, 9]] } };
  assert.deepEqual(
    [0, 7, 15, 22, 30, 45].map((tm) => ZkrReplay.ecoAt(ts, "metalProduced", tm)),
    [100, 100, 500, 500, 1200, 1200]);
  assert.equal(ZkrReplay.ecoAt(ts, "metalExcess", 20), 0, "field the artifact lacks reads 0");
  assert.equal(ZkrReplay.ecoAt(null, "metalProduced", 20), 0);
});

function unit(id: number, def: string, over: Record<string, unknown> = {}) {
  return {
    id, defID: id, def, name: def, t: 0, icon: def,
    born: 1, died: -1,
    track: { n: 1, t: [2], x: [0.5], y: [0], z: [0.5], hp: [255], bd: [255], fl: [0], sh: [255] },
    ...over,
  };
}

test("armyAt: built (alive + finished) and lost per def; exclusions mirror the loss column", () => {
  const model = { units: [
    unit(1, "tankraider"),                                       // alive, finished -> built
    unit(2, "tankraider", { died: 60 }),                          // lost by 100
    unit(3, "tankraider", { died: 200 }),                         // dies after the probe -> built
    unit(4, "staticcon", { track: { n: 1, t: [2], x: [0.5], y: [0], z: [0.5], hp: [255], bd: [100], fl: [0], sh: [255] } }), // under construction
    unit(5, "firefly", { drone: true, died: 50 }),                // drone: excluded
    unit(6, "dyntracker_base1", { morph: true, died: 70 }),       // morph victim: alive until 70, its morph is no loss
    unit(9, "dynassault1_00", { morph: true, died: 200 }),         // mid-morph commander: ALIVE at the 100 probe
    unit(7, "tacnuke", { launched: true, died: 90 }),             // launched missile: excluded
    unit(8, "tankraider", { t: 1, died: 80 }),                    // other team: excluded
  ] };
  const rows = ZkrReplay.armyAt(model, 0, 100);
  const raiders = rows.find((r: { def: string }) => r.def === "tankraider");
  assert.ok(raiders, "raider row exists");
  assert.equal(raiders.built, 2, "alive finished (1, 3) count as built");
  assert.equal(raiders.lost, 1, "the frame-60 death counts as lost");
  // under-construction units are owned but not built - they ride their
  // row as a clockwise progress circle: nb frames up, bp = the most
  // advanced one's build fraction; a building-ONLY type still shows
  const con = rows.find((r: { def: string }) => r.def === "staticcon");
  assert.ok(con, "the under-construction frame has a row");
  assert.equal(con.built, 0);
  assert.equal(con.lost, 0);
  assert.equal(con.nb, 1);
  assert.ok(Math.abs((con as { bp: number }).bp - 100 / 255) < 1e-9, "half-built progress");
  assert.equal(rows.find((r: { def: string }) => r.def === "firefly"), undefined);
  assert.equal(rows.find((r: { def: string }) => r.def === "tacnuke"), undefined);
  // the morph victim past its morph is neither built nor lost
  assert.equal(rows.find((r: { def: string }) => r.def === "dyntracker_base1"), undefined);
  // a MID-MORPH commander counts as built while alive (the regression:
  // victims were skipped outright and whole commanders went missing)
  const midmorph = rows.find((r: { def: string }) => r.def === "dynassault1_00");
  assert.ok(midmorph, "the alive morph victim has a row");
  assert.equal(midmorph!.built, 1);
  assert.equal(midmorph!.lost, 0);
  // probe before anything was lost: lost column empty
  const early = ZkrReplay.armyAt(model, 0, 30).find((r: { def: string }) => r.def === "tankraider");
  assert.equal(early.lost, 0);
});

test("armyBarAt + armyClassOf: value split into army/econ/defense/other + grey prod", () => {
  const model = { units: [
    unit(1, "tankraider", { metalValue: 300 }),                          // army
    unit(2, "energysolar", { metalValue: 500, icon: "energy_med" }),     // econ
    unit(3, "turretgauss", { metalValue: 250, icon: "defense" }),       // defense
    unit(4, "factorytank", { metalValue: 400, icon: "factank" }),       // other
    unit(5, "cloakcon", { metalValue: 100, track: { n: 1, t: [2], x: [0.5], y: [0], z: [0.5], hp: [255], bd: [128], fl: [0], sh: [255] } }), // half-built -> prod 50
    unit(6, "dynassault1_00", { metalValue: 1100, icon: "commander1", morph: true }), // alive morph victim counts (like armyAt)
    unit(7, "firefly", { metalValue: 5, drone: true, died: 50 }),        // drone: excluded
    unit(8, "tankraider", { metalValue: 300, t: 1 }),                    // other team: excluded
  ] };
  const bar = ZkrReplay.armyBarAt(model as never, 0, 100);
  assert.equal(bar.army, 300, "the raider only - commanders classify as other");
  assert.equal(bar.econ, 500);
  assert.equal(bar.defense, 250);
  assert.equal(bar.other, 400 + 1100, "factory + the alive mid-morph commander");
  assert.ok(Math.abs(bar.prod - 100*128/255) < 1e-9, "half-built con: invested fraction of its value");
  assert.equal(ZkrReplay.armyClassOf("x", "defenseaa"), "defense");
  assert.equal(ZkrReplay.armyClassOf("energysolar", "energy_med"), "econ");
  assert.equal(ZkrReplay.armyClassOf("cloakcon", "builder"), "other");
  assert.equal(ZkrReplay.armyClassOf("tankraider", "tankraider"), "army");
});
