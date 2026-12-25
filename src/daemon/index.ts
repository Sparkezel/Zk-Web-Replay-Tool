/**
 * M2 resim daemon CLI.
 *
 *   zkr-daemon --demo battle.sdfz | --battle <lobbyID>
 *              [--out battle.zkr] [--work-dir .zkr-work]
 *              [--engine-dir dir | --engine-version <ver>]
 *              [--pos-rate N] [--projectiles none|beams|heavy|all]
 *              [--script springscript.txt] [--no-resim]
 *              [--timeout SEC] [--status-every-sec N] [--game-over-grace-sec N]
 *              [--speed N]   sim-speed multiplier (default 5 for fast resim)
 *              [--no-zkr-sec N]  abort when no ZKR captured N sec into the sim (default 120, 0 disables)
 *              [--stop-after-game-min N]  truncated TEST run: stop after N game
 *                                      minutes, pack a partial artifact, and cap
 *                                      META game time so the viewer timeline ends
 *                                      where the data ends (per-run error report
 *                                      in .zkr-work/logs/errors/)
 *
 * Without an engine available the daemon still packs a valid artifact from
 * the cheap-parse demo sections (M1 data only, no POS/EVNT/PROJ/LINK rows).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseDemoAuto } from "../demo/load.js";
import type { ParsedDemo } from "../demo/parse.js";
import { buildZkrFromDemo } from "../zkr/build.js";
import { demoUrl } from "../config/urls.js";
import { downloadFile, provisionEngine, headlessBinaryPath, consoleLogger, type Logger } from "./provision.js";
import { stageDataDir } from "./stage.js";
import { extractMapImage, extractMapImageFromArchive, findMapSource, findSevenZip } from "./mapimage.js";
import { newSnapshot, type SnapshotData } from "./events.js";
import { loadDemoFile, runHeadlessCapture, writeStartscript } from "./run.js";
import { buildZkrFromResim, type PackOptions } from "./pack.js";
import { SNAPSHOT_WIDGET_LUA, SNAPSHOT_WIDGET_NAME, speedUpPressesFor } from "./snapshot_widget.js";
import type { ProjectilePreset } from "./classify.js";

export type { ProjectilePreset } from "./classify.js";

export interface ResimJob {
  battleID?: string;
  demoPath?: string;
  workDir: string;
  outPath?: string;
  engineDir?: string;
  engineVersion?: string;
  scriptPath?: string;
  /** root of the game-data tree (containing `games/` and `maps/`); engine cwd */
  dataRoot?: string;
  posRate?: number;
  projectiles?: ProjectilePreset;
  skipResim?: boolean;
  /** hard engine kill timeout in seconds (default 1800) */
  timeoutSec?: number;
  /** seconds between live `engine: ...` status lines (default 5, 0 disables) */
  statusEverySec?: number;
  /** seconds past game-over before a lingering engine gets killed (default 30, 0 disables) */
  gameOverGraceSec?: number;
  /** wanted sim-speed multiplier applied via engine /speedup (default 5) */
  speedFactor?: number;
  /** kill the resim when zero ZKR lines were captured this many seconds after sim start (default 120, 0 disables) */
  zkrAbortSec?: number;
  /** truncated TEST run: stop the engine after this many game minutes and
   *  pack a partial artifact (META's game time capped to match) for early
   *  inspection of a long replay */
  stopAfterGameMin?: number;
}

export interface ResimResult {
  battleID: string;
  demoPath: string;
  artifactPath: string;
  resimulated: boolean;
  zkrLines: number;
  sections: string[];
}

export async function resimBattle(job: ResimJob, log: Logger = consoleLogger): Promise<ResimResult> {
  const battleID = job.battleID ?? "local";
  const root = path.resolve(job.workDir);
  mkdirSync(path.join(root, "demos"), { recursive: true });

  const demoPath = job.demoPath ?? path.join(root, "demos", `${battleID}.sdfz`);
  if (job.demoPath === undefined && job.battleID !== undefined && !existsSync(demoPath)) {
    await downloadFile(demoUrl(job.battleID), demoPath, log);
  }
  if (!existsSync(demoPath)) throw new Error(`demo not found: ${demoPath}`);
  log.info(`parsing demo ${demoPath} ...`);
  const demo: ParsedDemo = loadDemoFile(demoPath);
  log.info(`parsed demo ${path.basename(demoPath)}: engine=${demo.header.versionString} players=${demo.header.numPlayers} teams=${demo.header.numTeams ?? "?"} complete=${demo.complete}`);

  let zkrLines = 0;
  let stoppedAtFrame = -1;
  let snap: SnapshotData | undefined;

  if (!job.skipResim) {
    const engineDir = job.engineDir ?? (job.engineVersion
      ? await provisionEngine(job.engineVersion, { cacheDir: path.join(root, "engines"), log })
      : undefined);
    if (engineDir !== undefined && headlessBinaryPath(engineDir) !== null) {
      // script.txt stays as a debug artifact; unless the user overrides it
      // with --script, the engine runs the demo itself in replay mode, which
      // replays the recorded player command stream. A bare startscript would
      // reproduce an empty game (commands live only in the demo stream).
      writeStartscript(demo, path.resolve(root, "script.txt"));
      const gamePath = job.scriptPath ?? path.resolve(demoPath);
      const dataDir = job.dataRoot !== undefined
        ? stageDataDir({ dataRoot: job.dataRoot, workDir: root, log })
        : undefined;
      const speedFactor = job.speedFactor ?? 5;
      const projPreset = job.projectiles ?? "heavy";
      if (dataDir !== undefined) {
        mkdirSync(path.join(dataDir, "LuaUI", "Widgets"), { recursive: true });
        injectWidget(dataDir, speedFactor, log, projPreset);
      }
      const writeDir = path.join(root, "engine-write");
      mkdirSync(path.join(writeDir, "LuaUI", "Widgets"), { recursive: true });
      injectWidget(writeDir, speedFactor, log, projPreset);
      enableLocalWidgets(writeDir, log);
      log.info(`resimulating battle ${battleID} with engine at ${engineDir}`);
      const run = await runHeadlessCapture({
        engineDir, scriptPath: gamePath, logDir: path.join(root, "logs"), log,
        writeDir,
        dataDir,
        timeoutMs: job.timeoutSec !== undefined ? job.timeoutSec * 1000 : undefined,
        statusEverySec: job.statusEverySec,
        gameOverGraceSec: job.gameOverGraceSec,
        noZkrSec: job.zkrAbortSec,
        stopAfterFrame: job.stopAfterGameMin !== undefined ? job.stopAfterGameMin * 30 * 60 : undefined,
        lastFrame: Math.round(demo.stream.lastModGameTime * 30),
      });
      zkrLines = run.zkrLines;
      if (run.stoppedEarly) stoppedAtFrame = run.simFrame;
      log.info(`resim reached frame=${run.simFrame} phase=${run.phase}${run.stoppedEarly ? " (truncated test run)" : ""}`);
      // Definitions and malformed lines also count as ZKR output. Only replace
      // a replay with playable tracks. A deliberate stop or post-game kill is OK.
      // So is a demo played to its last packet without a game over (a game that
      // was left before it was decided, or a demo that was never finalized):
      // the engine does not exit after it. A finalized demo with bytes missing
      // is a damaged file and does not count.
      const playedOut = run.demoEnded && (demo.header.demoStreamSize === 0 || demo.complete);
      const finished = (run.code === 0 && !run.timedOut) || run.stoppedEarly ||
        run.snapshot.gameOvers.length > 0 || playedOut;
      if (finished && [...run.snapshot.units.values()].some(u => u.samples.length > 0)) {
        snap = run.snapshot;
      } else {
        log.warn("resim failed or captured no positions; falling back to cheap-parse sections");
      }
    } else {
      log.warn("engine not available; packing cheap-parse sections only (--engine-dir or --engine-version enables resim)");
    }
  }

  let artifactPath = job.outPath ?? path.join(root, "artifacts", `${battleID}.zkr`);
  const resimPacked = snap !== undefined;
  if (!resimPacked && existsSync(artifactPath)) {
    /* a run that captured nothing (broken widget, engine died on the
       demo-port bind because a live Spring session holds it, --no-resim)
       must NEVER regress a good artifact to the M1-only cheap parse:
       park the fallback beside it instead */
    artifactPath = artifactPath.replace(/\.zkr(\.\w+)?$/i, "") + ".cheap.zkr";
    log.warn(`no resim sections captured; the existing artifact is KEPT and the cheap-parse fallback goes to ${artifactPath}`);
  }
  log.info(`packing ${resimPacked ? "resim" : "cheap-parse"} sections ...`);
  mkdirSync(path.dirname(artifactPath), { recursive: true });
  const zkr = snap !== undefined
    ? buildZkrFromResim(snap, {
        demo, posRate: job.posRate, projectiles: job.projectiles,
        lastSimFrame: stoppedAtFrame > 0 ? stoppedAtFrame : undefined,
      })
    : buildZkrFromDemo(demo);
  writeFileSync(artifactPath, zkr);
  log.info(`artifact written: ${artifactPath} (${zkr.byteLength} bytes, resim=${resimPacked})`);

  // map backdrop: every .smf embeds its own minimap; decode it for the viewer.
  // packed .sd7/.sdz map archives count too — a typical install has few loose
  // .smf files but hundreds of archives (their .smf is only inside).
  const searchRoots = [path.join(root, "data", "maps"), path.join(root, "maps")];
  const src = findMapSource(searchRoots, demo.roster.mapName);
  if (src === null) {
    log.warn("no map file (.smf/.sd7/.sdz) in the staged data; viewer keeps the plain backdrop (--data-root enables map extraction)");
  } else {
    /* map image is named after the artifact (battle.zkr -> battle.map.png):
       one viewer directory now hosts SEVERAL replays, and each needs its
       own backdrop — a fixed "map.png" would be overwritten by every resim */
    const base = path.basename(artifactPath).replace(/\.[^.]*$/, "");
    const mapPng = path.join(path.dirname(artifactPath), base + ".map.png");
    const dims = src.kind === "smf"
      ? extractMapImage(src.path, mapPng)
      : extractMapImageFromArchive(src.path, mapPng, { mapName: demo.roster.mapName ?? undefined });
    const nameKey = JSON.stringify(demo.roster.mapName ?? null);
    if (dims !== null) {
      log.info(`map backdrop extracted: ${mapPng} (${dims.w}x${dims.h}) from ${path.basename(src.path)} [${src.kind}] (startscript mapName=${nameKey})`);
    } else if (src.kind === "smf") {
      log.warn(`map minimap extraction failed for ${src.path} (startscript mapName=${nameKey}); viewer keeps the plain backdrop`);
    } else if (findSevenZip() === null) {
      log.warn(`matched packed map ${path.basename(src.path)} [${src.kind}] but no 7-Zip found to extract it (startscript mapName=${nameKey}); install 7-Zip or set ZKR_7Z; viewer keeps the plain backdrop`);
    } else {
      log.warn(`map minimap extraction failed from ${path.basename(src.path)} [${src.kind}] (startscript mapName=${nameKey}); viewer keeps the plain backdrop`);
    }
  }

  return {
    battleID,
    demoPath,
    artifactPath,
    resimulated: resimPacked,
    zkrLines,
    sections: snap === undefined
      ? ["META", "ROST", "CHAT", "DRAW", "MACR", "ECO", "PSTA"]
      : ["META", "ROST", "UDEF", "WDEF", "POS", "EVNT", "PROJ", "LINK", "CHAT", "DRAW", "MACR", "ECO", "PSTA"],
  };
}

export function injectWidget(
  gameDataDir: string,
  speedFactor = 5,
  log: Logger = consoleLogger,
  projPreset: ProjectilePreset = "heavy",
): string | null {
  const widgetsDir = path.join(gameDataDir, "LuaUI", "Widgets");
  if (!existsSync(widgetsDir)) {
    log.warn(`no LuaUI/Widgets dir at ${widgetsDir}; widget not injected`);
    return null;
  }
  const speedPresses = speedUpPressesFor(speedFactor);
  const widgetSource = SNAPSHOT_WIDGET_LUA
    .replace(/__ZKR_SPEEDUP_PRESSES__/g, String(speedPresses))
    .replace(/__ZKR_SPEED_FACTOR__/g, String(speedFactor))
    .replace(/__ZKR_PROJ_MODE__/g, projPreset);
  const widgetPath = path.join(widgetsDir, SNAPSHOT_WIDGET_NAME);
  writeFileSync(widgetPath, widgetSource);
  log.info(`snapshot widget injected: ${widgetPath}`);
  return widgetPath;
}

/** Zero-K loads raw (local) widgets only when LuaUI/Config/ZK_data.lua has a
 *  "Local Widgets Config" entry (LuaUI/cawidgets.lua); a fresh write dir has
 *  none, so on a clean machine the injected widget never loads and the resim
 *  records nothing. This minimal config switches local widgets on. */
export const LOCAL_WIDGETS_CONFIG =
  'return {\n\t["Local Widgets Config"] = {useLocalWidgets = true, useLocalWidgetsFirst = true},\n}\n';

/** Write LOCAL_WIDGETS_CONFIG into the engine's write dir when it has no
 *  ZK_data.lua yet; an existing file is never changed (it only gets a warning
 *  when it lacks the local-widgets entry). */
export function enableLocalWidgets(writeDir: string, log: Logger = consoleLogger): "written" | "kept" {
  const file = path.join(writeDir, "LuaUI", "Config", "ZK_data.lua");
  if (existsSync(file)) {
    if (!readFileSync(file, "utf8").includes("Local Widgets Config")) {
      log.warn(`${file} has no "Local Widgets Config" entry; Zero-K will not load the snapshot widget`);
    }
    return "kept";
  }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, LOCAL_WIDGETS_CONFIG);
  log.info(`local widgets enabled: ${file}`);
  return "written";
}

/** Parse CLI argv into a ResimJob. Exported for tests. */
export function parseArgs(argv: string[]): ResimJob {
  const job: ResimJob = { workDir: ".zkr-work", projectiles: "heavy", posRate: 1 };
  const presetValues = new Set(["none", "beams", "heavy", "all"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = (): string => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`missing value for ${a}`);
      return v;
    };
    switch (a) {
      case "--battle": job.battleID = next(); break;
      case "--demo": job.demoPath = next(); break;
      case "--out": job.outPath = next(); break;
      case "--work-dir": job.workDir = next(); break;
      case "--engine-dir": job.engineDir = next(); break;
      case "--engine-version": job.engineVersion = next(); break;
      case "--script": job.scriptPath = next(); break;
      case "--pos-rate": job.posRate = Math.max(1, Number(next())); break;
      case "--projectiles": {
        const v = next();
        if (!presetValues.has(v)) throw new Error(`invalid --projectiles ${v}`);
        job.projectiles = v as ProjectilePreset;
        break;
      }
      case "--no-resim": job.skipResim = true; break;
      case "--speed": job.speedFactor = Math.max(1, Number(next()) || 1); break;
      case "--no-zkr-sec": job.zkrAbortSec = Math.max(0, Number(next()) | 0); break;
      case "--data-root": job.dataRoot = next(); break;
      case "--timeout": job.timeoutSec = Math.max(1, Number(next()) | 0); break;
      case "--status-every-sec": job.statusEverySec = Math.max(0, Number(next()) | 0); break;
      case "--game-over-grace-sec": job.gameOverGraceSec = Math.max(0, Number(next()) | 0); break;
      case "--stop-after-game-min": {
        const v = Number(next());
        if (!Number.isFinite(v) || v < 1) throw new Error("--stop-after-game-min expects a whole number of minutes >= 1");
        job.stopAfterGameMin = v | 0;
        break;
      }
      default: throw new Error(`unknown flag ${a}`);
    }
  }
  if (!job.battleID && !job.demoPath) throw new Error("one of --battle or --demo is required");
  return job;
}

export async function main(argv: string[]): Promise<number> {
  const log = consoleLogger;
  try {
    const job = parseArgs(argv);
    log.info(`zkr-daemon: demo=${job.demoPath ?? job.battleID} out=${job.outPath ?? "<workDir>"} projectiles=${job.projectiles} posRate=${job.posRate} skipResim=${job.skipResim === true} timeoutSec=${job.timeoutSec ?? 1800} statusEverySec=${job.statusEverySec ?? 5}`);
    const result = await resimBattle(job, log);
    log.info(`done: battle=${result.battleID} artifact=${result.artifactPath} resim=${result.resimulated} zkrLines=${result.zkrLines}`);
    return 0;
  } catch (err) {
    log.error(err instanceof Error ? err.message : String(err));
    log.error("run failed; no artifact was written (or a stale one is left in place)");
    return 1;
  }
}

// executed directly: `node dist/daemon/index.js --demo ...`
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
