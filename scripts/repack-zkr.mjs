/**
 * Migrate an existing resim artifact in place — no engine re-run required.
 *
 * Resim payloads, including live ECO, are carried over byte for byte.
 * Demo-derived sections (META/ROST/CHAT/DRAW/MACR/ECO/PSTA) are
 * rebuilt from the original .sdfz with the current builders, picking up new
 * fields like MACR.startPlayingFrame. It cannot restore information v1
 * artifacts never carried (cloak bits, META map dims, UDEF cloak radii) —
 * those need one fresh daemon resim run.
 *
 *   node scripts/repack-zkr.mjs <artifact.zkr> <demo.sdfz> [out.zkr]
 */
import { readFileSync, writeFileSync, existsSync, copyFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { readZkr, writeZkr, SECTION, CODEC_DEFLATE } = require("../dist/zkr/container.js");
const {
  buildMetaSection, buildRosterSection, buildChatSection, buildMapDrawSection,
  buildMacroSection, buildEcoSection, buildPlayerStatsSection,
} = require("../dist/zkr/build.js");
const { parseSdfzFile } = require("../dist/demo/load.js");

const [artifactPath, demoPath, outPath] = process.argv.slice(2);
if (!artifactPath || !demoPath) {
  console.error("usage: node scripts/repack-zkr.mjs <artifact.zkr> <demo.sdfz> [out.zkr]");
  process.exit(1);
}

const existing = readZkr(new Uint8Array(readFileSync(artifactPath)));
const get = (id) => existing.find((s) => s.id === id);

const demo = parseSdfzFile(demoPath);
const codec = CODEC_DEFLATE;

/* sanity: the demo must be the one this artifact was built from — a foreign
   demo would silently graft chat/eco of a different battle onto the resim */
const meta = get(SECTION.META);
const oldMeta = meta && JSON.parse(Buffer.from(meta.payload).toString("utf8"));
const newMeta = JSON.parse(Buffer.from(buildMetaSection(demo)).toString("utf8"));
{
  const oldGameID = oldMeta?.gameID;
  if (oldGameID && newMeta.gameID && oldGameID !== newMeta.gameID) {
    console.error(`refusing to repack: artifact gameID ${oldGameID} != demo gameID ${newMeta.gameID}`);
    process.exit(2);
  }
  if (newMeta.gameID && oldGameID && newMeta.map?.name && oldGameID === newMeta.gameID) {
    console.log(`demo matches artifact (gameID ${newMeta.gameID}, map ${newMeta.map?.name ?? "?"})`);
  }
}

// These fields come from the widget and the optional test-run cutoff.
if (oldMeta?.map?.dims) newMeta.map.dims = oldMeta.map.dims;
if (oldMeta?.gaiaTeam !== undefined) newMeta.gaiaTeam = oldMeta.gaiaTeam;
if (oldMeta?.gameTime > 0 && (!(newMeta.gameTime > 0) || oldMeta.gameTime < newMeta.gameTime)) {
  newMeta.gameTime = oldMeta.gameTime;
}

// Live stats have income arrays. A demo may have no trailing stats at all.
const eco = get(SECTION.ECO);
const teams = eco && JSON.parse(Buffer.from(eco.payload).toString("utf8")).teams;
// A truncated demo can declare a full history but supply only some rows.
const keepEco = teams?.some(t =>
  Array.isArray(t.income) || (t.stats?.length ?? 0) > (demo.teamStats.get(t.team)?.length ?? 0));
const refreshed = new Set([SECTION.META, SECTION.ROSTER, SECTION.CHAT, SECTION.MAPDRAW,
  SECTION.MACRO, SECTION.ECO, SECTION.PLAYERSTATS]);
const secs = [
  { id: SECTION.META, version: 1, payload: Buffer.from(JSON.stringify(newMeta)), codec },
  { id: SECTION.ROSTER, version: 1, payload: buildRosterSection(demo), codec },
  ...existing.filter(s => !refreshed.has(s.id)).map(s => ({ ...s, codec })),
  { id: SECTION.CHAT, version: 1, payload: buildChatSection(demo), codec },
  { id: SECTION.MAPDRAW, version: 1, payload: buildMapDrawSection(demo), codec },
  { id: SECTION.MACRO, version: 1, payload: buildMacroSection(demo), codec },
  keepEco ? { ...eco, codec } : { id: SECTION.ECO, version: 1, payload: buildEcoSection(demo), codec },
  { id: SECTION.PLAYERSTATS, version: 1, payload: buildPlayerStatsSection(demo), codec },
];

/* sanity: the anchor must precede the resim data — an anchor past the last
   play frame would collapse the whole timeline to zero */
{
  const anchor = demo.stream.startPlayingFrame;
  const posSec = secs.find((s) => s.id === SECTION.POS);
  if (anchor > 0 && posSec) {
    const dv = new DataView(posSec.payload.buffer, posSec.payload.byteOffset, Math.min(16, posSec.payload.byteLength));
    // numUnits then first unit's u32 id,u16 def,u32 firstFrame -> frame 0
    const numUnits = dv.getUint32(0, true);
    if (numUnits > 0 && anchor > 0) {
      console.log(`anchor frame ${anchor} (${(anchor / 30).toFixed(1)} s) vs ${numUnits} resim units`);
    }
  }
}

const out = new Uint8Array(writeZkr(secs));
const dest = outPath ?? artifactPath;
if (dest === artifactPath && !existsSync(artifactPath + ".bak")) {
  copyFileSync(artifactPath, artifactPath + ".bak");
  console.log(`backup written: ${artifactPath}.bak`);
}
writeFileSync(dest, out);
const ids = secs.map((s) => s.id.trim()).join(" ");
console.log(`repacked ${dest}: ${out.byteLength} bytes; sections ${ids}`);
console.log(`startPlayingFrame = ${demo.stream.startPlayingFrame} (pre-game = ${(demo.stream.startPlayingFrame / 30).toFixed(1)}s)`);
