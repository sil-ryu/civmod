-- ===========================================================================
--	Project SHOGUN - gameplay script
--
--	Battle lifecycle:
--	  1. UI "Engage" button -> PlayerOperations.EXECUTE_SCRIPT -> OnEngage
--	  2. OnEngage snapshots both armies and the hex into a BattleRequest,
--	     stores it as pending (saved with the game) and prints it to Lua.log
--	     as SHOGUN|REQ chunks for the bridge.
--	  3. The bridge runs the battle and sends the BattleResult back through
--	     the FireTuner socket via ExposedMembers.Shogun.ReceiveChunk.
--	  4. ApplyResult validates the whole result against the pending snapshot
--	     before changing anything, then applies it exactly once.
-- ===========================================================================

include "Shogun_Json"
include "Shogun_Army"

local CONTRACT_VERSION	= 1;
local CHUNK_SIZE		= 400;
local PROP_PENDING		= "SHOGUN_PENDING";		-- Game: { [battleId] = request }
local PROP_APPLIED		= "SHOGUN_APPLIED";		-- Game: { [battleId] = true }
local PROP_UNIT_BATTLE	= "SHOGUN_PENDING_BATTLE";	-- Unit: battleId

-- ===========================================================================
--	Game-level state helpers
-- ===========================================================================
local function LoadMap(key)
	local raw = Game:GetProperty(key);
	if raw == nil then
		return {};
	end
	local ok, map = pcall(ShogunJson.Decode, raw);
	return (ok and type(map) == "table") and map or {};
end

local function SaveMap(key, map)
	Game:SetProperty(key, ShogunJson.Encode(map));
end

local function FindUnit(playerId, unitId)
	local pPlayer = Players[playerId];
	if pPlayer == nil then
		return nil;
	end
	return pPlayer:GetUnits():FindID(unitId);
end

local function Emit(kind, battleId, payload)
	local n = math.max(1, math.ceil(#payload / CHUNK_SIZE));
	for i = 1, n do
		local chunk = string.sub(payload, (i - 1) * CHUNK_SIZE + 1, i * CHUNK_SIZE);
		print(string.format("SHOGUN|%s|%s|%d|%d|%s", kind, battleId, i, n, chunk));
	end
end

local function Ack(battleId, status, detail)
	print(string.format("SHOGUN|ACK|%s|%s|%s", battleId, status, detail or ""));
	return status .. (detail and (": " .. detail) or "");
end

-- Polynomial string hash, so the same battle always gets the same seed.
-- Civ VI's Lua is 5.1-based (no bitwise operators); kept below 2^31 so the
-- seed is a safe integer everywhere it travels.
local function Hash(s)
	local h = 5381;
	for i = 1, #s do
		h = (h * 33 + string.byte(s, i)) % 2147483647;
	end
	return h;
end

-- ===========================================================================
--	Hex terrain profile
-- ===========================================================================
local function TypeName(tbl, index, field)
	if index == nil or index < 0 then
		return nil;
	end
	local row = tbl[index];
	return row and row[field] or nil;
end

local function RiverBetween(pPlot, pOther)
	local ok, crossing = pcall(function() return pPlot:IsRiverCrossingToPlot(pOther); end);
	if ok then
		return crossing == true;
	end
	-- Fallback when the API is missing: both banks touch a river.
	return pPlot:IsRiver() and pOther:IsRiver();
end

local function DescribePlot(pPlot)
	return {
		x			= pPlot:GetX(),
		y			= pPlot:GetY(),
		terrain		= TypeName(GameInfo.Terrains, pPlot:GetTerrainType(), "TerrainType"),
		feature		= TypeName(GameInfo.Features, pPlot:GetFeatureType(), "FeatureType"),
		improvement	= TypeName(GameInfo.Improvements, pPlot:GetImprovementType(), "ImprovementType"),
		route		= TypeName(GameInfo.Routes, pPlot:GetRouteType(), "RouteType"),
		district	= TypeName(GameInfo.Districts, pPlot:GetDistrictType(), "DistrictType"),
		hills		= pPlot:IsHills(),
		mountain	= pPlot:IsMountain(),
		water		= pPlot:IsWater(),
		river		= pPlot:IsRiver(),
		city		= pPlot:IsCity(),
		owner		= pPlot:GetOwner(),
	};
end

local function BuildHex(pPlot, pAttackerPlot)
	local hex = DescribePlot(pPlot);
	local neighbors = ShogunJson.Array({});
	local approach, riverCrossing = -1, false;
	for dir = 0, DirectionTypes.NUM_DIRECTION_TYPES - 1 do
		local pAdj = Map.GetAdjacentPlot(pPlot:GetX(), pPlot:GetY(), dir);
		if pAdj ~= nil then
			local n = DescribePlot(pAdj);
			n.direction = dir;
			n.riverCrossing = RiverBetween(pPlot, pAdj);
			table.insert(neighbors, n);
			if pAdj:GetX() == pAttackerPlot:GetX() and pAdj:GetY() == pAttackerPlot:GetY() then
				approach = dir;
				riverCrossing = n.riverCrossing;
			end
		end
	end
	return hex, neighbors, approach, riverCrossing;
end

-- ===========================================================================
--	Battle request
-- ===========================================================================
local function PlayerEra(playerId)
	local ok, era = pcall(function() return GameInfo.Eras[Players[playerId]:GetEra()].EraType; end);
	if ok and era ~= nil then
		return era;
	end
	return GameInfo.Eras[Game.GetEras():GetCurrentEra()].EraType;
end

local function DescribeSide(pUnit, army)
	local playerId = pUnit:GetOwner();
	local row = GameInfo.Units[pUnit:GetUnitType()];
	return {
		playerId		= playerId,
		civilization	= PlayerConfigurations[playerId]:GetCivilizationTypeName(),
		era				= PlayerEra(playerId),
		army = {
			armyId			= army.armyId,
			unitId			= pUnit:GetID(),
			unitType		= row.UnitType,
			unitEra			= ShogunArmy.GetUnitEra(row.UnitType),
			name			= army.name,
			civCombat		= row.Combat or 0,
			civRangedCombat	= row.RangedCombat or 0,
			civBombard		= row.Bombard or 0,
			civRange		= row.Range or 0,
			commander		= army.commander,
			formations		= army.formations,
			battles			= army.battles,
		},
	};
end

local function CanEngage(pAttacker, pDefender)
	if not ShogunArmy.IsArmyUnit(pAttacker) or not ShogunArmy.IsArmyUnit(pDefender) then
		return false, "both sides must be land combat units";
	end
	if pAttacker:GetMovesRemaining() <= 0 then
		return false, "no movement left";
	end
	if Map.GetPlotDistance(pAttacker:GetX(), pAttacker:GetY(), pDefender:GetX(), pDefender:GetY()) ~= 1 then
		return false, "target is not adjacent";
	end
	if not Players[pAttacker:GetOwner()]:GetDiplomacy():IsAtWarWith(pDefender:GetOwner()) then
		return false, "not at war";
	end
	if pAttacker:GetProperty(PROP_UNIT_BATTLE) ~= nil or pDefender:GetProperty(PROP_UNIT_BATTLE) ~= nil then
		return false, "a battle is already pending for one of these armies";
	end
	return true;
end

function OnEngage(playerId, params)
	local pAttacker = FindUnit(playerId, params.UnitID);
	local pDefender = FindUnit(params.TargetPlayer, params.TargetUnit);
	if pAttacker == nil or pDefender == nil then
		print("SHOGUN|WARN|engage: unit not found");
		return;
	end
	local ok, reason = CanEngage(pAttacker, pDefender);
	if not ok then
		print("SHOGUN|WARN|engage refused: " .. reason);
		return;
	end

	local attackerArmy = ShogunArmy.Get(pAttacker);
	local defenderArmy = ShogunArmy.Get(pDefender);
	local pDefenderPlot = Map.GetPlot(pDefender:GetX(), pDefender:GetY());
	local pAttackerPlot = Map.GetPlot(pAttacker:GetX(), pAttacker:GetY());
	local hex, neighbors, approach, riverCrossing = BuildHex(pDefenderPlot, pAttackerPlot);

	local battleId = ShogunArmy.NextId("B");
	local turn = Game.GetCurrentGameTurn();
	local request = {
		version				= CONTRACT_VERSION,
		battleId			= battleId,
		turn				= turn,
		seed				= Hash(battleId .. "|" .. turn .. "|" .. hex.x .. "," .. hex.y),
		hex					= hex,
		neighbors			= neighbors,
		approachDirection	= approach,
		riverCrossing		= riverCrossing,
		attacker			= DescribeSide(pAttacker, attackerArmy),
		defender			= DescribeSide(pDefender, defenderArmy),
	};

	local pending = LoadMap(PROP_PENDING);
	pending[battleId] = request;
	SaveMap(PROP_PENDING, pending);
	pAttacker:SetProperty(PROP_UNIT_BATTLE, battleId);
	pDefender:SetProperty(PROP_UNIT_BATTLE, battleId);
	UnitManager.FinishMoves(pAttacker);

	Game.AddWorldViewText(0, "Battle joined: " .. battleId, hex.x, hex.y);
	Emit("REQ", battleId, ShogunJson.Encode(request));
end
GameEvents.Shogun_Engage.Add(OnEngage);

-- ===========================================================================
--	Battle result
-- ===========================================================================
local function ValidateSide(sideName, sideRequest, sideResult)
	if type(sideResult) ~= "table" or type(sideResult.formations) ~= "table" then
		return "missing " .. sideName .. " outcome";
	end
	local byId = {};
	for _, outcome in ipairs(sideResult.formations) do
		byId[outcome.id] = outcome;
	end
	for _, f in ipairs(sideRequest.army.formations) do
		local outcome = byId[f.id];
		if outcome == nil then
			return sideName .. " formation " .. f.id .. " missing from result";
		end
		if outcome.survivors < 0 or outcome.killed < 0 or outcome.survivors + outcome.killed ~= f.soldiers then
			return string.format("%s formation %s: survivors %d + killed %d ~= %d soldiers", sideName, f.id, outcome.survivors, outcome.killed, f.soldiers);
		end
		byId[f.id] = nil;
	end
	if next(byId) ~= nil then
		return sideName .. " result has unknown formation " .. tostring(next(byId));
	end
	return nil;
end

local function Clamp(v, lo, hi)
	return math.max(lo, math.min(hi, math.floor((v or lo) + 0.5)));
end

local function FindRetreatPlot(pUnit, enemyX, enemyY)
	local best, bestDistance = nil, -1;
	for dir = 0, DirectionTypes.NUM_DIRECTION_TYPES - 1 do
		local pAdj = Map.GetAdjacentPlot(pUnit:GetX(), pUnit:GetY(), dir);
		if pAdj ~= nil and not pAdj:IsWater() and not pAdj:IsMountain() then
			local ok, units = pcall(function() return Units.GetUnitsInPlot(pAdj); end);
			if ok and (units == nil or #units == 0) then
				local d = Map.GetPlotDistance(pAdj:GetX(), pAdj:GetY(), enemyX, enemyY);
				if d > bestDistance then
					best, bestDistance = pAdj, d;
				end
			end
		end
	end
	return best;
end

local function ApplySide(sideRequest, sideResult, enemySide, summary)
	local pUnit = FindUnit(sideRequest.playerId, sideRequest.army.unitId);
	if pUnit == nil then
		table.insert(summary, sideRequest.army.armyId .. " no longer exists");
		return;
	end
	pUnit:SetProperty(PROP_UNIT_BATTLE, nil);

	local army = ShogunArmy.Get(pUnit);
	local byId = {};
	for _, outcome in ipairs(sideResult.formations) do
		byId[outcome.id] = outcome;
	end

	local lost, xp = 0, 0;
	for _, f in ipairs(army.formations) do
		local outcome = byId[f.id];
		if outcome ~= nil then
			-- Never resurrect soldiers lost to anything that happened while pending.
			lost = lost + math.max(0, f.soldiers - outcome.survivors);
			f.soldiers		= math.min(f.soldiers, outcome.survivors);
			f.experience	= f.experience + math.max(0, outcome.experienceGained or 0);
			f.morale		= Clamp(outcome.morale, 0, 100);
			f.cohesion		= Clamp(outcome.cohesion, 0, 100);
			f.fatigue		= Clamp(outcome.fatigue, 0, 100);
			f.kills			= f.kills + math.max(0, outcome.kills or 0);
			f.battles		= f.battles + 1;
			xp = xp + math.max(0, outcome.experienceGained or 0);
		end
	end
	army.battles = army.battles + 1;
	if sideResult.commanderKilled and army.commander ~= nil then
		army.fallenCommanders = army.fallenCommanders or ShogunJson.Array({});
		army.commander.alive = false;
		table.insert(army.fallenCommanders, army.commander);
		army.commander = ShogunArmy.NewCommander(army.armyId);
	end
	ShogunArmy.Save(pUnit, army);

	if not ShogunArmy.ApplyStrengthToUnit(pUnit, army) then
		table.insert(summary, army.name .. " destroyed");
		Game.AddWorldViewText(0, army.name .. " destroyed", pUnit:GetX(), pUnit:GetY());
		UnitManager.Kill(pUnit, false);
		return;
	end

	pUnit:GetExperience():ChangeExperience(math.floor(xp / math.max(1, #army.formations) / 10));
	Game.AddWorldViewText(0, string.format("%s: %d lost", army.name, lost), pUnit:GetX(), pUnit:GetY());
	table.insert(summary, string.format("%s lost %d", army.name, lost));

	if sideResult.retreat then
		local pEnemy = FindUnit(enemySide.playerId, enemySide.army.unitId);
		local pRetreat = pEnemy and FindRetreatPlot(pUnit, pEnemy:GetX(), pEnemy:GetY());
		if pRetreat ~= nil then
			UnitManager.PlaceUnit(pUnit, pRetreat:GetX(), pRetreat:GetY());
		end
	end
end

function ApplyResultJson(json)
	local ok, result = pcall(ShogunJson.Decode, json);
	if not ok or type(result) ~= "table" or result.battleId == nil then
		return Ack("?", "ERR", "unreadable result: " .. tostring(result));
	end
	local battleId = result.battleId;

	local applied = LoadMap(PROP_APPLIED);
	if applied[battleId] then
		return Ack(battleId, "OK", "already applied");
	end
	local pending = LoadMap(PROP_PENDING);
	local request = pending[battleId];
	if request == nil then
		return Ack(battleId, "ERR", "no pending battle with this id");
	end
	if result.version ~= CONTRACT_VERSION then
		return Ack(battleId, "ERR", "contract version " .. tostring(result.version));
	end

	-- Validate everything before changing anything.
	local err = ValidateSide("attacker", request.attacker, result.attacker)
		or ValidateSide("defender", request.defender, result.defender);
	if err ~= nil then
		return Ack(battleId, "ERR", err);
	end

	-- Mark applied first: a script error midway must not let a retry double-apply.
	applied[battleId] = true;
	SaveMap(PROP_APPLIED, applied);
	pending[battleId] = nil;
	SaveMap(PROP_PENDING, pending);

	local summary = {};
	ApplySide(request.attacker, result.attacker, request.defender, summary);
	ApplySide(request.defender, result.defender, request.attacker, summary);
	return Ack(battleId, "OK", tostring(result.winner) .. "; " .. table.concat(summary, "; "));
end

-- Results arrive in chunks because tuner commands have a practical size limit.
local m_Inbox = {};

function ReceiveChunk(battleId, index, count, chunk)
	local box = m_Inbox[battleId];
	if box == nil or box.count ~= count then
		box = { count = count, parts = {}, received = 0 };
		m_Inbox[battleId] = box;
	end
	if box.parts[index] == nil then
		box.parts[index] = chunk;
		box.received = box.received + 1;
	end
	if box.received < count then
		return "PART " .. box.received .. "/" .. count;
	end
	m_Inbox[battleId] = nil;
	return ApplyResultJson(table.concat(box.parts));
end

-- Re-prints every pending request, e.g. after loading a save or restarting the bridge.
function ResendPending()
	local n = 0;
	for battleId, request in pairs(LoadMap(PROP_PENDING)) do
		Emit("REQ", battleId, ShogunJson.Encode(request));
		n = n + 1;
	end
	return "RESENT " .. n;
end

-- ===========================================================================
--	Turn upkeep
-- ===========================================================================
function OnPlayerTurnStarted(playerId)
	local pPlayer = Players[playerId];
	if pPlayer == nil then
		return;
	end
	for _, pUnit in pPlayer:GetUnits():Members() do
		if pUnit:GetProperty("SHOGUN_ARMY") ~= nil then
			ShogunArmy.Rest(pUnit);
		end
	end
end
GameEvents.PlayerTurnStarted.Add(OnPlayerTurnStarted);

-- ===========================================================================
ExposedMembers.Shogun = ExposedMembers.Shogun or {};
ExposedMembers.Shogun.ReceiveChunk		= ReceiveChunk;
ExposedMembers.Shogun.ResendPending		= ResendPending;
ExposedMembers.Shogun.ContractVersion	= CONTRACT_VERSION;

print("SHOGUN|READY|" .. CONTRACT_VERSION);
