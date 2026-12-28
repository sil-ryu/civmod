-- Fake Civ VI gameplay API: just enough surface to run the SHOGUN mod scripts
-- outside the game. MOD_FILES (name -> source) is provided by the test.

OUT = {};
print = function(...)
	local parts = {};
	for i = 1, select("#", ...) do parts[#parts + 1] = tostring(select(i, ...)); end
	OUT[#OUT + 1] = table.concat(parts, "\t");
end

function include(name)
	local source = MOD_FILES[name];
	assert(source, "include: unknown file " .. name);
	assert(load(source, "@" .. name))();
end

local function WithProps(obj)
	obj._props = {};
	function obj:GetProperty(k) return self._props[k]; end
	function obj:SetProperty(k, v) self._props[k] = v; end
	return obj;
end

local function InfoTable(key, rows)
	local t = {};
	for i, row in ipairs(rows) do
		row.Index = i - 1;
		t[i - 1] = row;
		t[row[key]] = row;
	end
	return t;
end

GameInfo = {
	Units = InfoTable("UnitType", {
		{ UnitType = "UNIT_SWORDSMAN", Name = "LOC_UNIT_SWORDSMAN_NAME", Domain = "DOMAIN_LAND", FormationClass = "FORMATION_CLASS_LAND_COMBAT", PromotionClass = "PROMOTION_CLASS_MELEE", Combat = 36, PrereqTech = "TECH_IRON_WORKING" },
		{ UnitType = "UNIT_ARCHER", Name = "LOC_UNIT_ARCHER_NAME", Domain = "DOMAIN_LAND", FormationClass = "FORMATION_CLASS_LAND_COMBAT", PromotionClass = "PROMOTION_CLASS_RANGED", Combat = 15, RangedCombat = 25, Range = 2, PrereqTech = "TECH_ARCHERY" },
		{ UnitType = "UNIT_SETTLER", Name = "LOC_UNIT_SETTLER_NAME", Domain = "DOMAIN_LAND", FormationClass = "FORMATION_CLASS_CIVILIAN", PromotionClass = nil },
	}),
	Technologies = InfoTable("TechnologyType", {
		{ TechnologyType = "TECH_ARCHERY", EraType = "ERA_ANCIENT" },
		{ TechnologyType = "TECH_IRON_WORKING", EraType = "ERA_CLASSICAL" },
	}),
	Civics = InfoTable("CivicType", {}),
	Terrains = InfoTable("TerrainType", { { TerrainType = "TERRAIN_GRASS" }, { TerrainType = "TERRAIN_GRASS_HILLS" } }),
	Features = InfoTable("FeatureType", { { FeatureType = "FEATURE_FOREST" } }),
	Improvements = InfoTable("ImprovementType", {}),
	Routes = InfoTable("RouteType", {}),
	Districts = InfoTable("DistrictType", {}),
	Eras = InfoTable("EraType", { { EraType = "ERA_ANCIENT" }, { EraType = "ERA_CLASSICAL" } }),
};

MilitaryFormationTypes = { STANDARD_FORMATION = 0, CORPS_FORMATION = 1, ARMY_FORMATION = 2 };
DirectionTypes = { NUM_DIRECTION_TYPES = 6 };
Locale = { Lookup = function(s) return (string.gsub(string.gsub(s, "^LOC_UNIT_", ""), "_NAME$", "")); end };
ExposedMembers = {};
GameEvents = setmetatable({}, { __index = function(t, k)
	local ev = { handlers = {} };
	function ev.Add(f) table.insert(ev.handlers, f); end
	rawset(t, k, ev);
	return ev;
end });

Game = WithProps({});
Game.GetCurrentGameTurn = function() return 42; end
Game.AddWorldViewText = function() end
Game.GetEras = function() return { GetCurrentEra = function() return 1; end }; end

-- Map: a 6x6 grid; plot (2,2) is forested hills with a river on its west edge.
local DIRS = { { 1, 0 }, { 1, 1 }, { 0, 1 }, { -1, 0 }, { -1, -1 }, { 0, -1 } };
local PLOTS = {};
local function PlotKey(x, y) return x .. "," .. y; end
for x = 0, 5 do
	for y = 0, 5 do
		local hilly = (x == 2 and y == 2);
		local p = { x = x, y = y };
		function p:GetX() return self.x; end
		function p:GetY() return self.y; end
		function p:GetTerrainType() return hilly and 1 or 0; end
		function p:GetFeatureType() return hilly and 0 or -1; end
		function p:GetImprovementType() return -1; end
		function p:GetRouteType() return -1; end
		function p:GetDistrictType() return -1; end
		function p:IsHills() return hilly; end
		function p:IsMountain() return false; end
		function p:IsWater() return false; end
		function p:IsRiver() return (x == 1 or x == 2) and y == 2; end
		function p:IsCity() return false; end
		function p:GetOwner() return 1; end
		function p:IsRiverCrossingToPlot(o)
			return (self.x == 2 and self.y == 2 and o.x == 1 and o.y == 2) or (self.x == 1 and self.y == 2 and o.x == 2 and o.y == 2);
		end
		PLOTS[PlotKey(x, y)] = p;
	end
end
Map = {
	GetPlot = function(x, y) return PLOTS[PlotKey(x, y)]; end,
	GetAdjacentPlot = function(x, y, dir) local d = DIRS[dir + 1]; return PLOTS[PlotKey(x + d[1], y + d[2])]; end,
	GetPlotDistance = function(x1, y1, x2, y2)
		if x1 == x2 and y1 == y2 then return 0; end
		for _, d in ipairs(DIRS) do
			if x1 + d[1] == x2 and y1 + d[2] == y2 then return 1; end
		end
		return math.max(math.abs(x1 - x2), math.abs(y1 - y2)) + 1;
	end,
};

-- Units and players
ALL_UNITS = {};
Players = {};
PlayerConfigurations = {};
for id = 0, 1 do
	local list = {};
	Players[id] = {
		units = list,
		GetUnits = function() return {
			FindID = function(_, unitId) for _, u in ipairs(list) do if u.id == unitId and not u.dead then return u; end end return nil; end,
			Members = function() local alive = {}; for _, u in ipairs(list) do if not u.dead then alive[#alive + 1] = u; end end return ipairs(alive); end,
		}; end,
		GetDiplomacy = function() return { IsAtWarWith = function() return true; end }; end,
		GetEra = function() return 1; end,
	};
	PlayerConfigurations[id] = { GetCivilizationTypeName = function() return id == 0 and "CIVILIZATION_ROME" or "CIVILIZATION_GAUL"; end };
end

function MakeUnit(owner, id, unitType, x, y, damage, formation)
	local u = WithProps({ owner = owner, id = id, typeIndex = GameInfo.Units[unitType].Index, x = x, y = y, damage = damage or 0, moves = 2, formation = formation or 0, xp = 0 });
	function u:GetID() return self.id; end
	function u:GetOwner() return self.owner; end
	function u:GetX() return self.x; end
	function u:GetY() return self.y; end
	function u:GetUnitType() return self.typeIndex; end
	function u:GetName() return GameInfo.Units[self.typeIndex].Name; end
	function u:GetMilitaryFormation() return self.formation; end
	function u:GetDamage() return self.damage; end
	function u:SetDamage(d) self.damage = d; end
	function u:GetMaxDamage() return 100; end
	function u:GetMovesRemaining() return self.moves; end
	function u:GetExperience()
		local unit = self;
		return { GetLevel = function() return 1; end, ChangeExperience = function(_, n) unit.xp = unit.xp + n; end };
	end
	table.insert(Players[owner].units, u);
	table.insert(ALL_UNITS, u);
	return u;
end

UnitManager = {
	FinishMoves = function(u) u.moves = 0; end,
	Kill = function(u) u.dead = true; end,
	PlaceUnit = function(u, x, y) u.x = x; u.y = y; end,
};
Units = {
	GetUnitsInPlot = function(p)
		local found = {};
		for _, u in ipairs(ALL_UNITS) do
			if not u.dead and u.x == p.x and u.y == p.y then found[#found + 1] = u; end
		end
		return found;
	end,
};
