/**
 * Widget team-stat recording (tst rows): demos finalized by some servers
 * carry ZERO rows in their trailing team-stat block (measured: Otago and
 * Comet Catcher), so the widget polls Spring.GetTeamStats every 15 s and
 * the packer prefers those rows for the ECO section - the graph's metric
 * timeline keeps working on games the demo alone cannot cover.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { buildEcoSection } = require("../dist/zkr/build.js");
const { ingestLine, newSnapshot } = require("../dist/daemon/events.js");
require("../mockup/replay.js");
const ZkrReplay = globalThis.ZkrReplay;

test("tst rows: ingest packs named fields, live rows win over the demo block", () => {
  const snap = newSnapshot();
  ingestLine(snap, 'ZKR {"t":"tst","p":[[0,450,100.5,50,10,200,150,20,30.25,5,7,2,3],[0,900,220.75,90,18,400,300,40,60.5,9,12,4,6],[1,450,80,40,8,160,120,16,10,3,5,1,2]]}');
  ingestLine(snap, 'ZKR {"t":"tst","p":[[0,1,2]]}'); // short row: dropped, never corrupts
  assert.equal(snap.tst.length, 3);
  assert.deepEqual(Object.keys(snap.tst[0]).slice(0, 4), ["team", "frame", "metalProduced", "metalUsed"]);
  assert.equal(snap.tst[0].metalProduced, 100.5);
  assert.equal(snap.tst[2].team, 1);

  // a demo whose own team-stat block is EMPTY: live rows must supply the ECO
  const demo = { header: { teamStatPeriod: 15 }, teamStats: new Map() };
  const payload = JSON.parse(Buffer.from(buildEcoSection(demo, snap.tst)).toString("utf8"));
  assert.equal(payload.period, 15, "the widget polls every 450 frames = 15 s");
  assert.deepEqual(payload.teams.map((t: any) => t.team), [0, 1]);
  const t0 = payload.teams[0];
  assert.equal(t0.stats.length, 2, "both team-0 rows travel");
  assert.equal(t0.stats[0].frame, 450);
  assert.equal(t0.stats[1].damageDealt, 60.5);
  assert.equal(t0.stats[0].energyExcess, 20);

  // a demo WITH its own block and no live rows keeps reading the demo
  const rich = { header: { teamStatPeriod: 15 }, teamStats: new Map([[3, [{ frame: 100, metalProduced: 5 }]]]) };
  const fromDemo = JSON.parse(Buffer.from(buildEcoSection(rich)).toString("utf8"));
  assert.deepEqual(fromDemo.teams.map((t: any) => t.team), [3], "no live rows -> the demo block wins");
});

test("ecoAll decodes the live ECO into per-metric series the graph reads", async () => {
  const snap = newSnapshot();
  ingestLine(snap, 'ZKR {"t":"tst","p":[[0,450,100,50,10,200,150,20,30,5,7,2,3],[0,900,220,90,18,400,300,40,60,9,12,4,6]]}');
  const demo = { header: { teamStatPeriod: 15 }, teamStats: new Map() };
  const { buildZkrFromResim } = require("../dist/daemon/pack.js");
  const { writeZkr, SECTION } = require("../dist/zkr/container.js");
  const zkr = writeZkr([{ id: SECTION.ECO, version: 1, payload: buildEcoSection(demo, snap.tst), codec: 1 }]);
  const artifact = await ZkrReplay.parse(new Uint8Array(zkr));
  const M = ZkrReplay.artifactToModel(artifact);
  assert.equal(M.ecoAll.length, 1);
  assert.equal(M.ecoAll[0].team, 0);
  const mp = M.ecoAll[0].series.metalProduced;
  assert.deepEqual(mp.map((p: number[]) => p[0]), [15, 30], "frames decode as play seconds");
  assert.deepEqual(mp.map((p: number[]) => p[1]), [100, 220]);
  assert.equal(ZkrReplay.ecoAt(M.ecoAll[0], "damageDealt", 20), 30, "metric read at an off-probe time");
});
