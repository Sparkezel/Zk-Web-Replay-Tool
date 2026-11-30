/**
 * Stockpile counters (#47): the widget's stk rows pack into the STCK section
 * and decode into per-unit count tracks; the Missile Silo count comes from
 * the missiles it built.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { buildZkrFromResim } = require("../dist/daemon/pack.js");
require("../mockup/replay.js");
const ZkrReplay = globalThis.ZkrReplay;

function syntheticSnapshot() {
  return {
    meta: { mapW: 16384, mapH: 16384, engine: "test" },
    units: new Map([
      [1, { unitID: 1, defID: 10, samples: [
        { frame: 6, x: 1024, z: 2048, hp: 255, build: 255 },
        { frame: 2400, x: 1024, z: 2048, hp: 255, build: 255 },
      ] }],
      [2, { unitID: 2, defID: 11, samples: [{ frame: 6, x: 4096, z: 8192, hp: 255, build: 255 }] }],
    ]),
    unitDefs: new Map(),
    weaponDefs: new Map(),
    events: [
      { kind: "spawn", frame: 6, unitID: 1, int1: 10, int2: 0, int3: -1 },
      { kind: "spawn", frame: 6, unitID: 2, int1: 11, int2: 1, int3: -1 },
    ],
    projectiles: new Map(),
    links: new Map(),
    gameOvers: [{ frame: 3000, winners: [0] }],
  };
}

test("stockpile counts: widget stk rows pack into STCK and decode into per-unit tracks (#47)", async () => {
  const { ingestLine } = require("../dist/daemon/events.js");
  const snap = syntheticSnapshot();
  snap.unitDefs.set(10, { defID: 10, name: "staticnuke", metalCost: 3500, health: 4000, canMove: false, iconType: "nuke", humanName: "Trinity" });
  // a Trinity (unit 1) stockpiles two missiles and fires one; one stk line can carry several units
  ingestLine(snap, 'ZKR {"t":"stk","p":[[1,30,0]]}');
  ingestLine(snap, 'ZKR {"t":"stk","p":[[1,600,1],[2,600,3]]}');
  ingestLine(snap, 'ZKR {"t":"stk","p":[[1,900,2]]}');
  ingestLine(snap, 'ZKR {"t":"stk","p":[[1,960,1]]}');
  assert.equal(snap.stockpile.length, 5);
  const zkr = buildZkrFromResim(snap, { projectiles: "heavy" });
  const artifact = await ZkrReplay.parse(new Uint8Array(Buffer.from(zkr)));
  assert.ok(artifact.sections.some((x) => x.id === "STCK"), "STCK section written");
  const model = ZkrReplay.artifactToModel(artifact);
  const trinity = model.units.find((u) => u.id === 1)!;
  const at = (f: number) => ZkrReplay.stockAt(trinity.stock, f / 30);
  assert.deepEqual([at(10), at(599), at(600), at(899), at(900), at(960), at(2000)], [0, 0, 1, 1, 2, 1, 1]);
  assert.equal(ZkrReplay.stockAt(model.units.find((u) => u.id === 2)!.stock, 21), 3);
  assert.equal(ZkrReplay.stockAt(null, 5), 0, "units without a track read 0");
});

test("Missile Silo count comes from the missiles it built: finished, not launched, not dead (#47)", async () => {
  const snap = syntheticSnapshot();
  snap.unitDefs.set(70, { defID: 70, name: "staticmissilesilo", metalCost: 1200, health: 1500, canMove: false, iconType: "cruisemissile", humanName: "Missile Silo" });
  snap.unitDefs.set(71, { defID: 71, name: "tacnuke", metalCost: 0, health: 100, canMove: true, iconType: "cruisemissilesmall", humanName: "Eos" });
  snap.units.set(70, { unitID: 70, defID: 70, samples: [
    { frame: 6, x: 3000, z: 3000, hp: 255, build: 255 },
    { frame: 3000, x: 3000, z: 3000, hp: 255, build: 255 },
  ] });
  snap.events.push({ kind: "spawn", frame: 6, unitID: 70, int1: 70, int2: 0, int3: -1 });
  // missile A: built (frame 300), launched (staging corner sample at 900;
  // stockpiled near the corner so the jump fits the packer's s16 delta)
  snap.units.set(71, { unitID: 71, defID: 71, samples: [
    { frame: 120, x: 12000, z: 2000, hp: 255, build: 100 },
    { frame: 300, x: 12000, z: 2000, hp: 255, build: 255 },
    { frame: 900, x: 16384, z: 0, hp: 255, build: 255 },
  ] });
  snap.events.push({ kind: "spawn", frame: 120, unitID: 71, int1: 71, int2: 0, int3: 70 });
  // missile B: built (frame 600), killed in the silo at 1200
  snap.units.set(72, { unitID: 72, defID: 71, samples: [
    { frame: 400, x: 3000, z: 3000, hp: 255, build: 50 },
    { frame: 600, x: 3000, z: 3000, hp: 255, build: 255 },
    { frame: 1194, x: 3000, z: 3000, hp: 255, build: 255 },
  ] });
  snap.events.push({ kind: "spawn", frame: 400, unitID: 72, int1: 71, int2: 0, int3: 70 });
  snap.events.push({ kind: "death", frame: 1200, unitID: 72, int1: 1, int2: 1, int3: -1 });
  // missile C: still under construction at the end - never counted
  snap.units.set(73, { unitID: 73, defID: 71, samples: [
    { frame: 1500, x: 3000, z: 3000, hp: 255, build: 80 },
  ] });
  snap.events.push({ kind: "spawn", frame: 1500, unitID: 73, int1: 71, int2: 0, int3: 70 });
  const model = ZkrReplay.artifactToModel(await ZkrReplay.parse(new Uint8Array(Buffer.from(buildZkrFromResim(snap, { projectiles: "heavy" })))));
  const silo = model.units.find((u) => u.id === 70)!;
  const at = (f: number) => ZkrReplay.stockAt(silo.stock, f / 30);
  assert.deepEqual([at(200), at(300), at(600), at(899), at(900), at(1199), at(1200), at(2000)], [0, 1, 2, 2, 1, 1, 0, 0]);
});

test("stocked missile name: parked-missile pairing is time-aware, clusters share the pile (#47/#68)", async () => {
  const snap = syntheticSnapshot();
  snap.unitDefs.set(80, { defID: 80, name: "staticnuke", metalCost: 3500, health: 4000, canMove: false, iconType: "nuke", humanName: "Trinity" });
  snap.unitDefs.set(81, { defID: 81, name: "tacnuke", metalCost: 0, health: 100, canMove: true, iconType: "cruisemissilesmall", humanName: "Eos" });
  snap.unitDefs.set(82, { defID: 82, name: "empmissile", metalCost: 0, health: 100, canMove: true, iconType: "cruisemissilesmall", humanName: "Shockley" });
  // one Trinity with a stock track
  snap.units.set(80, { unitID: 80, defID: 80, samples: [
    { frame: 6, x: 12000, z: 2000, hp: 255, build: 255 },
    { frame: 3000, x: 12000, z: 2000, hp: 255, build: 255 },
  ] });
  snap.events.push({ kind: "spawn", frame: 6, unitID: 80, int1: 80, int2: 0, int3: -1 });
  const { ingestLine } = require("../dist/daemon/events.js");
  ingestLine(snap, 'ZKR {"t":"stk","p":[[80,120,1]]}');
  ingestLine(snap, 'ZKR {"t":"stk","p":[[80,600,2]]}');
  // missile A (Eos): parked 25 el from the silo at frame 300, launched at 900
  // (staging corner jump fits the s16 delta)
  snap.units.set(81, { unitID: 81, defID: 81, samples: [
    { frame: 300, x: 12025, z: 2000, hp: 255, build: 255 },
    { frame: 899, x: 12025, z: 2000, hp: 255, build: 255 },
    { frame: 900, x: 16384, z: 0, hp: 255, build: 255 },
  ] });
  snap.events.push({ kind: "spawn", frame: 300, unitID: 81, int1: 81, int2: 0, int3: -1 });
  // missile B (Shockley): parks at frame 600, stays
  snap.units.set(82, { unitID: 82, defID: 82, samples: [
    { frame: 600, x: 12010, z: 2020, hp: 255, build: 255 },
    { frame: 3000, x: 12010, z: 2020, hp: 255, build: 255 },
  ] });
  snap.events.push({ kind: "spawn", frame: 600, unitID: 82, int1: 82, int2: 0, int3: -1 });
  // an independently-spawned missile far from any silo (The Hole's test
  // pile: 832+ el out) labels nothing - it is not silo stock
  snap.units.set(83, { unitID: 83, defID: 81, samples: [
    { frame: 700, x: 1000, z: 1000, hp: 255, build: 255 },
    { frame: 3000, x: 1000, z: 1000, hp: 255, build: 255 },
  ] });
  snap.events.push({ kind: "spawn", frame: 700, unitID: 83, int1: 81, int2: 0, int3: -1 });
  // missile E: parked from frame 1000 but NEVER completed (nanoframe stuck at
  // 39%) - the engine stock count never sees it, so neither may the label
  snap.units.set(85, { unitID: 85, defID: 81, samples: [
    { frame: 1000, x: 12005, z: 2025, hp: 255, build: 100 },
    { frame: 2994, x: 12005, z: 2025, hp: 255, build: 100 },
  ] });
  snap.events.push({ kind: "spawn", frame: 1000, unitID: 85, int1: 81, int2: 0, int3: -1 });
  // missile C (a second Eos): parked from frame 240, killed in the silo at 800
  snap.units.set(84, { unitID: 84, defID: 81, samples: [
    { frame: 240, x: 12020, z: 2015, hp: 255, build: 255 },
    { frame: 795, x: 12020, z: 2015, hp: 255, build: 255 },
  ] });
  snap.events.push({ kind: "spawn", frame: 240, unitID: 84, int1: 81, int2: 0, int3: -1 });
  snap.events.push({ kind: "death", frame: 800, unitID: 84, int1: 1, int2: 1, int3: -1 });
  const model = ZkrReplay.artifactToModel(await ZkrReplay.parse(new Uint8Array(Buffer.from(buildZkrFromResim(snap, { projectiles: "heavy" })))));
  const trinity = model.units.find((u) => u.id === 80)!;
  assert.ok(trinity.stockUnits, "the silo carries a parked-missile list");
  const name = (f: number) => ZkrReplay.stockNameAt(trinity.stockUnits, f / 30);
  // before the first missile: nothing; Eos alone parks; once Shockley joins,
  // the newest type names the mixed stock; Eos's launch changes nothing
  // (Shockley remains); Shockley stays to the end
  assert.equal(name(100), null, "no stock named before anything parks");
  assert.equal(name(300), "Eos", "the parked Eos names the stock");
  assert.equal(name(599), "Eos");
  assert.equal(name(899), "Shockley", "mixed stock shows the newest parked type");
  assert.equal(name(900), "Shockley", "the launched Eos changes nothing; Shockley remains");
  assert.equal(name(3000), "Shockley");
  // the orphaned far missile attached to no silo, and unit 83's own list is null
  assert.equal(model.units.find((u) => u.id === 83)!.stockUnits, null,
    "a parked missile beyond the pairing radius names no silo");
  // pure helper edge: empty/absent list
  assert.equal(ZkrReplay.stockNameAt(null, 5), null);
  assert.equal(ZkrReplay.stockNameAt([], 5), null);
  // per-type breakdown: the parked list groups by def with warhead colours;
  // launches and kills drain their missile only
  const types = (f: number) => ZkrReplay.stockTypesAt(trinity.stockUnits, f / 30);
  assert.deepEqual(types(450).map((t: any) => [t.name, t.n, t.col]), [["Eos", 2, "255,72,56"]],
    "before Shockley parks: 2 Eos (the parked one and the one later killed in the silo), Eos red");
  assert.deepEqual(types(600).map((t: any) => [t.name, t.n, t.col]),
    [["Eos", 2, "255,72,56"], ["Shockley", 1, "72,214,255"]],
    "mixed stock: Eos before Shockley in the canonical palette order, Shockley cyan");
  assert.deepEqual(types(901).map((t: any) => [t.name, t.n, t.col]),
    [["Shockley", 1, "72,214,255"]],
    "the launched Eos and the killed Eos are both gone; the parked Shockley remains");
  // the never-completed Eos (frame 1000, stuck at 39%) neither names nor
  // counts: only BUILT missiles are stock, mirroring the engine count
  assert.equal(name(2400), "Shockley", "an unbuilt nanoframe does not name the stock");
  assert.deepEqual(types(2400).map((t: any) => [t.name, t.n]), [["Shockley", 1]],
    "an unbuilt nanoframe is not counted as stock (engine count parity)");
});

test("silo kill attribution: warhead blast kills and Inferno burn-outs credit the silo (#68)", async () => {
  const snap = syntheticSnapshot();
  snap.unitDefs.set(90, { defID: 90, name: "staticnuke", metalCost: 3500, health: 4000, canMove: false, iconType: "nuke", humanName: "Trinity" });
  snap.unitDefs.set(91, { defID: 91, name: "napalmmissile", metalCost: 0, health: 100, canMove: true, iconType: "cruisemissilesmall", humanName: "Inferno" });
  snap.unitDefs.set(92, { defID: 92, name: "spiderassault", metalCost: 300, health: 900, canMove: true, iconType: "spider", humanName: "Hermes" });
  // the silo with a stock track
  snap.units.set(90, { unitID: 90, defID: 90, samples: [
    { frame: 6, x: 12000, z: 2000, hp: 255, build: 255 },
    { frame: 3000, x: 12000, z: 2000, hp: 255, build: 255 },
  ] });
  snap.events.push({ kind: "spawn", frame: 6, unitID: 90, int1: 90, int2: 0, int3: -1 });
  const { ingestLine } = require("../dist/daemon/events.js");
  ingestLine(snap, 'ZKR {"t":"stk","p":[[90,120,1]]}');
  // the Inferno missile: parked 25 el from its silo, launched at frame 900
  snap.units.set(91, { unitID: 91, defID: 91, samples: [
    { frame: 120, x: 12025, z: 2000, hp: 255, build: 255 },
    { frame: 899, x: 12025, z: 2000, hp: 255, build: 255 },
    { frame: 900, x: 16384, z: 0, hp: 255, build: 255 },
  ] });
  snap.events.push({ kind: "spawn", frame: 120, unitID: 91, int1: 91, int2: 0, int3: -1 });
  // the warhead flight: spawns with the launch, impacts at (6000,6000)
  snap.weaponDefs.set(95, { defID: 95, name: "napalmmissile_weapon", type: "MissileLauncher", range: 72000, aoe: 256, areaDamageRadius: 256, areaDamageDuration: 45, napalm: true });
  snap.projectiles.set(300, { proID: 300, weaponDefID: 95, projClass: 4, ownerTeam: 0, startFrame: 900,
    samples: [{ frame: 900, x: 12000, z: 2000, y: 1000 }, { frame: 960, x: 6000, z: 6000, y: 0 }] });
  // blast victim: EVNT credits the warhead unit -> moves to the silo
  snap.units.set(92, { unitID: 92, defID: 92, samples: [
    { frame: 6, x: 6000, z: 6000, hp: 255, build: 255 },
    { frame: 900, x: 6000, z: 6000, hp: 255, build: 255 },
  ] });
  snap.events.push({ kind: "spawn", frame: 6, unitID: 92, int1: 92, int2: 1, int3: -1 });
  snap.events.push({ kind: "death", frame: 960, unitID: 92, int1: 91, int2: 1, int3: -1 });
  // burn-out victim: dies inside the patch long after impact, killer -1
  snap.units.set(93, { unitID: 93, defID: 92, samples: [
    { frame: 6, x: 6100, z: 6100, hp: 255, build: 255 },
    { frame: 1200, x: 6100, z: 6100, hp: 255, build: 255 },
  ] });
  snap.events.push({ kind: "spawn", frame: 6, unitID: 93, int1: 92, int2: 1, int3: -1 });
  snap.events.push({ kind: "death", frame: 1300, unitID: 93, int1: -1, int2: 1, int3: -1 });
  // control: a killer-less death far outside the patch credits nobody
  snap.units.set(94, { unitID: 94, defID: 92, samples: [
    { frame: 6, x: 2000, z: 8000, hp: 255, build: 255 },
    { frame: 1200, x: 2000, z: 8000, hp: 255, build: 255 },
  ] });
  snap.events.push({ kind: "spawn", frame: 6, unitID: 94, int1: 92, int2: 1, int3: -1 });
  snap.events.push({ kind: "death", frame: 1300, unitID: 94, int1: -1, int2: 1, int3: -1 });
  const model = ZkrReplay.artifactToModel(await ZkrReplay.parse(new Uint8Array(Buffer.from(buildZkrFromResim(snap, { projectiles: "heavy" })))));
  const silo = model.units.find((u) => u.id === 90)!;
  assert.equal(silo.kills, 2, "the blast kill and the burn-out kill both credit the silo");
  assert.equal(silo.killsMetal, 600, "both victims' 300-metal build costs credit the silo");
  assert.equal(model.units.find((u) => u.id === 91)!.kills, 0, "the warhead unit itself carries no kills");
  assert.equal(model.units.find((u) => u.id === 91)!.killsMetal, 0, "the warhead unit carries no kill metal either");
  // time-aware kill log: kills accumulated to a playback moment
  const kl = silo.killLog!;
  assert.ok(Math.abs(kl.t[0] - 32) < 0.01, "the blast kill is logged at the impact (frame 960)");
  assert.ok(Math.abs(kl.t[1] - 1300 / 30) < 0.01, "the burn-out kill is logged at the burn (frame 1300)");
  assert.deepEqual(kl.pre, [300, 600], "the metal prefix accumulates the victims' costs");
  assert.equal(model.units.find((u) => u.id === 91)!.killLog, undefined,
    "an owned warhead carries no kill log - its events moved to the silo");
});
