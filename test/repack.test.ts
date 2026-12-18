import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { buildZkrFromDemo, buildZkrFromResim, ingestEvent, newSnapshot, parseDemo, readZkr, SECTION } from "../dist/index.js";

test("repacking a modern artifact preserves its resim-only data", t => {
  const dir = mkdtempSync(path.join(tmpdir(), "zkr-repack-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "game.sdfz"), art = path.join(dir, "game.zkr");
  const header = Buffer.alloc(352);
  header.write("spring demofile");
  header.writeInt32LE(5, 16);
  header.writeInt32LE(352, 20);
  header.writeInt32LE(1200, 312);
  const snap = newSnapshot();
  for (const ev of [
    { t: "meta", w: 8192, h: 4096 }, { t: "gaia", g: 2 },
    { t: "pos", f: 0, p: [[1, 300, 200, 1, 1]] },
    { t: "stk", p: [[1, 0, 3]] }, { t: "dmg", p: [[1, 30, 5, 0]] },
    { t: "tst", p: [[1, 450, 5, 4, 0, 30, 20, 0, 1, 2, 1, 0, 0]] },
    { t: "inc", f: 450, d: [[1, 9, 10, 2]] },
  ]) ingestEvent(snap, ev);
  const bytes = buildZkrFromResim(snap, { demo: parseDemo(header), lastSimFrame: 900 });
  writeFileSync(art, bytes);
  header.writeInt32LE(100, 300);
  writeFileSync(source, gzipSync(header));
  execFileSync(process.execPath, ["scripts/repack-zkr.mjs", art, source]);
  const result = readZkr(readFileSync(art));
  const get = (id: string) => result.find(s => s.id.trim() === id.trim())!;
  for (const id of [SECTION.POS, SECTION.STOCKPILE, SECTION.DAMAGE, SECTION.ECO]) {
    const original = readZkr(bytes).find(s => s.id.trim() === id.trim())!;
    assert.ok(original);
    assert.deepEqual(get(id), original);
  }
  const meta = JSON.parse(new TextDecoder().decode(get(SECTION.META).payload));
  assert.deepEqual(meta.map.dims, [8192, 4096]);
  assert.deepEqual([meta.gaiaTeam, meta.gameTime], [2, 30]);
  assert.ok(meta.unixTime > 0, "demo fields are still refreshed");
  assert.deepEqual(readFileSync(art + ".bak"), Buffer.from(bytes));
});

test("a truncated team-stat block cannot erase earlier economy rows", t => {
  const dir = mkdtempSync(path.join(tmpdir(), "zkr-repack-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "game.sdfz"), art = path.join(dir, "game.zkr");
  const demo = Buffer.alloc(352 + 8 + 4 + 2 * 80);
  demo.write("spring demofile");
  demo.writeInt32LE(5, 16);
  demo.writeInt32LE(352, 20);
  demo.writeInt32LE(8, 308); // one empty stream chunk
  demo.writeInt32LE(60, 312);
  demo.writeInt32LE(1, 332); // one team
  demo.writeInt32LE(2, 360); // two team-stat rows
  writeFileSync(art, buildZkrFromDemo(parseDemo(demo)));
  demo.writeInt32LE(0, 312); // no usable duration
  for (const rows of [0, 1]) {
    writeFileSync(source, gzipSync(demo.subarray(0, 364 + rows * 80)));
    execFileSync(process.execPath, ["scripts/repack-zkr.mjs", art, source]);
    const result = readZkr(readFileSync(art));
    const json = (id: string) => JSON.parse(new TextDecoder().decode(result.find(s => s.id === id)!.payload));
    assert.equal(json(SECTION.ECO).teams[0].stats.length, 2);
    assert.equal(json(SECTION.META).gameTime, 60);
  }
});
