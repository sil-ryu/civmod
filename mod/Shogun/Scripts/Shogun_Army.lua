-- ===========================================================================
--	Project SHOGUN - persistent armies
--	A Civ VI land combat unit is one strategic Army marker. Its formations,
--	soldiers and commander live in a JSON unit property, which the game
--	saves with the unit. The roster is the source of truth for SHOGUN
--	battles; Civ HP is kept in step with it in both directions:
--	  * after a SHOGUN battle, Civ damage is set from surviving soldiers
--	  * vanilla healing adds replacements, vanilla combat removes soldiers
-- ===========================================================================

include "Shogun_Json"

ShogunArmy = {};

local PROP_ARMY		= "SHOGUN_ARMY";
local PROP_NEXT_ID	= "SHOGUN_NEXT_ID";

-- Formation kind and full-strength soldier count per Civ promotion class.
local KIND_BY_PROMOTION_CLASS = {
	PROMOTION_CLASS_MELEE			= "INFANTRY",
	PROMOTION_CLASS_ANTI_CAVALRY	= "INFANTRY",
	PROMOTION_CLASS_MONK			= "INFANTRY",
	PROMOTION_CLASS_RECON			= "INFANTRY",
	PROMOTION_CLASS_RANGED			= "RANGED",
	PROMOTION_CLASS_LIGHT_CAVALRY	= "CAVALRY",
	PROMOTION_CLASS_HEAVY_CAVALRY	= "CAVALRY",
	PROMOTION_CLASS_SIEGE			= "SIEGE",
};
local SOLDIERS_BY_KIND = { INFANTRY = 160, RANGED = 120, CAVALRY = 80, SIEGE = 40 };
local ROMAN = { "I", "II", "III" };

-- Stable IDs: one game-wide counter, saved with the game.
function ShogunArmy.NextId(prefix)
	local n = (Game:GetProperty(PROP_NEXT_ID) or 0) + 1;
	Game:SetProperty(PROP_NEXT_ID, n);
	return prefix .. "-" .. n;
end

function ShogunArmy.GetKind(pUnit)
	local row = GameInfo.Units[pUnit:GetUnitType()];
	if row == nil or row.Domain ~= "DOMAIN_LAND" or row.FormationClass ~= "FORMATION_CLASS_LAND_COMBAT" then
		return nil;
	end
	return KIND_BY_PROMOTION_CLASS[row.PromotionClass];
end

function ShogunArmy.IsArmyUnit(pUnit)
	return pUnit ~= nil and ShogunArmy.GetKind(pUnit) ~= nil;
end

-- Standard unit = 1 formation, corps = 2, army = 3.
local function ExpectedFormationCount(pUnit)
	local formation = pUnit:GetMilitaryFormation();
	if formation == MilitaryFormationTypes.ARMY_FORMATION then
		return 3;
	elseif formation == MilitaryFormationTypes.CORPS_FORMATION then
		return 2;
	end
	return 1;
end

function ShogunArmy.GetUnitEra(unitType)
	local row = GameInfo.Units[unitType];
	if row ~= nil then
		if row.PrereqTech ~= nil and GameInfo.Technologies[row.PrereqTech] ~= nil then
			return GameInfo.Technologies[row.PrereqTech].EraType;
		elseif row.PrereqCivic ~= nil and GameInfo.Civics[row.PrereqCivic] ~= nil then
			return GameInfo.Civics[row.PrereqCivic].EraType;
		end
	end
	return "ERA_ANCIENT";
end

local function NewFormation(pUnit, kind, index, experience)
	local unitName = Locale.Lookup(GameInfo.Units[pUnit:GetUnitType()].Name);
	local size = SOLDIERS_BY_KIND[kind];
	return {
		id			= ShogunArmy.NextId("F"),
		kind		= kind,
		name		= unitName .. " " .. (ROMAN[index] or tostring(index)),
		soldiers	= size,
		maxSoldiers	= size,
		experience	= experience,
		morale		= 100,
		cohesion	= 100,
		fatigue		= 0,
		battles		= 0,
		kills		= 0,
	};
end

function ShogunArmy.NewCommander(armyId)
	-- Deterministic from the id so reloading never rerolls a commander.
	local n = tonumber(string.match(armyId, "%d+")) or 0;
	return {
		id			= ShogunArmy.NextId("C"),
		name		= "Commander of " .. armyId,
		leadership	= 1 + (n * 7) % 5,
		tactics		= 1 + (n * 11) % 5,
		alive		= true,
	};
end

function ShogunArmy.Save(pUnit, army)
	pUnit:SetProperty(PROP_ARMY, ShogunJson.Encode(army));
end

local function Load(pUnit)
	local raw = pUnit:GetProperty(PROP_ARMY);
	if raw == nil then
		return nil;
	end
	local ok, army = pcall(ShogunJson.Decode, raw);
	if not ok or type(army) ~= "table" then
		print("SHOGUN|WARN|corrupt army data on unit " .. tostring(pUnit:GetID()) .. ": " .. tostring(army));
		return nil;
	end
	ShogunJson.Array(army.formations);
	return army;
end

function ShogunArmy.TotalSoldiers(army)
	local soldiers, max = 0, 0;
	for _, f in ipairs(army.formations) do
		soldiers = soldiers + f.soldiers;
		max = max + f.maxSoldiers;
	end
	return soldiers, max;
end

-- The Civ health (out of maxDamage) a roster maps to. ApplyStrengthToUnit
-- uses the same rounding, so a roster written after a battle reads back
-- unchanged.
local function HealthForRoster(soldiers, max, maxDamage)
	if soldiers <= 0 then
		return 0;
	end
	return math.max(1, math.floor(maxDamage * soldiers / max + 0.5));
end

-- Adds or removes soldiers so roster strength matches Civ HP. Replacements
-- arrive untrained, so they dilute a formation's experience.
local function ReconcileWithCivHealth(pUnit, army)
	local maxDamage = pUnit:GetMaxDamage();
	local health = maxDamage - pUnit:GetDamage();
	local soldiers, max = ShogunArmy.TotalSoldiers(army);
	if HealthForRoster(soldiers, max, maxDamage) == health then
		return false;
	end
	local delta = math.floor(max * health / maxDamage + 0.5) - soldiers;

	-- Healing fills the emptiest formations first; losses fall on the largest.
	local sign = delta > 0 and 1 or -1;
	local remaining = math.abs(delta);
	while remaining > 0 do
		local pick, room = nil, 0;
		for _, f in ipairs(army.formations) do
			local r = sign > 0 and (f.maxSoldiers - f.soldiers) or f.soldiers;
			if r > room then
				pick, room = f, r;
			end
		end
		if pick == nil then
			break;
		end
		local step = math.min(room, remaining, math.max(1, math.ceil(remaining / #army.formations)));
		if sign > 0 then
			pick.experience = math.floor(pick.experience * pick.soldiers / (pick.soldiers + step));
		end
		pick.soldiers = pick.soldiers + sign * step;
		remaining = remaining - step;
	end
	return true;
end

-- Returns the unit's army, creating it the first time and growing it when
-- the unit becomes a corps or army.
function ShogunArmy.Get(pUnit)
	local kind = ShogunArmy.GetKind(pUnit);
	if kind == nil then
		return nil;
	end

	local army = Load(pUnit);
	local changed = false;
	if army == nil then
		local armyId = ShogunArmy.NextId("A");
		local level = pUnit:GetExperience():GetLevel() or 1;
		army = {
			armyId		= armyId,
			name		= Locale.Lookup(pUnit:GetName()),
			commander	= ShogunArmy.NewCommander(armyId),
			formations	= ShogunJson.Array({}),
			battles		= 0,
		};
		local count = ExpectedFormationCount(pUnit);
		for i = 1, count do
			table.insert(army.formations, NewFormation(pUnit, kind, i, (level - 1) * 50));
		end
		-- A unit that already has damage starts below full strength.
		ReconcileWithCivHealth(pUnit, army);
		changed = true;
	else
		local expected = ExpectedFormationCount(pUnit);
		for i = #army.formations + 1, expected do
			table.insert(army.formations, NewFormation(pUnit, kind, i, 0));
			changed = true;
		end
		changed = ReconcileWithCivHealth(pUnit, army) or changed;
	end

	if changed then
		ShogunArmy.Save(pUnit, army);
	end
	return army;
end

-- Sets Civ damage from surviving soldiers. Returns false when nobody is left.
function ShogunArmy.ApplyStrengthToUnit(pUnit, army)
	local soldiers, max = ShogunArmy.TotalSoldiers(army);
	if soldiers <= 0 then
		return false;
	end
	local maxDamage = pUnit:GetMaxDamage();
	pUnit:SetDamage(maxDamage - HealthForRoster(soldiers, max, maxDamage));
	return true;
end

-- Per-turn recovery out of battle.
function ShogunArmy.Rest(pUnit)
	local army = ShogunArmy.Get(pUnit);
	if army == nil then
		return;
	end
	for _, f in ipairs(army.formations) do
		f.morale	= math.min(100, f.morale + 10);
		f.cohesion	= math.min(100, f.cohesion + 15);
		f.fatigue	= math.max(0, f.fatigue - 20);
	end
	ShogunArmy.Save(pUnit, army);
end
