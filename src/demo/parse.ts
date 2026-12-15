/**
 * Top-level .sdfz demo parsing: header → startscript → stream → winners →
 * player stats → team stats. Accepts raw gunzipped demo bytes.
 */
import {
  parseDemoHeader, parsePlayerStat, parseTeamStat,
  type DemoFileHeader, type PlayerStatistics, type TeamStatistics,
} from "./header.js";
import { parseStartscript, roster, type ParsedRosterPlayer, type StartscriptSection } from "./startscript.js";
import { parseDemoStream, type DemoStreamResult } from "./stream.js";

export interface ParsedDemo {
  header: DemoFileHeader;
  /** false for an unfinalized demo or missing bytes in the declared blocks */
  complete: boolean;
  startscript: ReturnType<typeof parseStartscript>;
  roster: ReturnType<typeof roster>;
  stream: DemoStreamResult;
  /** header-order winners (allyTeam indices) */
  winners: number[];
  /** per header-parsed player slot, in demo order */
  playerStats: (PlayerStatistics & { index: number })[];
  /** teamNum -> stat history; empty when the host didn't record them */
  teamStats: Map<number, TeamStatistics[]>;
  /** the autohost's official end-game awards (awards.lua relays each one
   *  as "SPRINGIE:award,<player> <type> <name>, <message>" into the
   *  command stream — the exact list zero-k.info shows on the battle page).
   *  Empty for local games with no autohost. */
  officialAwards: OfficialAward[];
}

export interface OfficialAward {
  player: string;
  /** ZK award category key (pwn / vet / terra / ...) */
  type: string;
  /** the award's display name ("Complete Annihilation", ...) */
  name: string;
  /** the autohost's message ("Damaged value: 29,381", ...) */
  message: string;
}

const AWARD_CMD = "SPRINGIE:award,";
const AWARD_CMD_LEN = AWARD_CMD.length;

/** ZK's award display names (award_names.lua), keyed by category — the
 *  parse anchor: player names may contain spaces ("Inactive AI (1)..."),
 *  so the command is split on its ", " and the tail matched backwards
 *  against "<type> <name>" instead of by token position */
const AWARD_NAME_BY_TYPE: Record<string, string> = {
  pwn: "Complete Annihilation", navy: "Fleet Admiral", air: "Airforce General",
  nux: "Apocalyptic Achievement Award", shell: "Turtle Shell", fire: "Master Grill-Chef",
  emp: "EMP Wizard", slow: "Traffic Cop", disarm: "Peacemaker", t3: "Experimental Engineer",
  cap: "Master of Puppets", share: "Share Bear", terra: "Legendary Landscaper",
  reclaim: "Spoils of War", rezz: "Vile Necromancer", vet: "Decorated Veteran",
  ouch: "Big Purple Heart", kam: "Blaze of Glory", comm: "Master and Commander",
  mex: "Mineral Prospector", mexkill: "Loot & Pillage", rage: "Rage Inducer",
  head: "Head Hunter", dragon: "Dragon Slayer", heart: "Queen Heart Breaker",
  sweeper: "Land Sweeper",
};

/**
 * Scan the raw demo bytes for the autohost's award commands. The engine
 * records each one several times (direct echo + net relay), so rows are
 * deduped by their full text.
 */
export function extractOfficialAwards(demoBytes: Uint8Array): OfficialAward[] {
  const out: OfficialAward[] = [];
  const seen = new Set<string>();
  // latin1 keeps 1 byte = 1 char, so string indexes are byte offsets
  const text = new TextDecoder("latin1").decode(demoBytes);
  let i = 0;
  for (;;) {
    i = text.indexOf(AWARD_CMD, i);
    if (i < 0) break;
    let end = i + AWARD_CMD_LEN;
    while (end < text.length && text.charCodeAt(end) !== 0) end++;
    const cmd = text.slice(i + AWARD_CMD_LEN, end);
    i = end;
    if (seen.has(cmd)) continue;
    seen.add(cmd);
    // "<player> <type> <name>, <message>" — anchored on the fixed
    // "<type> <name>" suffix so player names with spaces parse right
    const sep = cmd.indexOf(", ");
    if (sep < 0) continue;
    const head = cmd.slice(0, sep);
    const message = cmd.slice(sep + 2);
    let player = "";
    let type = "";
    let name = "";
    for (const [t, n] of Object.entries(AWARD_NAME_BY_TYPE)) {
      const tail = " " + t + " " + n;
      if (head.endsWith(tail)) {
        player = head.slice(0, -tail.length);
        type = t;
        name = n;
        break;
      }
      if (head === t + " " + n) {
        player = "";
        type = t;
        name = n;
        break;
      }
    }
    if (type === "" || player === "") continue;
    out.push({ player, type, name, message });
  }
  return out;
}

const TEAM_STAT_ELEM_SIZE = 80; // 20 little-endian words × 4 bytes

export interface ParseOptions {
  /** keep raw chunk list (needed for playback seek in M2); default false */
  keepChunks?: boolean;
}

export function parseDemo(demoBytes: Uint8Array, opts: ParseOptions = {}): ParsedDemo {
  const header = parseDemoHeader(demoBytes);
  let pos = header.headerSize;

  const scriptBuf = demoBytes.subarray(pos, pos + header.scriptSize);
  pos += header.scriptSize;
  const startscript = parseStartscript(new TextDecoder().decode(scriptBuf).replace(/\0+$/, ""));

  const stream = parseDemoStream(demoBytes, header, {
    startIndex: pos,
    keepChunks: opts.keepChunks ?? false,
  });
  const finalized = header.demoStreamSize > 0;
  pos = finalized ? pos + header.demoStreamSize : demoBytes.byteLength;
  const complete = finalized &&
    pos + header.winningAllyTeamsSize + header.playerStatSize + header.teamStatSize <= demoBytes.byteLength;

  const winners: number[] = [];
  for (let i = 0; i < header.winningAllyTeamsSize && pos + i < demoBytes.byteLength; i++) {
    winners.push(demoBytes[pos + i]!);
  }
  pos += header.winningAllyTeamsSize;

  const playerStats: (PlayerStatistics & { index: number })[] = [];
  for (let i = 0; i < header.numPlayers && pos + header.playerStatElemSize <= demoBytes.byteLength; i++) {
    playerStats.push({ index: i, ...parsePlayerStat(demoBytes.subarray(pos, pos + header.playerStatElemSize)) });
    pos += header.playerStatElemSize;
  }

  const teamStats = new Map<number, TeamStatistics[]>();
  if (finalized && pos + 4 * header.numTeams <= demoBytes.byteLength) {
    // DemoRecorder::WriteTeamStats writes ALL counts first (numTeams × u32),
    // then every team's records in team order
    const counts = new DataView(demoBytes.buffer, demoBytes.byteOffset + pos, 4 * header.numTeams);
    let cpos = pos + 4 * header.numTeams;
    for (let team = 0; team < header.numTeams; team++) {
      const count = counts.getUint32(4 * team, true);
      const hist: TeamStatistics[] = [];
      for (let k = 0; k < count && cpos + TEAM_STAT_ELEM_SIZE <= demoBytes.byteLength; k++) {
        hist.push(parseTeamStat(demoBytes.subarray(cpos, cpos + TEAM_STAT_ELEM_SIZE)));
        cpos += TEAM_STAT_ELEM_SIZE;
      }
      if (count > 0) teamStats.set(team, hist);
    }
  }

  return {
    header,
    complete,
    startscript,
    roster: roster(startscript),
    stream,
    winners,
    playerStats,
    teamStats,
    officialAwards: extractOfficialAwards(demoBytes),
  };
}

export type { DemoFileHeader, PlayerStatistics, TeamStatistics, ParsedRosterPlayer, StartscriptSection, DemoStreamResult };
export { parseDemoHeader, parsePlayerStat, parseTeamStat, parseStartscript, roster, parseDemoStream };
