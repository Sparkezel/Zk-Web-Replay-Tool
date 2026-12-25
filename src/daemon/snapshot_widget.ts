/**
 * Lua widget injected into the game data by the resim daemon. Hooks engine
 * callins and prints `ZKR <json>` lines on stdout; the daemon captures those
 * into the POS/EVNT/PROJ/LINK/UDEF/WDEF sections (spec §§A-C, §L, probe rate
 * 0.2 s).
 */
export const SNAPSHOT_WIDGET_NAME = "zkreplay_snapshot.lua";

export interface WidgetInjectionOptions {
  /** wanted sim-speed factor; each engine /speedup steps 0.1 below 2x, 0.2 below 5x, 0.5 beyond */
  speedFactor?: number;
}

/** count of `/speedup` sends a widget needs on GameStart to reach the factor */
export function speedUpPressesFor(targetFactor: number): number {
  let presses = 0;
  let speed = 1.0;
  while (speed < targetFactor - 1e-6 && presses < 1000) {
    speed += speed < 2 ? 0.1 : speed < 5 ? 0.2 : 0.5;
    presses++;
  }
  return presses;
}

export const SNAPSHOT_WIDGET_LUA = String.raw`
function widget:GetInfo()
  return {
    name    = "ZKR Snapshot",
    desc    = "Captures POS/EVNT/PROJ/LINK data and prints ZKR lines for the resim daemon",
    author  = "zk-web-replay-tool",
    date    = "2026-07-04",
    license = "GPL-2.0-or-later",
    layer   = 0,
    enabled = true,
  }
end

local probeEvery = 6 -- frames between probes (6 @ 30 fps = 0.2 s)
local knownUnitDefs = {}
local knownWeaponDefs = {}

-- wanted sim-speed factor for fast-forward (templated by the daemon); the
-- engine clamps to GameSetup maxSpeed, /speedup steps 0.1 below 2x, 0.2 below
-- 5x, 0.5 below 10x, 1.0 beyond
local targetSpeed = tonumber("__ZKR_SPEED_FACTOR__") or 1

-- engine bookkeeping units (ZK terraform helper "terraunit") are invisible
-- blobs created by terraform gadgets; tracking their hp/position is noise, so
-- they never get spawn/death events or probe rows
local excludedDefIDs = {}
local excludedUnitIDs = {}

-- shield info per unitdef (computed at udef discovery): the Shield weapon's
-- shieldPower gives the max charge for runtime fraction reads; the radius
-- (>= 200 elmos = area shield in ZK's own classification) travels in the
-- UDEF section and decides circle vs fallback bar in the viewer
local shieldPowerByDef = {}

-- stockpile counters: "stock" = engine stockpile (Trinity, Scylla, Reef,
-- Artemis - every def with canStockpile), "meteors" = the Zenith's
-- meteorsControlled rules param (Zero-K's own tooltip count); lastStock is
-- the last emitted count per unit, so rows land only on a change
local stockKindByDef = {}
local lastStock = {}

-- value-normalized damage per attacker team: raw damage scaled by the
-- victim's cost/health ratio (a 1500 dmg hit on a 3000 hp / 3000m unit
-- counts 1500; on a 300m / 3000 hp unit it counts 150). Emitted once a
-- second as cumulative per-team rows - the stats grid reads a timeline.
-- empByTeam mirrors it for EMP (paralyzer) damage only - excluded from
-- the stats table, kept for the game awards. lastHealth is the last
-- observed hp pool per unit (prior damage events + the 1 s poll) so
-- overkill clamps against what the victim actually had left.
local dmgByTeam = {}
local empByTeam = {}
local lastDmg = {}
local lastHealth = {}

-- the engine's GAIA team id (ZK's neutral side: map auto-neutrals on
-- Flats-and-Forests-style maps, chickens in PvE). The viewer paints
-- gaia's army as its own neutral side in bright grey and keeps it out
-- of every player stat and award; the recorder just needs to tag it.
-- Defined before everything that references it.
local gaiaTeamID = (Spring.GetGaiaTeamID ~= nil and Spring.GetGaiaTeamID()) or -1

-- per-team award accumulators (AWDS section), mirroring ZK's own
-- awards.lua where the game lets an unsynced widget see it:
--   0 fire    value damage by set-unit-on-fire weapons
--   1 navy    value damage by ship attackers (ZK classifies by
--             moveDef.smClass, unreadable from LuaUI; every ZK hull is
--             named ship*, which is the game's own convention)
--   2 air     value damage by flying attackers (drones/dontcount excluded)
--   3 shell   value damage by immobile attackers minus the "small"
--             statics ZK exempts (silos, artillery, mines)
--   4 nux     value damage by the big static superweapons (nuke silo,
--             Starlight, Zenith, DRP, mahlazer)
--   5 kam     value damage by the kamikaze self-destructors
--   6 comm    value damage by dynamic commanders
--   7 repair  hp restored on a team's finished units beyond the def's
--             own regen (the Handyman award; builder-agnostic: credit
--             goes to the team whose unit was repaired)
--   8 cap     value of enemy units captured (awards.lua UnitTaken)
--   9 share   NET value of units shared between allied teams
--  10 reclaim cumulative metal reclaimed (the endgame-graphs gadget's
--             stats_history_metal_reclaim_current rules param - the
--             same source awards.lua reads at game over)
-- clsByTeam[team][field] = cumulative; lastCls[key] = last EMITTED
-- quantized value (key = team * 16 + field)
local AWD_FIRE, AWD_NAVY, AWD_AIR, AWD_SHELL, AWD_NUX, AWD_KAM, AWD_COMM = 0, 1, 2, 3, 4, 5, 6
local AWD_REPAIR, AWD_CAP, AWD_SHARE, AWD_RECLAIM = 7, 8, 9, 10
local clsByTeam = {}
local lastCls = {}
local lastTeamByUnit = {}
local function clsAdd(field, team, amount)
  if team == nil or team < 0 or team == gaiaTeamID then return end
  local t = clsByTeam[team]
  if t == nil then t = {} clsByTeam[team] = t end
  t[field] = (t[field] or 0) + amount
end

-- ZK's own award classification tables (awards.lua): the big static
-- superweapons, the "small" statics exempt from the shell award, the
-- kamikaze self-destructors
local AWD_STATIC_BIG = { staticnuke = true, mahlazer = true, starlight_satellite = true,
  zenith = true, raveparty = true }
local AWD_STATIC_SMALL = { staticheavyarty = true, seismic = true, tacnuke = true,
  empmissile = true, missileslow = true, napalmmissile = true, wolverine_mine = true }
local AWD_KAMIKAZE = { shieldbomb = true, jumpbomb = true, gunshipbomb = true,
  jumpscout = true, amphbomb = true, subscout = true, chicken_dodo = true }
local flamerByWeapon = {}
local awardClassCache = {}
local function isFlamerWeapon(wdefID)
  if wdefID == nil then return false end
  local f = flamerByWeapon[wdefID]
  if f == nil then
    local wd = WeaponDefs[wdefID]
    f = (wd ~= nil and (wd.customParams or {}).setunitsonfire ~= nil) or false
    flamerByWeapon[wdefID] = f
  end
  return f
end
-- which class-damage award an ATTACKER def feeds, mirroring awards.lua's
-- precedence: statics first (nux / shell), then kamikaze, air, navy, comm
local function awardClassOf(defID)
  if defID == nil then return nil end
  local c = awardClassCache[defID]
  if c == nil then
    local ad = UnitDefs[defID]
    c = -1
    if ad ~= nil then
      local n = string.lower(ad.name or "")
      local cp = ad.customParams or {}
      if AWD_STATIC_BIG[n] then c = AWD_NUX
      elseif (not ad.canMove) and not AWD_STATIC_SMALL[n] then c = AWD_SHELL
      elseif AWD_KAMIKAZE[n] then c = AWD_KAM
      elseif ad.canFly and not (cp.dontcount or cp.is_drone) then c = AWD_AIR
      elseif string.find(n, "^ship") then c = AWD_NAVY
      elseif cp.dynamic_comm then c = AWD_COMM end
    end
    awardClassCache[defID] = c
  end
  if c >= 0 then return c end
  return nil
end
-- live per-unit states (slow/EMP/disarm/fire): last-emitted snapshot per
-- unit for sparsity, plus the overflow rows for the current probe (the
-- flush emits them chunked under the engine's console-line cap, exactly
-- like pos rows; each row carries its own frame)
-- forward declaration: flushStatRows (below) emits through the same
-- line-emitter as every other widget row — the local must exist before
-- any function that references it is COMPILED, or the reference compiles
-- as a nil global and blows up at the first stat flush
local emit

local lastStates = {}
-- the weapon and frame of each unit's last hit (UnitDamaged): Zero-K's
-- widget handler passes no weaponDefID to UnitDestroyed (LuaUI/cawidgets.lua
-- forwards six arguments), so the killing weapon is the hit of the death frame
local lastHit = {}
local statRows = {}
local function flushStatRows()
  if #statRows == 0 then return end
  local STAT_LINE_BUDGET = 2048
  local out, len = {}, 0
  for i = 1, #statRows do
    if len + #statRows[i] + 1 > STAT_LINE_BUDGET then
      emit('{"t":"stat","p":[' .. table.concat(out, ",") .. ']}')
      out, len = {}, 0
    end
    out[#out + 1] = statRows[i]
    len = len + #statRows[i] + 1
  end
  if #out > 0 then emit('{"t":"stat","p":[' .. table.concat(out, ",") .. ']}') end
  statRows = {}
end

function emit(json)
  Spring.Echo("ZKR " .. json)
end

-- the award-tap gadget's dispatch target (synced Script.LuaUI -> this
-- callin): the gadget only emits when this exists, which keeps it silent
-- in normal local games where the ZKR widget is never loaded
function ZkrGawd(json)
  emit(json)
end
widgetHandler:RegisterGlobal("ZkrGawd", ZkrGawd)

-- integer elmo (2-3 bytes shorter per coord than %.3f; the packer quantizes
-- to u16 anyway) - "null" when the engine returned nothing
local function ipos(v)
  if v == nil then return "null" end
  return string.format("%d", math.floor(v))
end

local function num(v)
  v = tonumber(v)
  if v == nil then return "null" end
  return string.format("%.3f", v)
end

-- raw 0..1 fraction ("null" when unknown); the daemon scales to 0..255 at pack time
local function frac(v)
  v = tonumber(v)
  if v == nil or v < 0 then return "null" end
  return string.format("%.3f", math.max(0, math.min(1, v)))
end

local function maybeUdef(defID)
  if defID == nil or knownUnitDefs[defID] then return end
  knownUnitDefs[defID] = true
  local d = UnitDefs[defID]
  if d == nil then return end
  -- area cloaker detection (Iris, Onion, ...): the cloak field radius comes
  -- either from a Cloaker-type weapon's range (engine-side cloaking) or from
  -- the unitdef custom params (gadget-implemented area cloak, e.g. ZK's
  -- Cloaker Shield); whichever carries a number wins
  local cloakRadius = nil
  local weapons = d.weapons or {}
  for i = 1, #weapons do
    local wd = WeaponDefs[weapons[i] ~= nil and (weapons[i].weaponDef or weapons[i][1]) or nil]
    if wd ~= nil and wd.range ~= nil and wd.range > 0 then
      local wtype = string.lower(wd.type or "")
      if wtype:find("cloak", 1, true) then
        cloakRadius = wd.range
        break
      end
    end
  end
  if cloakRadius == nil then
    -- ZK's area-cloak gadget carries the field radius as a dedicated param
    -- (real def: area_cloak_radius = 350 alongside area_cloak_recloak_rate
    -- = 800 etc - matching any "*cloak*" key is ambiguous, so match the
    -- radius key exactly first, then *_cloak_radius suffixed keys)
    local cp = d.customParams or d.customparams or {}
    local radius = tonumber(cp["area_cloak_radius"]) or tonumber(cp.area_cloak_radius)
    if radius == nil then
      for k, v in pairs(cp) do
        if type(v) == "string" and string.sub(string.lower(k), -13) == "_cloak_radius" then
          local n = tonumber(v)
          if n ~= nil and n >= 50 then radius = n break end
        end
      end
    end
    if radius ~= nil then cloakRadius = radius end
  end
  -- shield discovery: the first Shield-type weapon carries radius/max
  -- charge (shieldPower). Radius >= 200 = area shield (aspis, aegis,
  -- funnelweb, comm areashield module); smaller personal shields (thug,
  -- felon, comm personal module) get the fallback bar only
  local shieldRadius, shieldPower
  for i = 1, #weapons do
    local wd = WeaponDefs[weapons[i] ~= nil and (weapons[i].weaponDef or weapons[i][1]) or nil]
    if wd ~= nil and wd.type == "Shield" then
      shieldRadius = wd.shieldRadius or 0
      shieldPower = wd.shieldPower or 0
      break
    end
  end
  if shieldRadius ~= nil then
    shieldPowerByDef[defID] = shieldPower
  end
  if d.canStockpile then
    stockKindByDef[defID] = "stock"
  elseif d.name == "zenith" then
    stockKindByDef[defID] = "meteors"
  end
  local cr = ""
  if cloakRadius ~= nil then cr = ',"cr":' .. cloakRadius end
  local sr = ""
  if shieldRadius ~= nil then
    sr = ',"sr":' .. shieldRadius .. ',"sp":' .. shieldPower
  end
  -- anti-nuke coverage: ZK's own coverage widget reads the same param
  -- (staticantinuke: nuke_coverage = 2500 elmos); units without it (the
  -- missiles themselves, fake launchers) simply omit the field
  local cpU = d.customParams or d.customparams or {}
  local anc = tonumber(cpU.nuke_coverage)
  local an = ""
  if anc ~= nil then an = ',"anc":' .. anc end
  emit('{"t":"udef","d":' .. defID .. ',"n":"' .. d.name .. '","m":' .. num(d.metalCost) ..
    ',"hp":' .. num(d.health) .. ',"mv":' .. (d.canMove and 1 or 0) ..
    ',"ic":"' .. (d.iconType or "") .. '","hn":"' .. (d.humanName or "") .. '"' .. cr .. sr .. an .. '}')
end

-- Zero-K marks most fake weapons (targeting proxies, bogus bombs) with
-- customParams.bogus - its own cmd_fire_once and unit_show_shooter gadgets
-- read it; a few carry only a description that starts with "Fake" (the
-- Reef's Fake Targeting Weapon, the Outlaw's Fake Weapon)
local function isFakeWeapon(d, cp)
  if cp ~= nil and cp.bogus ~= nil then
    return true
  end
  return tostring(d.description or ""):find("^Fake") ~= nil
end

local function maybeWdef(defID)
  if defID == nil or defID < 0 or knownWeaponDefs[defID] then return end
  knownWeaponDefs[defID] = true
  local d = WeaponDefs[defID]
  if d == nil then return end
  local cp = d.customParams or {}
  -- explosion AOE: ZK's attack-AoE widget's precedence (gui_aoe override,
  -- then the engine's damageAreaOfEffect); napalm ground patches carry
  -- their own radius/duration separately (area_damage = 1)
  local aoe = tonumber(cp.gui_aoe) or tonumber(d.damageAreaOfEffect) or 0
  local adr, adu = 0, 0
  -- napalm flag: ZK's own lups_napalm gadget classes a weapon as napalm by
  -- its description (e.g. "Napalm Mortar") or lups_napalm_fx/lups_heat_fx;
  -- area_damage ALONE also covers slow fields (missileslow) and
  -- Placeholder's black hole (jumpblackhole), which must NOT paint fire
  -- patches in the viewer
  local nd = 0
  if tostring(d.description or ""):lower():find("napalm", 1, true)
     or cp.lups_napalm_fx ~= nil or cp.lups_heat_fx ~= nil then nd = 1 end
  -- area-damage radius/duration record for EVERY area_damage weapon, not
  -- just napalm: Zeno's slow field and Placeholder's black hole carry the
  -- same customParams, and the VIEWER decides by nd (fire) or by weapon
  -- name (slow field) what paints; napalm without explicit params keeps
  -- the old aoe/15s fallback
  if nd == 1 or cp.area_damage ~= nil or cp.area_damage_radius ~= nil then
    adr = tonumber(cp.area_damage_radius) or 0
    adu = tonumber(cp.area_damage_duration) or 0
    if cp.area_damage == nil then adr, adu = aoe, 15 end
  end
  emit('{"t":"wdef","d":' .. defID .. ',"n":"' .. (d.name or "") .. '","w":"' .. (d.type or "") ..
    '","r":' .. num(d.range) .. ',"th":' .. num(d.trajectoryHeight) ..
    ',"aoe":' .. num(aoe) .. ',"adr":' .. num(adr) .. ',"adu":' .. num(adu) ..
    ',"nd":' .. nd ..
    ',"cp":{"isnuke":"' .. tostring(cp.isnuke or "") ..
    '","interceptor":"' .. tostring(cp.interceptor or "") ..
    '","bogus":"' .. (isFakeWeapon(d, cp) and "1" or "") .. '"}}')
end

function widget:Initialize()
  for defID = 1, #UnitDefs do
    if UnitDefs[defID] ~= nil and UnitDefs[defID].name == "terraunit" then
      excludedDefIDs[defID] = true
    end
  end
  emit('{"t":"meta","w":' .. num(Game.mapSizeX) .. ',"h":' .. num(Game.mapSizeZ) .. '}')
  -- gaia team id: the viewer paints the neutral side in bright grey and
  -- keeps it out of player stats and awards
  emit('{"t":"gaia","g":' .. num(gaiaTeamID) .. '}')
  -- initial-unit sweep: LuaRules gadgets run before LuaUI, so units they
  -- create at game start (this demo's mod spawns the whole neutral army in
  -- its start gadget) never fire UnitCreated here. Emit their spawn rows
  -- now, or their POS tracks carry no team/defID and the viewer drops them
  -- as engine helpers (measured on Flats and Forests: 536 neutral units).
  local units = Spring.GetAllUnits()
  for i = 1, #units do
    local uid = units[i]
    local defID = Spring.GetUnitDefID(uid) or -1
    if excludedDefIDs[defID] then
      excludedUnitIDs[uid] = true
    else
      maybeUdef(defID)
      local name = ""
      if defID > 0 and UnitDefs[defID] ~= nil then name = UnitDefs[defID].name or "" end
      local x, _, z = Spring.GetUnitPosition(uid)
      emit('{"t":"spawn","f":' .. Spring.GetGameFrame() .. ',"u":' .. uid ..
        ',"d":' .. defID .. ',"n":"' .. name .. '","tm":' .. num(Spring.GetUnitTeam(uid)) ..
        ',"b":-1,"bd":-1,"x":' .. num(x) .. ',"z":' .. num(z) .. '}')
    end
  end
end

function widget:UnitCreated(unitID, unitDefID, unitTeam, builderID)
  if excludedDefIDs[unitDefID] then excludedUnitIDs[unitID] = true return end
  maybeUdef(unitDefID)
  local name = ""
  if unitDefID ~= nil and UnitDefs[unitDefID] ~= nil then name = UnitDefs[unitDefID].name or "" end
  local builderDef = -1
  if builderID ~= nil and builderID > 0 then
    builderDef = Spring.GetUnitDefID(builderID) or -1
    maybeUdef(builderDef)
  end
  local x, _, z = Spring.GetUnitPosition(unitID)
  emit('{"t":"spawn","f":' .. Spring.GetGameFrame() .. ',"u":' .. unitID ..
    ',"d":' .. (unitDefID or -1) .. ',"n":"' .. name .. '","tm":' .. (unitTeam or -1) ..
    ',"b":' .. (builderID or -1) .. ',"bd":' .. builderDef ..
    ',"x":' .. num(x) .. ',"z":' .. num(z) .. '}')
end

function widget:UnitDestroyed(unitID, unitDefID, unitTeam, attackerID, attackerDefID, attackerTeam, weaponDefID)
  lastStates[unitID] = nil
  lastStock[unitID] = nil
  lastHealth[unitID] = nil
  lastTeamByUnit[unitID] = nil
  if excludedDefIDs[unitDefID] then excludedUnitIDs[unitID] = nil return end
  -- a hit in this frame (or the one before) is the killing blow; anything
  -- older is not (self-destruct, reclaim and morph deaths get -1)
  local hit = lastHit[unitID]
  lastHit[unitID] = nil
  local killWeapon = weaponDefID or -1
  if weaponDefID == nil and hit ~= nil and Spring.GetGameFrame() - hit.f <= 1 then
    killWeapon = hit.w
  end
  maybeWdef(killWeapon)
  emit('{"t":"death","f":' .. Spring.GetGameFrame() .. ',"u":' .. unitID ..
    ',"k":' .. (attackerID or -1) .. ',"kt":' .. (attackerTeam or -1) ..
    ',"w":' .. killWeapon .. '}')
end

-- wreck features: Spring spawns a *_dead / *_heap feature when a unit dies;
-- reclaiming (or collapsing) destroys it, so the viewer can paint wreck
-- dots with the engine-authoritative metal and remove them on reclaim.
-- The headless resim engine (spring-headless.exe) does NOT deliver the
-- unsynced FeatureCreated/FeatureDestroyed callins (proven on the Otago
-- resim: 1015 corpses, zero wrk lines despite on-map reclamation), so the
-- lifecycle is POLLED once per second over Spring.GetAllFeatures() - new
-- wreck-named features are announced, disappeared ones uwrk'd. Where the
-- callins do fire they share the same registry and nothing double-emits.
-- The registry value is the last EMITTED {x, z}: the poll also re-emits a
-- wrk row for any KNOWN feature that has moved >= 4 elmos since its last
-- row, so falling/tumbling aircraft wrecks (the engine spawns the feature
-- at the death spot in the air, then it falls and can slide) leave a short
-- position trail instead of a dot parked at the point of death.
local wreckFeatures = {}
local wreckDefCache = {}

function isWreckFeatureName(name)
  if name == nil then return false end
  return string.find(name, "_dead", -5, true) ~= nil
    or string.find(name, "_heap", -5, true) ~= nil
    or string.find(name, "_wreck", -6, true) ~= nil
end

local function isWreckDefID(fdid)
  if fdid == nil then return false end
  local cached = wreckDefCache[fdid]
  if cached == nil then
    local fd = FeatureDefs[fdid]
    cached = (fd ~= nil and isWreckFeatureName(fd.name)) or false
    wreckDefCache[fdid] = cached
  end
  return cached
end

local function emitWreck(featureID, fdid)
  local fd = FeatureDefs[fdid]
  local x, _, z = Spring.GetFeaturePosition(featureID)
  emit('{"t":"wrk","f":' .. Spring.GetGameFrame() .. ',"u":' .. featureID ..
    ',"m":' .. num(fd and fd.metal) ..
    ',"x":' .. num(x) .. ',"z":' .. num(z) .. '}')
  -- the registry carries the last EMITTED position: the movement poll
  -- below compares against it, so a wreck row lands only when the
  -- feature actually moved since the last row (aircraft wrecks fall
  -- and tumble for a second or two; ground wrecks never move and
  -- never re-emit)
  wreckFeatures[featureID] = { x = x or 0, z = z or 0 }
end

function widget:FeatureCreated(featureID)
  local fdid = Spring.GetFeatureDefID(featureID)
  if not isWreckDefID(fdid) or wreckFeatures[featureID] then return end
  emitWreck(featureID, fdid)
end

function widget:FeatureDestroyed(featureID)
  if not wreckFeatures[featureID] then return end
  wreckFeatures[featureID] = nil
  emit('{"t":"uwrk","f":' .. Spring.GetGameFrame() .. ',"u":' .. featureID .. '}')
end

-- ---- engagements: who is fighting whom --------------------------------
-- Users want to see how fights flow: a small arrow from the attacker to
-- its current target while the two are engaged. Ground truth is the
-- engine's own UnitDamaged callin (a spectator/replay view sees every
-- hit). Emit an "eng" row when an attacker's victim CHANGES, plus a
-- keep-alive refresh every 18 frames (0.6 s) while the SAME pair keeps
-- landing hits - the viewer holds an arrow alive for ~1.2 s past the
-- last row, so a healthy fight never flickers. One row per (attacker,
-- victim, 0.6 s) instead of one per damage tick keeps a big 8v8 in the
-- low thousands of rows. Excluded, matching the user's spec: ballistic
-- artillery GUNS (Cannon type with trajectoryHeight > 0 - the arcs
-- already have their own flight layer) and the strategic silo missiles
-- (they have their own strike/blast layers and would flood the map);
-- everything else records - assaults, raiders, riots, AA, skirms with
-- lobbed rockets (Recluse's arc is a 1.5-elmo MissileLauncher hop, not
-- artillery), beams, lightning guns, flamethrowers.
local ENG_MISSILE_DEFS = {
  tacnuke = true, empmissile = true, missileslow = true,
  seismic = true, napalmmissile = true, staticnuke = true, staticantinuke = true,
}
-- artillery units never draw engagement arrows: their shells/rockets already
-- have the FLIGHT layer, and arrows to targets 1.5k elmos away are noise.
-- Census from ZK's own unit data (every unit whose description says
-- artillery). Sling, Racketeer, Impaler and Phantom are REINSTATED by user
-- ruling - their arrows return with painterly colours in the viewer.
-- Firewalker's mortar is a Cannon WITHOUT trajectoryHeight and Merlin's
-- rocket battery flies flat (th=1), so the weapon-level gates can never
-- catch these - the exclusion is per ATTACKER UNIT, not per weapon.
-- Lobbed skirm rockets (Recluse th=1.5, r250) stay eligible precisely
-- because their unit is not in this table.
local ENG_ARTY_DEFS = {
  hoverarty = true, jumparty = true,
  shiparty = true, shipheavyarty = true, staticarty = true, striderarty = true,
  tankarty = true, tankheavyarty = true, veharty = true,
  chickenblobber = true, chickenr = true, chickenspire = true,
}
local engLast = {}   -- attackerUnitID -> { v = victimUnitID, f = frame of last emit }
function widget:UnitDamaged(unitID, unitDefID, unitTeam, damage, paralyzer,
                            weaponDefID, projectileID, attackerID, attackerDefID, attackerTeam)
  -- value-normalized damage accumulation (the stats grid's "Dmg dealt"):
  -- recorded for EVERY damaging weapon, before the engagement-arrow
  -- filters below - artillery and silo missiles deal value too.
  -- EMP (paralyzer) ticks are EXCLUDED here but tracked separately in
  -- empByTeam - game awards lean on them, the stats table must not.
  -- Overkill is clamped: a hit can never deal more value than the hp the
  -- victim had left (mirrors "value destroyed", keeps the column
  -- reconcilable with "Value killed")
  if damage ~= nil and damage > 0 and unitTeam ~= gaiaTeamID then
    local vd = UnitDefs[unitDefID]
    local hp = vd and vd.health or 0
    local cost = vd and vd.metalCost or 0
    if hp > 0 and cost > 0 then
      local at = attackerTeam
      if (at == nil or at < 0) and attackerID ~= nil and attackerID > 0 then
        at = Spring.GetUnitTeam(attackerID)
      end
      if at ~= nil and at >= 0 and at ~= gaiaTeamID then
        if paralyzer then
          -- EMP damage: excluded from the stats table, tracked separately
          -- for the game awards (a stunner's contribution is real, just
          -- not destruction)
          empByTeam[at] = (empByTeam[at] or 0) + damage * (cost / hp)
        else
          -- overkill clamp: credit at most the hp the victim had LEFT.
          -- GetUnitHealth is POST-hit (a killing blow reads 0), so the
          -- pre-hit pool comes from last observed health: prior damage
          -- events keep it exact, and the 1 s poll catches regen/heals
          -- between fights. Untracked victims clamp at max health
          local preHit = lastHealth[unitID] or hp
          local effective = math.min(damage, preHit)
          local post = Spring.GetUnitHealth(unitID)
          lastHealth[unitID] = post ~= nil and math.max(0, post) or math.max(0, preHit - effective)
          local vdam = effective * (cost / hp)
          dmgByTeam[at] = (dmgByTeam[at] or 0) + vdam
          -- ZK-style class damage for the awards (awards.lua): the SAME
          -- value metric, split per attacker class - a flamer weapon adds
          -- fire ON TOP of the class award exactly like the game does
          if isFlamerWeapon(weaponDefID) then clsAdd(AWD_FIRE, at, vdam) end
          local cls = awardClassOf(attackerDefID)
          if cls ~= nil then clsAdd(cls, at, vdam) end
        end
      end
    end
  end
  if weaponDefID ~= nil then
    lastHit[unitID] = { w = weaponDefID, f = Spring.GetGameFrame() }
  end
  if attackerID == nil or attackerID <= 0 or attackerID == unitID then return end
  local ad = attackerDefID and UnitDefs[attackerDefID]
  if ad == nil then return end
  local an = string.lower(ad.name or "")
  if ENG_MISSILE_DEFS[an] or an == "terraunit" or string.find(an, "^fakeunit") then return end
  if ENG_ARTY_DEFS[an] then return end
  -- ballistic artillery ARTILLERY GUNS: they draw flights, not
  -- engagements. Cannon-with-trajectoryHeight only: lobbed skirm
  -- rockets (Recluse, spiderskirm, carries a gentle 1.5-elmo arc;
  -- Scalpel/Fencer likewise) are MissileLaunchers, not artillery, and
  -- their arrows WERE being swallowed by a bare trajectoryHeight test
  local wd = weaponDefID and WeaponDefs[weaponDefID]
  if wd ~= nil and wd.type == "Cannon" and (wd.trajectoryHeight or 0) > 0 then return end
  local f = Spring.GetGameFrame()
  local last = engLast[attackerID]
  if last ~= nil and last.v == unitID and f - last.f < 18 then return end
  engLast[attackerID] = { v = unitID, f = f }
  emit('{"t":"eng","f":' .. f .. ',"u":' .. attackerID .. ',"v":' .. unitID .. '}')
end

-- 1-second lifecycle poll (the headless engine skips the callins above)
local function pollWreckFeatures()
  local alive = {}
  local feats = (Spring.GetAllFeatures ~= nil and Spring.GetAllFeatures()) or {}
  for i = 1, #feats do
    local fid = feats[i]
    alive[fid] = true
    if not wreckFeatures[fid] then
      local fdid = Spring.GetFeatureDefID(fid)
      if isWreckDefID(fdid) then
        emitWreck(fid, fdid)
      end
    else
      -- movement poll: a wreck feature that MOVED since its last row
      -- re-emits one (falling aircraft wrecks tumble for a second or
      -- two before settling; ground wrecks never move, so the common
      -- case costs one GetFeaturePosition per feature per second and
      -- emits nothing). Threshold 4 elmos absorbs the num()
      -- quantization and feature-origin jitter
      local x, _, z = Spring.GetFeaturePosition(fid)
      local last = wreckFeatures[fid]
      if x and last and (math.abs(x - last.x) >= 4 or math.abs(z - last.z) >= 4) then
        emitWreck(fid, Spring.GetFeatureDefID(fid))
      end
    end
  end
  for fid in pairs(wreckFeatures) do
    if not alive[fid] then
      wreckFeatures[fid] = nil
      emit('{"t":"uwrk","f":' .. Spring.GetGameFrame() .. ',"u":' .. fid .. '}')
    end
  end
end

-- 1-second stockpile poll: one row per unit whose count changed since its
-- last row (a Trinity changes every few minutes, a gathering Zenith about
-- once a second); rows are chunked under the console-line cap like stat rows
local function pollStockpiles(units, frame)
  local rows, len = {}, 0
  for i = 1, #units do
    local uid = units[i]
    local kind = stockKindByDef[Spring.GetUnitDefID(uid)]
    if kind ~= nil then
      local n
      if kind == "stock" then
        n = Spring.GetUnitStockpile(uid)
      else
        n = Spring.GetUnitRulesParam(uid, "meteorsControlled")
      end
      n = math.floor(tonumber(n) or 0)
      if lastStock[uid] ~= n then
        lastStock[uid] = n
        local row = "[" .. uid .. "," .. frame .. "," .. n .. "]"
        if len + #row + 1 > 2048 then
          emit('{"t":"stk","p":[' .. table.concat(rows, ",") .. ']}')
          rows, len = {}, 0
        end
        rows[#rows + 1] = row
        len = len + #row + 1
      end
    end
  end
  if #rows > 0 then
    emit('{"t":"stk","p":[' .. table.concat(rows, ",") .. ']}')
  end
end

-- 15-second team-stat poll: the ECO timeline normally rides the demo's
-- trailing team-stat block, but demos finalized by some servers carry
-- ZERO rows (measured: Otago and Comet Catcher finalize empty) - so the
-- widget records the same timeline itself from the engine's own team-stat
-- history (Spring.GetTeamStatsHistory - the exact stream the demo block
-- is cut from; ZK's own end-graph widget reads it the same way; note
-- Spring.GetTeamStats does NOT exist in this engine build and killed
-- the widget at frame 0 when first tried). Rows are consumed
-- incrementally, one poll per 450 frames, each row carrying its own
-- frame; [team, frame, metalProduced, metalUsed, metalExcess,
-- energyProduced, energyUsed, energyExcess, damageDealt, damageReceived,
-- unitsProduced, unitsDied, unitsKilled] - numbers rounded to 2 decimals
local TST_FIELDS = { "metalProduced", "metalUsed", "metalExcess", "energyProduced",
  "energyUsed", "energyExcess", "damageDealt", "damageReceived",
  "unitsProduced", "unitsDied", "unitsKilled" }
local tstNext = {}
local function pollTeamStats(frame)
  local rows, len = {}, 0
  for _, team in ipairs(Spring.GetTeamList()) do
    if team >= 0 and team ~= gaiaTeamID then
      -- reclaim: ZK's endgame-graphs gadget publishes per-team cumulative
      -- metal reclaimed as a rules param (awards.lua reads the same one at
      -- game over); nil on maps/mods without the gadget or when the
      -- spectator cannot see the param - reclaim simply records 0 then.
      -- GetTeamRulesParam returns NO value when the param is unset - read
      -- it into a local before tonumber() or the zero-argument call throws
      local rcp = Spring.GetTeamRulesParam ~= nil
        and Spring.GetTeamRulesParam(team, "stats_history_metal_reclaim_current") or nil
      local rc = tonumber(rcp)
      if rc ~= nil and rc > 0 then
        local t = clsByTeam[team]
        if t == nil then t = {} clsByTeam[team] = t end
        t[AWD_RECLAIM] = rc
      end
      local first = tstNext[team] or 0
      local hist = Spring.GetTeamStatsHistory(team, first)
      if hist ~= nil then
        for i = 1, #hist do
          local s = hist[i]
          if s ~= nil and s.frame ~= nil then
            local parts = { tostring(team), tostring(s.frame) }
            for j = 1, #TST_FIELDS do
              parts[#parts + 1] = string.format("%.2f", tonumber(s[TST_FIELDS[j]]) or 0)
            end
            local row = "[" .. table.concat(parts, ",") .. "]"
            if len + #row + 1 > 2048 then
              emit('{"t":"tst","p":[' .. table.concat(rows, ",") .. ']}')
              rows, len = {}, 0
            end
            rows[#rows + 1] = row
            len = len + #row + 1
            tstNext[team] = first + i
          end
        end
      end
    end
  end
  if #rows > 0 then
    emit('{"t":"tst","p":[' .. table.concat(rows, ",") .. ']}')
  end
  -- ENERGY and METAL INCOME (capacity) the way the game's player list shows
  -- it: the history stream's produced columns are demand-throttled, so a
  -- fusion idling over full storage records almost nothing there - the
  -- "powerhouse" award needs the real production rate. Polled every 15 s
  -- alongside the history batch; one row per non-gaia team.
      if frame ~= nil then
    local inc, n = {}, 0
    for _, team in ipairs(Spring.GetTeamList()) do
      if team >= 0 and team ~= gaiaTeamID then
        local eInc, mInc, mo, moRaw
        if Spring.GetTeamRulesParam ~= nil then
          -- ZK's own numbers: the overdrive gadget publishes exactly what
          -- the top bar shows (2 advanced geos = +200/s even when storage
          -- is full and the engine's produced/income columns throttle).
          -- CAUTION: GetTeamRulesParam returns NO value (not nil) for an
          -- unset param - feeding the call straight into tonumber() calls
          -- it with zero arguments ("value expected"), cawidgets then
          -- removes the widget and the resim captures nothing. Read into a
          -- local first; tonumber(nil) is a safe nil.
          local ep = Spring.GetTeamRulesParam(team, "OD_team_energyIncome")
          local mb = Spring.GetTeamRulesParam(team, "OD_team_metalBase")
          moRaw = Spring.GetTeamRulesParam(team, "OD_team_metalOverdrive")
          local mm = Spring.GetTeamRulesParam(team, "OD_team_metalMisc")
          eInc = tonumber(ep)
          mo = tonumber(moRaw) or 0
          mInc = (tonumber(mb) or 0) + mo + (tonumber(mm) or 0)
        end
        if eInc == nil and Spring.GetTeamResources ~= nil then
          -- fallback for mods without overdrive: best the engine offers
          local _, _, _, ei = Spring.GetTeamResources(team, "energy")
          local _, _, _, mi = Spring.GetTeamResources(team, "metal")
          eInc, mInc = ei, mi
        end
        if eInc ~= nil or mInc ~= nil then
          n = n + 1
          -- 4th value: the OVERDRIVE metal component on its own - FW's
          -- "Economic Powerhouse" integrates exactly this stream
          inc[n] = "[" .. team .. "," ..
            string.format("%.1f", tonumber(eInc) or 0) .. "," ..
            string.format("%.1f", tonumber(mInc) or 0) .. "," ..
            string.format("%.1f", mo or 0) .. "]"
        end
      end
    end
    if n > 0 then
      emit('{"t":"inc","f":' .. frame .. ',"d":[' .. table.concat(inc, ",") .. ']}')
    end
  end
end

-- 1-second damage poll: one batched row per second carrying every team
-- whose cumulative changed; rows are [team, frame, cumDmg, empDmg] -
-- the table column reads cumDmg, the game awards also get empDmg
local function pollDamage(frame)
  local rows, len = {}, 0
  for team = 0, 63 do
    local cum = dmgByTeam[team]
    local emp = empByTeam[team]
    if cum ~= nil or emp ~= nil then
      cum = math.floor((cum or 0) * 100 + 0.5) / 100
      emp = math.floor((emp or 0) * 100 + 0.5) / 100
      local last = lastDmg[team]
      if last == nil or last[1] ~= cum or last[2] ~= emp then
        lastDmg[team] = { cum, emp }
        local row = "[" .. team .. "," .. frame .. "," .. string.format("%.2f", cum) .. "," .. string.format("%.2f", emp) .. "]"
        if len + #row + 1 > 2048 then
          emit('{"t":"dmg","p":[' .. table.concat(rows, ",") .. ']}')
          rows, len = {}, 0
        end
        rows[#rows + 1] = row
        len = len + #row + 1
      end
    end
  end
  if #rows > 0 then
    emit('{"t":"dmg","p":[' .. table.concat(rows, ",") .. ']}')
  end
end

-- 1-second award-stats poll: one row per (team, field) whose cumulative
-- changed; rows are [team, field, frame, cum] and land in the AWDS
-- section. clsByTeam holds the LIVE accumulators (+= for damage-derived
-- fields, absolute assignment for the polled reclaim param).
local function pollAwd(frame)
  local rows, len = {}, 0
  for team, fields in pairs(clsByTeam) do
    for field, cum in pairs(fields) do
      local q = math.floor((tonumber(cum) or 0) * 100 + 0.5) / 100
      local key = team * 16 + field
      if lastCls[key] ~= q then
        lastCls[key] = q
        local row = "[" .. team .. "," .. field .. "," .. frame .. "," .. string.format("%.2f", q) .. "]"
        if len + #row + 1 > 2048 then
          emit('{"t":"awd","p":[' .. table.concat(rows, ",") .. ']}')
          rows, len = {}, 0
        end
        rows[#rows + 1] = row
        len = len + #row + 1
      end
    end
  end
  if #rows > 0 then
    emit('{"t":"awd","p":[' .. table.concat(rows, ",") .. ']}')
  end
end

-- health snapshot for the overkill clamp: one GetUnitHealth per unit per
-- second catches regen and nanoframe builds between damage events
-- health snapshot for the overkill clamp: one GetUnitHealth per unit per
-- second catches regen and nanoframe builds between damage events. The
-- same poll owns two award inputs:
--   REPAIR (Handyman): a FINISHED unit's hp went UP beyond its def's own
--     per-second regen between polls - that is repair work (builders,
--     cons, ally repairs). Builder-agnostic by necessity (an unsynced
--     widget cannot see who issues repair orders), credit goes to the
--     team whose unit was repaired; damage taken inside the same second
--     offsets it (net-delta, conservative).
--   TRANSFER (capture / give): the unit's team changed between polls.
--     The headless engine skips the unsynced UnitTaken callin exactly
--     like the feature callins, so the 1 s poll is the authoritative
--     source; the row carries old and new team, and capture (enemy) vs
--     share (ally) unit VALUE is accumulated here like awards.lua's
--     UnitTaken does. Gaia on either side recolours but carries no
--     accounting (awards.lua ignores gaia transfers too).
local regenByDef = {}
local function pollHealths(units, frame)
  for i = 1, #units do
    local uid = units[i]
    if excludedUnitIDs[uid] ~= true then
      local h, _, _, _, build = Spring.GetUnitHealth(uid)
      if h ~= nil then
        local last = lastHealth[uid]
        if last ~= nil and build ~= nil and build >= 1 and h > last then
          local defID = Spring.GetUnitDefID(uid)
          local rg = regenByDef[defID]
          if rg == nil then
            local ud = defID ~= nil and UnitDefs[defID] or nil
            rg = tonumber(ud ~= nil and ud.regen or nil) or 0
            regenByDef[defID] = rg
          end
          local repaired = (h - last) - rg
          if repaired > 0 then
            local tm = Spring.GetUnitTeam(uid)
            if tm ~= nil and tm >= 0 then clsAdd(AWD_REPAIR, tm, repaired) end
          end
        end
        lastHealth[uid] = h
      end
      local tm2 = Spring.GetUnitTeam(uid)
      if tm2 ~= nil then
        local old = lastTeamByUnit[uid]
        if old == nil then
          lastTeamByUnit[uid] = tm2
        elseif old ~= tm2 then
          lastTeamByUnit[uid] = tm2
          emit('{"t":"trf","f":' .. frame .. ',"u":' .. uid ..
            ',"o":' .. old .. ',"n":' .. tm2 .. '}')
          local defID = Spring.GetUnitDefID(uid)
          local ud = defID ~= nil and UnitDefs[defID] or nil
          if ud ~= nil and old ~= gaiaTeamID and tm2 ~= gaiaTeamID then
            local v = tonumber(ud.metalCost) or 0
            if v > 0 then
              local allied = Spring.AreTeamsAllied ~= nil and Spring.AreTeamsAllied(old, tm2) or false
              if allied then
                clsAdd(AWD_SHARE, old, v)
                clsAdd(AWD_SHARE, tm2, -v)
              else
                clsAdd(AWD_CAP, tm2, v)
              end
            end
          end
        end
      end
    end
  end
end

-- port of the daemon-side spec §C classifier (src/daemon/classify.ts): only
-- projectiles whose class survives the preset are echo'd. Spring.Echo lines
-- hit stdout AND infolog.txt, so every dropped projectile skipped here is
-- volume saved in both sinks.
local DROPPED_TYPES = { AircraftBomb = true, Melee = true, Shield = true,
  TorpedoLauncher = true }
local projClassByID = {}
-- sent strategic missiles, by ZK's weapon-name unit key (the viewer matches
-- the same keys): these get their COMMANDED target polled once per flight,
-- so an antinuke-intercepted warhead still tells the replay where the
-- strike would have landed
local STRAT_MISSILE_KEYS = { tacnuke = true, empmissile = true, missileslow = true,
  seismic = true, napalmmissile = true, staticnuke = true }
-- EMP beam weapons whose IMPACT matters: beam projectiles die at the
-- muzzle, so the flight's last sample is the FIRER - the recorded target
-- (usually the struck unit) is the only correct impact anchor. Full-name
-- set (a unit-key set would sweep in every commweapon projectile)
local PTGT_BEAM_NAMES = { spideremp_spider = true, striderscorpion_multilightning = true,
  commweapon_multistunner = true }
local lastPtgt = {}
-- ZK's own napalm classification (LuaRules/gadgets/lups_napalm.lua): weapon
-- description contains "Napalm" or the lups heat/napalm fx is set. Area
-- damage ALONE is not fire - the slow missile's slow field and Placeholder's
-- black hole are area damage too but must not record as napalm
local function isNapalmWeapon(d, cp)
  if tostring(d.description or ""):lower():find("napalm", 1, true) then return true end
  return cp ~= nil and (cp.lups_napalm_fx ~= nil or cp.lups_heat_fx ~= nil)
end
local function classifyWeapon(d, cp)
  -- NAMED OVERRIDES FIRST (mirror of classify.ts): exact weapon names beat
  -- any type/range rule. Beam set = the fat purple lasers (Lance/Lucifer/
  -- Grizzly/Stinger/Paladin/Detriment); several sit under the 900 beam gate.
  -- Arc set = the Cyclops's flat r450 Cannon, otherwise dropped and invisible
  local NAMED_BEAMS = {
    hoverarty_ata = true, turretantiheavy_ata = true, amphassault_laser = true,
    turretheavylaser_laser = true, striderbantha_ata = true,
    striderdetriment_aalaser = true, striderdetriment_trilaser = true,
    striderdetriment_obliteration_blaster = true,
  }
  local NAMED_ARCS = { tankheavyassault_cor_gol = true,
    tankriot_tawf_banisher = true }
  local wname = string.lower(d.name or "")
  if NAMED_BEAMS[wname] then return 1 end
  if NAMED_ARCS[wname] then return 2 end
  -- NAPALM FIRST, before the name-drop patterns: ZK prefixes weapon names
  -- with the unit key, so the Firewalker's mortar is jumparty_napalm_sprayer
  -- and a name filter would silently drop it. Class 2 (artillery) fits the
  -- shell arc. No "party" pattern here either: raveparty (Disco Rave Party),
  -- jumparty and shiparty are LEGIT unit keys and the disco's colour
  -- cannons must record; the fake proxies are covered by "fake"/"bogus".
  if cp ~= nil and cp.area_damage == "1" and isNapalmWeapon(d, cp) then return 2 end
  local name = string.lower(d.name or "")
  if name:find("fake", 1, true) or name:find("bogus", 1, true) or
     name:find("tele_beacon_target", 1, true) then return 0 end
  if isFakeWeapon(d, cp) then
    return 0
  end
  local wtype = d.type or ""
  if DROPPED_TYPES[wtype] then return 0 end
  local isnuke = (cp ~= nil and cp.isnuke == "1") or name:find("nuke", 1, true) ~= nil
  if wtype == "StarburstLauncher" then return isnuke and 3 or 4 end
  local range = d.range or 0
  if wtype == "MissileLauncher" then
    if isnuke then return 3 end
    if range >= 900 then return 4 end
    return 0
  end
  if cp ~= nil and cp.interceptor == "1" then return 5 end
  -- LightningCannon: the whole type is ZK's lightning guns (Knight, Venom,
  -- Felon's Shield Gun, Paladin, Scorpion, the comm lightninggun module) -
  -- beams at ANY range, so short ones (Venom 240) do not fall through the
  -- 900-elmo beam gate
  if wtype == "LightningCannon" then return 1 end
  if (wtype == "BeamLaser" or wtype == "LaserCannon") and range >= 900 then return 1 end
  if wtype == "Cannon" and (range >= 1000 or ((d.trajectoryHeight or 0) > 0 and range >= 800)) then return 2 end
  return 0
end

local projMode = "__ZKR_PROJ_MODE__"
local keepProjClass = { [1] = true, [2] = true, [3] = true, [4] = true, [5] = true } -- heavy
if projMode == "none" then keepProjClass = {}
elseif projMode == "beams" then keepProjClass = { [1] = true }
elseif projMode == "all" then keepProjClass = { [0] = true, [1] = true, [2] = true, [3] = true, [4] = true, [5] = true } end

-- shield charge fraction (0..1) for a unit right now; nil when it has no
-- shield. Dyncomms publish their runtime shield module via comm_shield_*
-- rules params (weapon number + max charge) because the module is not part
-- of the base unitdef; regular units use the unitdef's Shield weapon
local function shieldFrac(uid, defID)
  local max = shieldPowerByDef[defID] or 0
  local charge
  local commMax = Spring.GetUnitRulesParam(uid, "comm_shield_max")
  if commMax ~= nil and commMax > 0 then
    max = commMax
    local commNum = Spring.GetUnitRulesParam(uid, "comm_shield_num")
    charge = select(2, Spring.GetUnitShieldState(uid, commNum))
  elseif max > 0 then
    charge = select(2, Spring.GetUnitShieldState(uid))
  end
  if charge == nil or max <= 0 then return nil end
  return math.max(0, math.min(1, charge / max))
end

function widget:GameFrame(frame)
  maybeSendStartboxes()
  maybeSendMetalSpots()
  -- press /speedup every probe frame while the engine's wanted factor is below
  -- target; supplements the GameStart burst in case those presses raced server
  -- boot or got dropped. Stops pressing once wanted >= target (idempotent).
  if targetSpeed > 1 and frame % probeEvery == 0 then
    local wanted = select(1, Spring.GetGameSpeed())
    if wanted ~= nil and wanted < targetSpeed - 0.001 then
      Spring.SendCommands("speedup")
    end
  end
  if frame % probeEvery ~= 0 then return end
  -- wreck lifecycle poll: every 30 frames (1 s) - the headless engine
  -- never delivers the FeatureCreated/FeatureDestroyed callins
  if frame % 30 == 0 then pollWreckFeatures() end
  local units = Spring.GetAllUnits()
  if frame % 30 == 0 then pollStockpiles(units, frame) end
  if frame % 30 == 0 then pollHealths(units, frame) end
  if frame % 30 == 0 then pollDamage(frame) end
  if frame % 30 == 0 then pollAwd(frame) end
  if frame % 450 == 0 then pollTeamStats(frame) end
  -- pos rows are CHUNKED into several short lines per probe: the engine
  -- hard-caps a single console line near 32 KB, and a large battle with
  -- hundreds of live units blows that cap - the JSON tail gets chopped
  -- (measured: 32798-char truncated pos lines came out as malformed on the
  -- Comet Catcher stress replay). ~2 KB per line stays far under it; the
  -- daemon ingest appends per line, so several pos lines per frame merge
  -- into the same probe seamlessly.
  local POS_LINE_BUDGET = 2048
  local rows, rowsLen = {}, 0
  local function flushRows()
    if #rows == 0 then return end
    emit('{"t":"pos","f":' .. frame .. ',"p":[' .. table.concat(rows, ",") .. ']}')
    rows, rowsLen = {}, 0
  end
  for i = 1, #units do
    local uid = units[i]
    if excludedUnitIDs[uid] ~= true then
      local x, y, z = Spring.GetUnitPosition(uid)
      local hp, maxHp, paralyze = Spring.GetUnitHealth(uid)
      local build = select(5, Spring.GetUnitHealth(uid))
      -- cloak bits: 1 = unit cloaked right now (own/personal/ally-field), the
      -- viewer draws a cyan dot under it; 2 = THIS unit's area-cloak field is
      -- active (ZK's cloak_shield gadget rules param: 2 = grown and running,
      -- 1 = stalled/unpowered -> bit 4, 0 = toggled off); 8 = a Zero-K script
      -- has hidden the unit (a popped Claw mine, a launched silo missile wait
      -- unseen to be removed), so the viewer does not draw it
      local ck = false
      if Spring.GetUnitIsCloaked ~= nil then ck = Spring.GetUnitIsCloaked(uid) or false end
      local cs = Spring.GetUnitRulesParam(uid, "cloak_shield")
      local cf = cs == 2
      local csBit = cs == 1
      local hidden = Spring.GetUnitNoDraw(uid) == true
      local sh = shieldFrac(uid, Spring.GetUnitDefID(uid))
      local row = "[" .. uid .. "," .. ipos(x) .. "," .. ipos(z) ..
        "," .. frac(maxHp and maxHp > 0 and hp / maxHp or nil) ..
        "," .. frac(build) .. "," ..
        ((ck and 1 or 0) + (cf and 2 or 0) + (csBit and 4 or 0) + (hidden and 8 or 0)) ..
        "," .. frac(sh) .. "]"
      if rowsLen + #row + 1 > POS_LINE_BUDGET then flushRows() end
      rows[#rows + 1] = row
      rowsLen = rowsLen + #row + 1
      -- LIVE STATES (slow / EMP shock / disarm / on fire) are sparse events,
      -- not per-sample columns: emitted only when the bit set changes or the
      -- slow level crosses a 1/16 step (the purple dot fades in as slow
      -- damage stacks; EMP and disarm only matter at 100% effect)
      local meta = lastStates[uid]
      local slq = math.floor((tonumber(Spring.GetUnitRulesParam(uid, "slowState") or "0") + 0.03125) * 16)
      if slq < 0 then slq = 0 end
      if slq > 16 then slq = 16 end
      local bits = 0
      -- rules params come back as NUMBERS from the engine (ZK's own
      -- unit_healthbars.lua compares == 1) — a == "1" string compare never
      -- fires and both states silently never record
      if tonumber(Spring.GetUnitRulesParam(uid, "on_fire") or 0) == 1 then bits = bits + 1 end
      if tonumber(Spring.GetUnitRulesParam(uid, "disarmed") or 0) == 1 then bits = bits + 2 end
      -- Spring's own EMP: stunned means the FULL paralysis (partial EMP
      -- build-up is ignored by design - the effect only reads at 100%).
      -- GetUnitIsStunned returns (stunned or beingBuilt, stunned, beingBuilt):
      -- the SECOND value is the paralysis alone, so nanoframes stay clear.
      -- The engine also sets it on every unit a transport carries (Charon,
      -- Hercules), so the paralysis damage must have reached the unit's max
      -- health as well, like Zero-K's own health bars check (modrules
      -- paralyzeOnMaxHealth). Hidden units are skipped: Zero-K scripts
      -- paralyze a popped Claw mine and a launched silo missile while they
      -- wait unseen to be removed
      local stunned = select(2, Spring.GetUnitIsStunned(uid))
      if stunned == true and not hidden and maxHp ~= nil and (paralyze or 0) >= maxHp then
        bits = bits + 4
      end
      if meta == nil or meta.bits ~= bits or meta.slq ~= slq then
        -- state semantics need no "all zero" baseline row: the decode treats
        -- everything before the first event as healthy; but a transition BACK
        -- to zero must be recorded, so the nz flag tracks whether the unit has
        -- ever appeared affected
        local wasNz = meta ~= nil and (meta.bits ~= 0 or meta.slq ~= 0)
        if (bits ~= 0 or slq ~= 0 or wasNz) then
          statRows[#statRows + 1] = "[" .. uid .. "," .. frame .. "," .. bits .. "," .. slq .. "]"
        end
        lastStates[uid] = { bits = bits, slq = slq }
      end
    end
  end
  flushRows()
  flushStatRows(frame)
  local projs = Spring.GetAllProjectiles()
  for i = 1, #projs do
    local pid = projs[i]
    local wdefID = Spring.GetProjectileDefID(pid)
    if wdefID ~= nil and wdefID >= 0 then
      local cls = projClassByID[wdefID]
      if cls == nil then
        local d = WeaponDefs[wdefID]
        cls = d ~= nil and classifyWeapon(d, d.customParams or {}) or 0
        projClassByID[wdefID] = cls
        if d ~= nil then maybeWdef(wdefID) end
      end
      if keepProjClass[cls] then
        local x, y, z = Spring.GetProjectilePosition(pid)
        local team = Spring.GetProjectileTeamID(pid)
        emit('{"t":"proj","f":' .. frame .. ',"u":' .. pid ..
          ',"d":' .. wdefID .. ',"tm":' .. (team or -1) ..
          ',"x":' .. ipos(x) .. ',"y":' .. ipos(y) .. ',"z":' .. ipos(z) .. '}')
        -- strategic missiles (Eos/Shockley/Zeno/Quake/Inferno/Trinity): the
        -- COMMANDED target of the flight. The path alone cannot tell where
        -- an antinuke-intercepted warhead was headed (kills at ignition
        -- leave zero movement), and the strike circle must mark the real
        -- destination, never the intercept point.
        -- Spring.GetProjectileTarget returns (targetType, targetData):
        --   103 = ground   -> targetData = {[1]=x, [2]=y, [3]=z} (array
        --                      form, NO .x/.z named keys - ZK's own
        --                      unit_antinuke_handler.lua reads [1]/[3])
        --   117 = unit    -> targetData = unitID
        --   102 = feature -> targetData = featureID (separate id space!)
        -- Emitted once per (pid, quantized target); probed every frame
        -- while a strategic projectile exists, re-emitted only when the
        -- engine hands a different target (retargeting; recycled pids with
        -- a different target). pcall degrades safely on engines without
        -- the API (ok = false -> no line).
        local wd = WeaponDefs[wdefID]
        local wkey = wd ~= nil and wd.name ~= nil and string.match(wd.name, "^([^_]+)") or nil
        if wkey ~= nil and (STRAT_MISSILE_KEYS[wkey] or PTGT_BEAM_NAMES[wd.name]) then
          local ok, ttype, tdata = pcall(Spring.GetProjectileTarget, pid)
          local tx, tz
          if ok and ttype ~= nil then
            if ttype == 103 and type(tdata) == "table" then
              tx, tz = tdata[1], tdata[3]
            elseif ttype == 117 and type(tdata) == "number" then
              local ux, uy, uz = Spring.GetUnitPosition(tdata)
              if ux ~= nil then tx, tz = ux, uz end
            elseif ttype == 102 and type(tdata) == "number" then
              local fx, fy, fz = Spring.GetFeaturePosition(tdata)
              if fx ~= nil then tx, tz = fx, fz end
            elseif type(tdata) == "table" then
              -- unknown (type, table) combo on some other engine build:
              -- best effort, array form first, named form second
              tx, tz = tdata[1], tdata[3]
              if tx == nil or tz == nil then tx, tz = tdata.x, tdata.z end
            end
          end
          if tx ~= nil and tz ~= nil then
            local key = ipos(tx) .. ":" .. ipos(tz)
            if lastPtgt[pid] ~= key then
              lastPtgt[pid] = key
              emit('{"t":"ptgt","f":' .. frame .. ',"u":' .. pid ..
                ',"x":' .. ipos(tx) .. ',"z":' .. ipos(tz) .. '}')
            end
          end
        end
      end
    end
  end
end

function widget:GameStart()
  local presses = __ZKR_SPEEDUP_PRESSES__
  for i = 1, presses do
    Spring.SendCommands("speedup")
  end
  maybeSendStartboxes()
  maybeSendMetalSpots()
end

-- map metal spots: ZK's mex placement gadget publishes them as game-rules
-- params (the same source api_mexspot_fetcher.lua builds WG.metalSpots from)
-- — exact positions in elmos plus per-spot metal income. Emitted once per
-- line at start (a per-spot line stays far under the engine's console cap
-- on spot-dense maps); maps without metal carry no mex_count param and give
-- up after the probe window, mirroring the startbox retry.
local mespSent = false
function maybeSendMetalSpots()
  if mespSent then return end
  local count = tonumber(Spring.GetGameRulesParam("mex_count"))
  if count == nil then
    if Spring.GetGameFrame() > 300 then mespSent = true end
    return
  end
  if count == -1 then
    mespSent = true -- game says "no metal map" explicitly
    return
  end
  if count <= 0 then return end
  for i = 1, count do
    local x = Spring.GetGameRulesParam("mex_x" .. i)
    local z = Spring.GetGameRulesParam("mex_z" .. i)
    if x ~= nil and z ~= nil then
      local m = Spring.GetGameRulesParam("mex_metal" .. i)
      emit('{"t":"mesp","x":' .. num(x) .. ',"z":' .. num(z) ..
        ',"m":' .. (m ~= nil and num(m) or "0") .. '}')
    end
  end
  mespSent = true
end

-- startboxes: the ZK start_boxes gadget loads them from the map/game config
-- (mapconfig/map_startboxes.lua or LuaRules/Configs/StartBoxes/<map>.lua) and
-- exposes them as game-rules params; vertices are always elmos. Per-allyteam
-- assignment (start_box_id team param) is set in that gadget's Initialize,
-- so it is already final by GameStart.
local sbxSent = false
local function numOr0(v) local n = tonumber(v) if n == nil then return 0 end return n end

function maybeSendStartboxes()
  if sbxSent then return end
  local boxCount = numOr0(Spring.GetGameRulesParam("startbox_max_n"))
  if boxCount <= 0 then
    if Spring.GetGameFrame() > 300 then sbxSent = true end
    return
  end
  local mapX = numOr0(Game.mapSizeX)
  local mapZ = numOr0(Game.mapSizeZ)
  if mapX <= 0 or mapZ <= 0 then return end
  local boxes = {}
  for id = 0, boxCount do
    local polyCount = numOr0(Spring.GetGameRulesParam("startbox_n_" .. id))
    if polyCount > 0 then
      local polys = {}
      for i = 1, polyCount do
        local verts = {}
        local vcount = numOr0(Spring.GetGameRulesParam("startbox_polygon_" .. id .. "_" .. i))
        for j = 1, vcount do
          local vx = numOr0(Spring.GetGameRulesParam("startbox_polygon_x_" .. id .. "_" .. i .. "_" .. j)) / mapX
          local vz = numOr0(Spring.GetGameRulesParam("startbox_polygon_z_" .. id .. "_" .. i .. "_" .. j)) / mapZ
          verts[#verts + 1] = '[' .. string.format("%.4f,%.4f", vx, vz) .. ']'
        end
        polys[#polys + 1] = '[' .. table.concat(verts, ',') .. ']'
      end
      boxes[#boxes + 1] = '"' .. id .. '":[' .. table.concat(polys, ',') .. ']'
    end
  end
  local mapping = {}
  local atList = Spring.GetAllyTeamList() or {}
  for k = 1, #atList do
    local teams = Spring.GetTeamList(atList[k]) or {}
    if #teams > 0 then
      local boxID = Spring.GetTeamRulesParam(teams[1], "start_box_id")
      if boxID ~= nil then mapping[#mapping + 1] = '"' .. atList[k] .. '":' .. boxID end
    end
  end
  emit('{"t":"sbx","b":{' .. table.concat(boxes, ',') .. '},"m":{' .. table.concat(mapping, ',') .. '}}')
  sbxSent = true
end

function widget:GameOver(winningAllyTeams)
  local w = {}
  for i = 1, #(winningAllyTeams or {}) do w[i] = tostring(winningAllyTeams[i]) end
  emit('{"t":"gameover","f":' .. Spring.GetGameFrame() .. ',"winners":[' .. table.concat(w, ",") .. ']}')
end
`;
