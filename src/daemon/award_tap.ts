/**
 * Award-tap gadget (LuaRules, synced): records the game's own award-point
 * flow for the replay artifact.
 *
 * The unsynced snapshot widget cannot see GG.Awards — the per-team
 * accumulators for slow / disarm / terra / rezz / vet live in synced
 * gadget locals, and only the WINNERS cross to LuaUI at game over. This
 * gadget rides the game's archive chain (a mutator's depend — it must
 * load from an archive, so it cannot live in the write dir: the synced
 * gadget handler scans VFS.ZIP_ONLY) and wraps GG.Awards.AddAwardPoints,
 * accumulating every category per team and echoing sparse "gawd" rows the
 * daemon ingests (events.ts) and packs as the GAWD section top-3.
 *
 * It is READ-ONLY for game state: the wrapper forwards to the original
 * accumulator and only adds bookkeeping, so the sim stays identical to
 * the demo being replayed.
 */
export const AWARD_TAP_FILENAME = "zkr_award_tap.lua";

export const AWARD_TAP_LUA = `--
-- ZK Replay Award Tap (read-only): wraps GG.Awards.AddAwardPoints to
-- record the game's per-team award-point flow (all categories, including
-- the synced-only slow / disarm / terra / rezz), mirrors ZK's own vet
-- metric (most experienced dead unit, exp * cost > 1000), and relays the
-- changed rows to the resim's snapshot widget:
--
--   synced half:  SendToUnsynced('ZkrGawd', json)
--   unsynced half (AddSyncAction relay): Script.LuaUI.ZkrGawd(json)
--   widget (RegisterGlobal'd global):    Spring.Echo('ZKR ' .. json)
--
-- The widget is the gate: in a normal local game no ZKR widget is loaded,
-- Script.LuaUI reports the global absent and nothing is ever emitted.
--
function gadget:GetInfo()
  return {
    name      = "ZK Replay Award Tap",
    desc      = "records award-point flow for the replay artifact",
    author    = "zk-web-replay-tool",
    date      = "2026",
    license   = "MIT",
    layer     = 0,
    enabled   = true,
  }
end

if gadgetHandler:IsSyncedCode() then
---------------------------------------------------------------------
---------------------------------------------------------------------

local gaiaTeamID = (Spring.GetGaiaTeamID ~= nil and Spring.GetGaiaTeamID()) or -1
local acc = {}      -- acc[awardType][teamID] = cumulative points
local vetMax = {}   -- vetMax[teamID] = best dead-unit experience
local lastSeen = {} -- lastSeen[awardType .. ':' .. team] = last emitted value
local wrapped = false

local function rowsChanged()
  local rows = {}
  for atype, teams in pairs(acc) do
    for team, cum in pairs(teams) do
      local v = math.floor(cum * 100 + 0.5) / 100
      local key = atype .. ':' .. team
      if lastSeen[key] ~= v then
        lastSeen[key] = v
        rows[#rows + 1] = '"' .. atype .. '",' .. team .. ',' .. v
      end
    end
  end
  for team, exp in pairs(vetMax) do
    local v = math.floor(exp * 1000 + 0.5) / 1000
    local key = 'vet:' .. team
    if lastSeen[key] ~= v then
      lastSeen[key] = v
      rows[#rows + 1] = '"vet",' .. team .. ',' .. v
    end
  end
  return rows
end

local function emitGawd(frame)
  local rows = rowsChanged()
  if #rows == 0 then return end
  -- chunk like the widget's pos rows: the SendToUnsynced relay is a
  -- console-class channel, ~2 KB per message stays safely under its cap
  local head = '{"t":"gawd","f":' .. frame .. ',"d":['
  local i = 1
  while i <= #rows do
    local chunk, len = {}, #head + 2
    while i <= #rows and (len + #rows[i] + 3 < 2000) do
      chunk[#chunk + 1] = rows[i]
      len = len + #rows[i] + 3
      i = i + 1
    end
    SendToUnsynced('ZkrGawd', head .. '[' .. table.concat(chunk, '],[') .. ']]}')
  end
end

function gadget:GameFrame(f)
  if not wrapped then
    -- awards.lua exposes GG.Awards in its Initialize, well before frame 1
    if GG.Awards and GG.Awards.AddAwardPoints then
      local orig = GG.Awards.AddAwardPoints
      GG.Awards.AddAwardPoints = function(awardType, teamID, amount)
        if teamID ~= nil and teamID ~= gaiaTeamID then
          local t = acc[awardType]
          if t == nil then t = {} acc[awardType] = t end
          t[teamID] = (t[teamID] or 0) + (amount or 0)
        end
        return orig(awardType, teamID, amount)
      end
      wrapped = true
    end
  end
  if f % 450 == 0 then emitGawd(f) end
end

-- ZK's vet award tracks dead units' experience (awards.lua UnitDestroyed)
function gadget:UnitDestroyed(unitID, unitDefID, unitTeam)
  if unitTeam == nil or unitTeam == gaiaTeamID then return end
  local ud = UnitDefs[unitDefID]
  if ud == nil then return end
  local exp = Spring.GetUnitExperience(unitID) or 0
  if exp * (ud.metalCost or 0) <= 1000 then return end
  if vetMax[unitTeam] == nil or exp > vetMax[unitTeam] then
    vetMax[unitTeam] = exp
  end
end

function gadget:GameOver()
  emitGawd(Spring.GetGameFrame())
end

---------------------------------------------------------------------
---------------------------------------------------------------------
else -- UNSYNCED: relay the synced tap to the ZKR widget's global
---------------------------------------------------------------------
---------------------------------------------------------------------

local function OnZkrGawd(_, json)
  if not Script.LuaUI['ZkrGawd'] then return end
  Script.LuaUI.ZkrGawd(json)
end

function gadget:Initialize()
  gadgetHandler:AddSyncAction('ZkrGawd', OnZkrGawd)
end

---------------------------------------------------------------------
---------------------------------------------------------------------
end
`;
