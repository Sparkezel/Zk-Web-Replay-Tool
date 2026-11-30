/**
 * Value-normalized damage ("Dmg dealt"): the widget accumulates raw damage
 * scaled by the victim's cost/health ratio per attacker team; the DMG
 * section packs cumulative rows and dmgAt reads them at any replay time.
 * A 1500dmg hit on a 3000hp/3000m unit counts 1500; on a 300m/3000hp
 * unit it counts 150.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { buildZkrFromResim } = require("../dist/daemon/pack.js");
const { ingestLine, newSnapshot } = require("../dist/daemon/events.js");
require("../mockup/replay.js");
const ZkrReplay = globalThis.ZkrReplay;

function syntheticSnapshot() {
  return {
    meta: { mapW: 16384, mapH: 16384, engine: "test" },
    units: new Map(),
    unitDefs: new Map(),
    weaponDefs: new Map(),
    events: [],
    projectiles: new Map(),
    links: new Map(),
    gameOvers: [{ frame: 3000, winners: [0] }],
  };
}

test("dmg: widget rows pack into DMG and dmgAt reads the cumulative timeline", async () => {
  const snap = syntheticSnapshot();
  // team 0 lands 1500 value-damage by frame 600, then 300 more by 1200;
  // team 1 lands 900 by frame 1500; EMP damage rides in a 4th field
  ingestLine(snap, 'ZKR {"t":"dmg","p":[[0,600,1500.00,400.00],[1,600,0.00,0.00]]}');
  ingestLine(snap, 'ZKR {"t":"dmg","p":[[0,1200,1800.00,400.00]]}');
  ingestLine(snap, 'ZKR {"t":"dmg","p":[[0,1800,1800.00,1100.00],[1,1800,900.00,0.00]]}');
  const zkr = buildZkrFromResim(snap, { projectiles: "heavy" });
  const model = ZkrReplay.artifactToModel(await ZkrReplay.parse(new Uint8Array(Buffer.from(zkr))));
  assert.ok(model.dmgStats, "dmgStats attached");
  const at = (team, tm) => ZkrReplay.dmgAt(model.dmgStats[team], tm);
  // team 0: 0 before the first row, 1500 at 20s, 1800 at 40s, flat after
  assert.deepEqual([at(0, 5), at(0, 20), at(0, 40), at(0, 55), at(0, 59)], [0, 1500, 1800, 1800, 1800]);
  // team 1: 0 until 60s, then 900
  assert.deepEqual([at(1, 30), at(1, 60)], [0, 900]);
  // a team with no rows reads 0
  assert.equal(ZkrReplay.dmgAt(null, 30), 0);
  assert.equal(ZkrReplay.dmgAt(model.dmgStats[2], 30), 0);
  // the EMP track rides along (not in the stats table; game awards read it)
  const e0 = model.dmgStats[0].e;
  assert.deepEqual([e0[0], e0[2]], [400, 1100]);
});
