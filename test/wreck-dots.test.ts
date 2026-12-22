import test from "node:test";
import assert from "node:assert/strict";
import { buildZkrFromResim, ingestEvent, newSnapshot } from "../dist/index.js";
import "../mockup/replay.js";

test("wreck dots grow with metal and a moved wreck glides over its last poll second", async () => {
  const z = (globalThis as any).ZkrReplay;
  assert.deepEqual([0, 26, 40, 160, 880, 1e6].map((m) => +z.wreckDotRadius(m).toFixed(2)),
    [2.2, 2.2, 2.2, 4.2, 6.66, 7]);
  const snap = newSnapshot();
  // a falling wreck: first seen at frame 900, moved rows at 990 and 1020
  for (const ev of [
    { t: "meta", w: 16384, h: 16384 },
    { t: "wrk", u: 90001, f: 900, m: 88, x: 3072, z: 6144 },
    { t: "wrk", u: 90001, f: 990, m: 88, x: 4096, z: 6144 },
    { t: "wrk", u: 90001, f: 1020, m: 88, x: 4096, z: 8192 },
  ]) ingestEvent(snap, ev);
  const w = z.artifactToModel(await z.parse(buildZkrFromResim(snap))).wrecks[0];
  const at = (tm: number) => { const p = w.posAt(tm); return [+(p.x * 16384).toFixed(1), +(p.y * 16384).toFixed(1)]; };
  assert.deepEqual(at(31.9), [3072, 6144], "rests until the poll second before the next row");
  assert.deepEqual(at(32.5), [3584, 6144], "half way through that second");
  assert.deepEqual(at(33.5), [4096, 7168], "rows one poll apart interpolate across the whole gap");
  assert.deepEqual(at(40), [4096, 8192], "settles on the last row");
});
