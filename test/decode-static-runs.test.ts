import test from "node:test";
import assert from "node:assert/strict";
import { buildZkrFromResim, newSnapshot } from "../dist/index.js";
import "../mockup/replay.js";

test("the viewer keeps only the two ends of a standing-still run and draws the same positions", async () => {
  const z = (globalThis as any).ZkrReplay;
  const snap = newSnapshot();
  snap.meta = { mapW: 16384, mapH: 16384 };
  // a turret: 20 minutes without any change, then it is damaged
  const still = Array.from({ length: 1201 }, (_, i) => ({ frame: 6 + i * 30, x: 4096, z: 8192, hp: 255, build: 255 }));
  // a raider: stops for a while in the middle of its path, cloaks while standing
  const mover = [
    { frame: 6, x: 1000, z: 1000, hp: 255, build: 255 },
    { frame: 36, x: 1300, z: 1000, hp: 255, build: 255 },
    { frame: 66, x: 1300, z: 1000, hp: 255, build: 255 },
    { frame: 96, x: 1300, z: 1000, hp: 255, build: 255 },
    { frame: 126, x: 1300, z: 1000, hp: 255, build: 255 },
    { frame: 156, x: 1300, z: 1000, hp: 255, build: 255, cloaked: true },
    { frame: 186, x: 1600, z: 1000, hp: 200, build: 255 },
  ];
  const all = new Map([
    [1, [...still, { frame: 36036, x: 4096, z: 8192, hp: 100, build: 255 }]],
    [2, mover],
  ]);
  for (const [unitID, samples] of all) snap.units.set(unitID, { unitID, defID: 10, samples });
  const artifact = await z.parse(buildZkrFromResim(snap));
  const [turret, raider] = artifact.pos.units.map((u: any) => u.samples);
  assert.deepEqual(Array.from(turret.t, (t: number) => Math.round(t * 30)), [6, 36006, 36036]);
  assert.deepEqual([turret.n, turret.x.length, turret.hp.length], [3, 3, 3], "the arrays shrink with the count");
  assert.deepEqual(Array.from(raider.t, (t: number) => Math.round(t * 30)), [6, 36, 126, 156, 186]);
  for (const [id, track] of [[1, turret], [2, raider]] as const) {
    const rows = all.get(id)!;
    for (const s of rows) {
      for (const tm of [s.frame / 30, (s.frame + 14) / 30, (s.frame + 16) / 30]) {
        const at = z.trackAt(track, tm);
        const prev = [...rows].reverse().find((r) => r.frame / 30 <= tm)!;
        const next = rows.find((r) => r.frame / 30 > tm) ?? prev;
        const f = next === prev ? 0 : (tm - prev.frame / 30) / ((next.frame - prev.frame) / 30);
        const near: any = f < 0.5 ? prev : next;
        assert.ok(Math.abs(at.x * 16384 - (prev.x + (next.x - prev.x) * f)) < 0.5, `unit ${id} x at ${tm}`);
        assert.deepEqual([Math.round(at.hp * 255), at.ck], [near.hp, near.cloaked === true], `unit ${id} state at ${tm}`);
      }
    }
  }
});
