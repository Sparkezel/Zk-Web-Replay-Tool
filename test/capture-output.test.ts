import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { readZkr, resimBattle, SECTION } from "../dist/index.js";

test("a failed or empty capture keeps an existing replay", { skip: process.platform === "win32" }, async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "zkr-capture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const demoPath = path.join(dir, "test.sdfz");
  const header = Buffer.alloc(352);
  header.write("spring demofile");
  header.writeInt32LE(5, 16);
  header.writeInt32LE(352, 20);
  writeFileSync(demoPath, header);
  const log = { info() {}, warn() {}, error() {} };
  const meta = 'ZKR {"t":"meta","w":100,"h":100}';
  const pos = 'ZKR {"t":"pos","f":6,"p":[[1,2,3,1,1]]}';
  const stub = (lines: string[], code: number) =>
    writeFileSync(path.join(dir, "spring-headless"),
      "#!/bin/sh\n" + lines.map(line => `echo '${line}'\n`).join("") + `exit ${code}\n`, { mode: 0o755 });
  const job = { workDir: dir, demoPath, engineDir: dir };
  for (const [name, lines, code] of [
    ["saved.zkr", [meta], 1], ["saved.ZKR", ["ZKR {"], 0],
    ["short.zkr", [meta, 'ZKR {"t":"pos","f":6,"p":[[1]]}'], 0],
    ["invalid.zkr", [meta, 'ZKR {"t":"pos","f":6,"p":[[1,null,3]]}'], 0],
    ["bad-id.zkr", [meta, 'ZKR {"t":"pos","f":6,"p":[[false,2,3],[1.5,2,3]]}'], 0],
    ["custom", [], 1], ["partial.zkr", [meta, pos], 1],
  ] as const) {
    const outPath = path.join(dir, name);
    writeFileSync(outPath, "saved replay");
    stub([...lines], code);
    const result = await resimBattle({ ...job, outPath }, log);
    assert.equal(readFileSync(outPath, "utf8"), "saved replay");
    assert.equal(result.resimulated, false);
    assert.ok(!result.sections.includes("POS"));
    assert.ok(!readZkr(readFileSync(result.artifactPath)).some(s => s.id === SECTION.POS));
  }
  for (const [lines, code] of [[[meta, pos], 0], [[meta, pos, 'ZKR {"t":"gameover","f":7,"winners":[1]}'], 1]] as const) {
    stub([...lines], code);
    const result = await resimBattle(job, log);
    assert.equal(result.resimulated, true);
    assert.ok(readZkr(readFileSync(result.artifactPath)).some(s => s.id === SECTION.POS));
  }
  // A game left before it was decided has no game over: the engine plays it
  // to the last packet, says so, and keeps running. What it simulates after
  // that is not recorded.
  writeFileSync(path.join(dir, "spring-headless"), "#!/bin/sh\n" +
    [meta, pos, "[t=00:00:01.000000][f=0000006] End of demo reached", 'ZKR {"t":"pos","f":12,"p":[[9,2,3,1,1]]}']
      .map(line => `echo '${line}'\n`).join("") + "exec sleep 30\n", { mode: 0o755 });
  const cut = await resimBattle({ ...job, timeoutSec: 3 }, log);
  assert.equal(cut.resimulated, true);
  assert.equal(cut.zkrLines, 2);
  assert.ok(readZkr(readFileSync(cut.artifactPath)).some(s => s.id === SECTION.POS));
});
