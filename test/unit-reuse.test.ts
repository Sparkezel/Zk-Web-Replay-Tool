import test from "node:test";
import assert from "node:assert/strict";
import { buildZkrFromResim, ingestEvent, newSnapshot } from "../dist/index.js";
import "../mockup/replay.js";

test("a recycled unit ID starts a new life across tracks, events and seeks", async () => {
  const snap = newSnapshot();
  for (const ev of [
    { t: "meta", w: 1000, h: 1000 },
    { t: "udef", d: 1, n: "solar" },
    { t: "udef", d: 2, n: "amphtele" },
    { t: "spawn", u: 7, f: 0, d: 1, tm: 0 },
    { t: "pos", f: 0, p: [[7, 100, 100, 1, 1]] },
    { t: "stat", p: [[7, 0, 4, 0]] },
    { t: "stk", p: [[7, 0, 9]] },
    { t: "death", u: 7, f: 90 },
    { t: "spawn", u: 7, f: 40020, d: 2, tm: 1 },
    { t: "pos", f: 40020, p: [[7, 300, 300, 1, 1]] },
    { t: "stat", p: [[7, 40020, 1, 0]] },
    { t: "stk", p: [[7, 40020, 3]] },
    { t: "trf", u: 7, f: 40050, o: 1, n: 2 },
    { t: "spawn", u: 9, n: "tele_beacon", f: 40060, b: 7, d: 3, tm: 2 },
    { t: "eng", f: 40065, u: 7, v: 8 },
    { t: "death", u: 8, f: 40070, k: 7, kt: 2 },
    { t: "dmg", p: [[7, 40080, 50, 0]] },
    { t: "wrk", u: 7, f: 40080, m: 50, x: 10, z: 30 },
  ]) ingestEvent(snap, ev);
  assert.equal(snap.dmg![0].team, 7, "team IDs have their own namespace");
  const z = globalThis.ZkrReplay;
  const a = await z.parse(buildZkrFromResim(snap));
  const m = z.artifactToModel(a);
  assert.equal(m.units.length, 2);
  const [old, next] = m.units;
  assert.notEqual(old.id, next.id);
  assert.deepEqual([old.def, old.team, old.died, old.kills], ["solar", 0, 3, 0]);
  assert.deepEqual([next.def, next.team, next.died, next.kills], ["amphtele", 1, -1, 1]);
  assert.equal(m.links[0].djinnID, next.id);
  assert.equal(m.engagements[next.id][0].v, 8);
  assert.equal(a.evnt.records.at(-1).unitID, 7, "feature IDs have their own namespace");
  assert.deepEqual([old.states.b[0], next.states.b[0]], [4, 1]);
  assert.deepEqual([z.stockAt(old.stock, 1), z.stockAt(next.stock, 1335)], [9, 3]);
  for (const [tm, team, built] of [[1335, 2, 1], [100, 1, 0], [1, 0, 1], [1334, 1, 1]]) {
    assert.equal(z.armyAt(m, team, tm)[0]?.built ?? 0, built);
  }
});
