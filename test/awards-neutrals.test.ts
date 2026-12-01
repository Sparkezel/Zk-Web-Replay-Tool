/**
 * Neutral (gaia) army display, capture timelines and end-of-game awards:
 * the recorder tags the gaia team (META.gaiaTeam) and polls unit team
 * changes (EVNT transfer rows + AWDS award metrics), the viewer paints
 * the neutral side bright grey and resolves unit ownership at time tm,
 * and artifactToModel computes ZK's awards.lua categories plus the four
 * customs (handyman / powerhouse / attrition ace / executioner).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { buildZkrFromResim } = require("../dist/daemon/pack.js");
const { ingestLine, newSnapshot } = require("../dist/daemon/events.js");
require("../mockup/replay.js");
const ZkrReplay = globalThis.ZkrReplay;

test("ingest: gaia tag, transfer rows and awd rows land in the snapshot", () => {
  const snap = newSnapshot();
  ingestLine(snap, 'ZKR {"t":"gaia","g":14}');
  ingestLine(snap, 'ZKR {"t":"trf","f":600,"u":5,"o":0,"n":1}');
  ingestLine(snap, 'ZKR {"t":"awd","p":[[0,7,600,1500.00],[1,10,900,240.50]]}');
  assert.equal(snap.gaiaTeam, 14);
  const tr = snap.events.find((e: { kind: string }) => e.kind === "transfer")!;
  assert.deepEqual(tr, { kind: "transfer", frame: 600, unitID: 5, int1: 1, int2: 0, int3: -1 });
  assert.deepEqual(snap.awd, [
    { team: 0, field: 7, frame: 600, cum: 1500 },
    { team: 1, field: 10, frame: 900, cum: 240.5 },
  ]);
});

test("pack: AWDS, gaia META and transfer EVNT survive the round trip", async () => {
  const snap = newSnapshot();
  snap.gaiaTeam = 14;
  snap.events.push({ kind: "transfer", frame: 600, unitID: 5, int1: 1, int2: 0, int3: -1 });
  snap.awd = [{ team: 0, field: 7, frame: 600, cum: 1500 }];
  const zkr = buildZkrFromResim(snap, { roster: { players: [], teams: [], allyteams: [], modoptions: null } });
  const artifact = await ZkrReplay.parse(new Uint8Array(Buffer.from(zkr)));
  const tr = artifact.evnt!.records.find((r) => r.kind === "transfer")!;
  assert.deepEqual([tr.unitID, tr.int1, tr.int2], [5, 1, 0], "transfer ints round trip");
  assert.ok(artifact.awd, "AWDS section present");
  const ar = artifact.awd!.records;
  assert.equal(ar.n, 1);
  assert.deepEqual([ar.team[0], ar.field[0], ar.cum[0]], [0, 7, 1500]);
  // roster-only packs carry no META (no demo header) - gaia lands via the
  // demo path in real runs, and the model test below covers the tag
  assert.ok(!artifact.meta || artifact.meta.gaiaTeam === undefined);});

/* a hand-built PARSED artifact (the exact decode shapes) exercising the
   model side without the binary round trip: 2 players + a gaia team 7,
   one unit captured by each side, full eco/dmg/awd data for awards */
function awardsFixture() {
  const samples = (times: number[], x: number, bd: number[]) => ({
    n: times.length,
    t: Float32Array.from(times),
    x: Float32Array.from(times.map(() => x)),
    y: Float32Array.from(times.map(() => 0.5)),
    hp: Uint8Array.from(times.map(() => 200)),
    bd: Uint8Array.from(bd),
    fl: Uint8Array.from(times.map(() => 0)),
    sh: Uint8Array.from(times.map(() => 255)),
  });
  return {
    meta: { gameTime: 120, gaiaTeam: 7, map: { name: "TestMap", dims: [8192, 8192] } },
    roster: {
      players: [{ name: "AllyOne", team: 0 }, { name: "EnemyOne", team: 1 }],
      teams: [{ num: 0, allyteam: 0 }, { num: 1, allyteam: 1 }],
      allyteams: [{}, {}],
    },
    unitDefs: { units: [
      [10, "tank", 500, 1000, 1, "tank", "Tank"],
      [11, "staticmex", 400, 1500, 0, "bu", "Metal Extractor"],
      [12, "dyncomm_base", 1200, 3000, 1, "comm", "Commander"],
    ] },
    evnt: { maxFrame: 3600, records: [
      // unit 1: team 0, captured by team 1 at frame 900 (30 s)
      { kind: "spawn", frame: 6, unitID: 1, int1: 10, int2: 0, int3: -1 },
      { kind: "transfer", frame: 900, unitID: 1, int1: 1, int2: 0, int3: -1 },
      // unit 5: GAIA structure (defID 11), captured by team 0 at frame 1800
      { kind: "spawn", frame: 6, unitID: 5, int1: 11, int2: 7, int3: -1 },
      { kind: "transfer", frame: 1800, unitID: 5, int1: 0, int2: 7, int3: -1 },
      // unit 2: an enemy mex the ally player kills (bd >= 0.9 at death)
      { kind: "spawn", frame: 6, unitID: 2, int1: 11, int2: 1, int3: -1 },
      { kind: "death", frame: 2000, unitID: 2, int1: 1, int2: 0, int3: -1 },
      // 3 commanders of team 0 die to team 1 (Head Hunter)
      ...[11, 12, 13].map((uid) => ({ kind: "spawn", frame: 6, unitID: uid, int1: 12, int2: 0, int3: -1 })),
      ...[11, 12, 13].map((uid) => ({ kind: "death", frame: 2500, unitID: uid, int1: 99, int2: 1, int3: -1 })),
      // a same-team kill and a gaia victim must never credit
      { kind: "spawn", frame: 6, unitID: 20, int1: 10, int2: 1, int3: -1 },
      { kind: "death", frame: 2600, unitID: 20, int1: 90, int2: 1, int3: -1 },
      { kind: "gameover", frame: 3300, unitID: -1, int1: 0, int2: 1, int3: -1 },
    ] },
    pos: { version: 3, maxFrame: 3600, units: [
      { unitID: 1, defID: 10, firstFrame: 6, samples: samples([0.2, 20, 60, 100], 0.2, [255, 255, 255, 255]) },
      { unitID: 5, defID: 11, firstFrame: 6, samples: samples([0.2, 30, 90], 0.7, [255, 255, 255]) },
      { unitID: 2, defID: 11, firstFrame: 6, samples: samples([0.2, 30, 60], 0.6, [255, 255, 240]) },
      ...[11, 12, 13].map((uid) => ({ unitID: uid, defID: 12, firstFrame: 6, samples: samples([0.2, 40], 0.4, [255, 255]) })),
      { unitID: 20, defID: 10, firstFrame: 6, samples: samples([0.2, 50], 0.8, [255, 255]) },
    ] },
    eco: { period: 15, teams: [
      { team: 0, stats: [
        { frame: 450, damageDealt: 500, damageReceived: 100, energyProduced: 3000, metalProduced: 100 },
        { frame: 3600, damageDealt: 500, damageReceived: 100, energyProduced: 3000, metalProduced: 220 },
      ] },
      { team: 1, stats: [
        { frame: 450, damageDealt: 300, damageReceived: 600, energyProduced: 200, metalProduced: 80 },
        { frame: 3600, damageDealt: 300, damageReceived: 600, energyProduced: 12200, metalProduced: 180 },
      ] },
    ] },
    dmg: { records: { n: 2, t: Float32Array.from([20, 110]), team: Uint8Array.from([0, 1]), cum: Float32Array.from([10, 20]), emp: Float32Array.from([0, 800]) } },
    awd: { records: { n: 5, t: Float32Array.from([20, 20, 30, 110, 110]), team: Uint8Array.from([0, 0, 1, 1, 1]), field: Uint8Array.from([0, 10, 7, 7, 8]), cum: Float32Array.from([400, 1000, 100, 8000, 1200]) } },
  };
}

test("model: gaia team paints neutral bright grey and never as a player", async () => {
  const m = ZkrReplay.artifactToModel(awardsFixture());
  assert.equal(m.gaiaTeam, 7);
  assert.ok(m.teamMeta[7].gaia, "gaia marker in teamMeta");
  assert.equal(ZkrReplay.teamColor(7, m.teamMeta), "#d8dee4");
  assert.notEqual(ZkrReplay.teamColor(0, m.teamMeta), "#d8dee4");
  // the neutral side gets no awards row even if it somehow accumulated stats
  assert.ok(!m.awards.some((a: { team: number }) => a.team === 7));
});

test("model: transfer timelines recolour units and switch army ownership", async () => {
  const m = ZkrReplay.artifactToModel(awardsFixture());
  assert.equal(m.teamLog.size, 2, "both transferred units carry timelines");
  const u1 = m.units.find((u: { id: number }) => u.id === 1)!;
  const u5 = m.units.find((u: { id: number }) => u.id === 5)!;
  // teamAt: spawn team before the transfer, new team after, latest wins
  assert.deepEqual([ZkrReplay.teamAt(u1, 0), ZkrReplay.teamAt(u1, 10), ZkrReplay.teamAt(u1, 29.9), ZkrReplay.teamAt(u1, 30)], [0, 0, 0, 1]);
  assert.deepEqual([ZkrReplay.teamAt(u5, 59), ZkrReplay.teamAt(u5, 60)], [7, 0]);
  // army ownership follows the timeline
  const hasTank = (rows: { def: string }[]) => rows.some((r) => r.def === "tank");
  assert.ok(hasTank(ZkrReplay.armyAt(m, 0, 20)), "tank is the ally's before capture");
  assert.ok(!hasTank(ZkrReplay.armyAt(m, 0, 40)), "tank left the ally army after capture");
  assert.ok(hasTank(ZkrReplay.armyAt(m, 1, 40)), "tank joined the enemy army");
  // the captured GAIA mex joins the ally army (mexBuilt counts it)
  const mexRows0 = ZkrReplay.armyAt(m, 0, 90).filter((r: { def: string }) => r.def === "staticmex");
  assert.ok(mexRows0.some((r: { built: number }) => r.built === 1), "captured mex counts for its new owner");
});

test("model: awards compute from eco/dmg/awds/deaths with ZK's qualification bars", async () => {
  const m = ZkrReplay.artifactToModel(awardsFixture());
  assert.equal(m.gameOverTm, 110, "game over time exposed for the spoiler gate");
  const byKey: Record<string, { team: number; message: string }> = {};
  for (const a of m.awards) byKey[a.key] = a;
  // raw damage 500 vs 300: pwn fires for team 0 (500 > 300 * 1)
  assert.deepEqual([byKey.pwn.team, byKey.pwn.message], [0, "Damaged value: 500"]);
  // damage received 600 vs mean raw damage of the other team (500): fires
  assert.deepEqual([byKey.ouch.team, byKey.ouch.message], [1, "Damage received: 600"]);
  // EMP 800 > 500 * 1.2: fires for team 1
  assert.deepEqual([byKey.emp.team, byKey.emp.message], [1, "Stunned value: 800"]);
  // fire 400 > 300 * 0.5 (team 0); reclaim 1000 > 300 * 0.2 (team 0)
  assert.deepEqual([byKey.fire.team, byKey.fire.message], [0, "Burnt value: 400"]);
  assert.deepEqual([byKey.reclaim.team, byKey.reclaim.message], [0, "Reclaimed value: 1,000"]);
  // capture value 1200 clears the absolute floor 1000 (team 1)
  assert.deepEqual([byKey.cap.team, byKey.cap.message], [1, "Captured value: 1,200"]);
  // handyman: team 1's 8000 hp repaired dwarfs team 0's 100
  assert.deepEqual([byKey.handyman.team, byKey.handyman.message], [1, "HP repaired: 8,000"]);
  // powerhouse: team 1's sustained energy income (12000 over 105 s = 114/s)
  assert.deepEqual([byKey.powerhouse.team, byKey.powerhouse.message], [1, "Peak income: 114/s"]);
  // head hunter: 3 commanders eliminated by team 1 clears the floor of 3
  assert.deepEqual([byKey.head.team, byKey.head.message], [1, "3 Commanders eliminated"]);
  // executioner: team 1 destroyed the 3 commanders (3 x 1200 = 3600);
  // team 0's only kill is the 400-cost mex
  assert.deepEqual([byKey.executioner.team, byKey.executioner.message], [1, "Value destroyed: 3,600"]);
  // attrition ace: team 1 killed 3600 and lost 900 (mex 400 + tank 500)
  // = ratio 4.00; team 0 killed only 400 (under the 1000 eligibility)
  assert.deepEqual([byKey.attritionAce.team, byKey.attritionAce.message], [1, "Kill/loss ratio: 4.00"]);
  // same-team kills and gaia victims never credit (unit 20's death by its
  // own team adds nothing): team 0's value killed stays 400
  assert.ok(!byKey.mexkill, "a single mex kill stays under the floor of 15");
  assert.ok(!byKey.share, "no share rows, no award");
  assert.ok(!byKey.navy && !byKey.air && !byKey.shell && !byKey.nux && !byKey.kam && !byKey.comm, "class awards need their own damage");
});

test("armyAllAt: one pass matches per-team armyAt/armyBarAt exactly", async () => {
  const m = ZkrReplay.artifactToModel(awardsFixture());
  for (const tm of [5, 20, 61, 90]) {
    const snap = ZkrReplay.armyAllAt(m, tm);
    for (const team of [0, 1, 7]) {
      assert.deepEqual(snap.rows.get(team) ?? [], ZkrReplay.armyAt(m, team, tm),
        `rows parity at tm=${tm} team=${team}`);
      assert.deepEqual(snap.bars.get(team) ?? { army: 0, econ: 0, defense: 0, other: 0, prod: 0 },
        ZkrReplay.armyBarAt(m, team, tm), `bar parity at tm=${tm} team=${team}`);
    }
  }
  // the 0.5 s bucket cache: same bucket returns the SAME object
  const a = ZkrReplay.armyAllAt(m, 100.2);
  assert.equal(ZkrReplay.armyAllAt(m, 100.4), a);
  assert.notEqual(ZkrReplay.armyAllAt(m, 101.2), a);
});

test("model: awards with no gameover stay empty-armed but never crash", async () => {
  const fx = awardsFixture();
  fx.evnt.records = fx.evnt.records.filter((r: { kind: string }) => r.kind !== "gameover");
  fx.meta.gameTime = 60;
  const m = ZkrReplay.artifactToModel(fx);
  assert.equal(m.gameOverTm, -1);
  assert.ok(Array.isArray(m.awards));
});
