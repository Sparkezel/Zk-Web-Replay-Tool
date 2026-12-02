/**
 * Award tap (GAWD section): the synced gadget records the game's own
 * GG.Awards point flow per (category, team) - including the synced-only
 * slow / disarm / terra / rezz / vet categories - the ingest maps the
 * category strings to packed u8 ids, and the packer keeps only the top 3
 * teams per category by final cumulative value.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { buildZkrFromResim } = require("../dist/daemon/pack.js");
const { ingestLine, newSnapshot, AWARD_TAP_TYPES } = require("../dist/daemon/events.js");
require("../mockup/replay.js");
const ZkrReplay = globalThis.ZkrReplay;

const ROSTER = { roster: { players: [], teams: [], allyteams: [], modoptions: null } };

test("ingest: gawd rows map category strings to ids and skip unknowns", () => {
  const snap = newSnapshot();
  ingestLine(snap, 'ZKR {"t":"gawd","f":450,"d":[["slow",5,123.45],["terra",2,67.25]]}');
  ingestLine(snap, 'ZKR {"t":"gawd","f":900,"d":[["slow",5,200],["banana",1,5],["vet",5,3.142]]}');
  assert.equal(snap.gawd.length, 4); // unknown category dropped
  assert.deepEqual(snap.gawd.map((r: { type: number }) => r.type), [
    AWARD_TAP_TYPES.indexOf("slow"),
    AWARD_TAP_TYPES.indexOf("terra"),
    AWARD_TAP_TYPES.indexOf("slow"),
    AWARD_TAP_TYPES.indexOf("vet"),
  ]);
  assert.equal(snap.gawd[2].cum, 200); // later rows carry the newer cumulative
  assert.equal(snap.gawd[3].frame, 900);
});

test("pack: GAWD keeps the top 3 teams per category, last row wins", async () => {
  const snap = newSnapshot();
  const g = (type: string, team: number, frame: number, cum: number) =>
    ingestLine(snap, `ZKR {"t":"gawd","f":${frame},"d":[["${type}",${team},${cum}]]}`);
  // four teams with slow points; the middle frame for team 3 is stale
  g("slow", 3, 450, 10);
  g("slow", 1, 450, 500);
  g("slow", 4, 450, 300);
  g("slow", 2, 450, 400);
  g("slow", 3, 900, 1000); // final row for team 3 wins over the 10
  g("terra", 7, 900, 42.5);
  g("vet", 2, 900, 3.142);
  const zkr = buildZkrFromResim(snap, ROSTER);
  const art = await ZkrReplay.parse(new Uint8Array(Buffer.from(zkr)));
  const model = ZkrReplay.artifactToModel(art);
  // slow: top 3 of {3: 1000, 1: 500, 2: 400, 4: 300} -> 3, 1, 2
  assert.deepEqual(
    model.awardTop.slow.map((r: { team: number }) => r.team),
    [3, 1, 2],
  );
  assert.deepEqual(
    model.awardTop.slow.map((r: { cum: number }) => r.cum),
    [1000, 500, 400],
  );
  assert.deepEqual(model.awardTop.terra, [{ team: 7, cum: 42.5 }]);
  assert.equal(model.awardTop.vet.length, 1);
  assert.equal(model.awardTop.vet[0].team, 2);
  assert.ok(Math.abs(model.awardTop.vet[0].cum - 3.142) < 1e-4); // f32
  // categories nothing recorded stay absent, not empty lists
  assert.equal(model.awardTop.disarm, undefined);
});

test("pack: GAWD is absent when nothing was recorded", async () => {
  const snap = newSnapshot();
  const zkr = buildZkrFromResim(snap, ROSTER);
  const art = await ZkrReplay.parse(new Uint8Array(Buffer.from(zkr)));
  assert.equal(art.gawd, null);
  const model = ZkrReplay.artifactToModel(art);
  assert.deepEqual(model.awardTop, {});
});

test("demo: SPRINGIE:award extraction anchors on the type+name suffix", async () => {
  const { extractOfficialAwards } = require("../dist/demo/parse.js");
  const mk = (rows: string[]) => {
    const parts = [Uint8Array.from([0x00, 0x01, 0x02])]; // binary junk
    for (const r of rows) parts.push(Buffer.from("SPRINGIE:award," + r + "\0", "latin1"));
    return new Uint8Array(Buffer.concat(parts));
  };
  const rows = extractOfficialAwards(mk([
    "hallohallo vet Decorated Veteran, Scalpel, 645% cost made",
    "hallohallo vet Decorated Veteran, Scalpel, 645% cost made", // dedup
    "Inactive AI (1) (Null AI) ouch Big Purple Heart, Damage received: 7,747", // spaced player
    "junk that matches no award",
  ]));
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    player: "hallohallo", type: "vet", name: "Decorated Veteran",
    message: "Scalpel, 645% cost made",
  });
  assert.equal(rows[1].player, "Inactive AI (1) (Null AI)");
  assert.equal(rows[1].type, "ouch");
  assert.equal(rows[1].name, "Big Purple Heart");
});

test("pack: OAWD survives the round trip and reaches the model", async () => {
  const demo = {
    header: { gameID: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16], versionString: "t", unixTime: 0, gameTime: 100, wallclockTime: 0, demoStreamSize: 1 },
    complete: true,
    winners: [],
    roster: {
      players: [{ name: "hallohallo", elo: 0, level: 0, team: 2, spectator: false, countrycode: "", clan: "", faction: "", admin: false, key: "p0" }],
      teams: [{ num: 2, allyteam: 1 }], allyteams: [], modoptions: null,
      gameType: "Zero-K", mapName: "TestMap",
    },
    stream: {
      gameOvers: [], pauses: [], lastModGameTime: 100, chat: [], mapDraws: [],
      startPlayingFrame: 0, playerLefts: [], teamEvents: [], resigns: [], autoHostEvents: [],
      startPositions: [], playerNames: [], counts: {},
    },
    playerStats: [], teamStats: new Map(),
    officialAwards: [
      { player: "hallohallo", type: "vet", name: "Decorated Veteran", message: "Scalpel, 645% cost made" },
    ],
  } as never as Parameters<typeof buildZkrFromResim>[1] extends { demo?: infer D } ? D : never;
  const snap = newSnapshot();
  const zkr = buildZkrFromResim(snap, { demo });
  const art = await ZkrReplay.parse(new Uint8Array(Buffer.from(zkr)));
  const model = ZkrReplay.artifactToModel(art);
  assert.equal(model.officialAwards.length, 1);
  assert.equal(model.officialAwards[0].team, 2);
  assert.equal(model.officialAwards[0].type, "vet");
});
