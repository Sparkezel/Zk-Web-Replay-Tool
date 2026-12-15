import test from "node:test";
import assert from "node:assert/strict";
import { CODEC_RAW, CODEC_DEFLATE, SECTION, writeZkr } from "../dist/index.js";
import "../mockup/replay.js";

for (const codec of [CODEC_RAW, CODEC_DEFLATE]) {
  test(`viewer rejects short sections and size mismatches (codec ${codec})`, async () => {
    const payload = new TextEncoder().encode('{"gameTime":20}');
    const data = writeZkr([{ id: SECTION.META, version: 1, payload, codec }]);
    const parse = globalThis.ZkrReplay.parse;
    assert.equal((await parse(data)).meta.gameTime, 20);
    await assert.rejects(parse(data.slice(0, 19)), /truncated section header/);
    await assert.rejects(parse(data.slice(0, -1)), /truncated section/);
    const wrong = data.slice();
    wrong[12]++;
    await assert.rejects(parse(wrong), /size mismatch/);
  });
}
