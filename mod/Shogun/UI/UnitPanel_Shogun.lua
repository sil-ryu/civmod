-- ===========================================================================
--	Project SHOGUN - Unit Panel extension
--	Adds the "Engage" action: instead of Civ's instant combat, start a
--	real-time SHOGUN battle against an adjacent enemy army.
--	Wraps Gathering Storm's unit panel so its own actions stay intact.
-- ===========================================================================

include "UnitPanel_Expansion2"

local ARMY_PROMOTION_CLASSES = {
	PROMOTION_CLASS_MELEE = true, PROMOTION_CLASS_ANTI_CAVALRY = true, PROMOTION_CLASS_MONK = true,
	PROMOTION_CLASS_RECON = true, PROMOTION_CLASS_RANGED = true, PROMOTION_CLASS_LIGHT_CAVALRY = true,
	PROMOTION_CLASS_HEAVY_CAVALRY = true, PROMOTION_CLASS_SIEGE = true,
};

local ENGAGE_ACTION = {
	CategoryInUI	= "SPECIFIC",
	Icon			= "ICON_UNITCOMMAND_FORM_ARMY",
};

-- ===========================================================================
local function IsArmyUnit(pUnit)
	local row = GameInfo.Units[pUnit:GetUnitType()];
	return row ~= nil and row.Domain == "DOMAIN_LAND"
		and row.FormationClass == "FORMATION_CLASS_LAND_COMBAT"
		and ARMY_PROMOTION_CLASSES[row.PromotionClass] == true;
end

-- First adjacent enemy army we are at war with, scanning clockwise.
local function FindEngageTarget(pUnit)
	local pDiplomacy = Players[pUnit:GetOwner()]:GetDiplomacy();
	for dir = 0, DirectionTypes.NUM_DIRECTION_TYPES - 1 do
		local pPlot = Map.GetAdjacentPlot(pUnit:GetX(), pUnit:GetY(), dir);
		if pPlot ~= nil then
			for _, pOther in ipairs(Units.GetUnitsInPlot(pPlot)) do
				if pOther:GetOwner() ~= pUnit:GetOwner() and IsArmyUnit(pOther)
					and pDiplomacy:IsAtWarWith(pOther:GetOwner()) then
					return pOther;
				end
			end
		end
	end
	return nil;
end

-- ===========================================================================
BASE_Shogun_GetUnitActionsTable = GetUnitActionsTable;

function GetUnitActionsTable(pUnit)
	local actions = BASE_Shogun_GetUnitActionsTable(pUnit);
	if pUnit == nil or not IsArmyUnit(pUnit) then
		return actions;
	end

	local pTarget = FindEngageTarget(pUnit);
	if pTarget == nil then
		return actions;
	end

	local pendingBattle = pUnit:GetProperty("SHOGUN_PENDING_BATTLE") or pTarget:GetProperty("SHOGUN_PENDING_BATTLE");
	local disabled = pendingBattle ~= nil or pUnit:GetMovesRemaining() <= 0;
	local tooltip = "[ICON_Strength] Engage " .. Locale.Lookup(pTarget:GetName())
		.. "[NEWLINE][NEWLINE]Fight this battle in real time. Casualties, experience and morale carry back to the campaign.";
	if pendingBattle ~= nil then
		tooltip = tooltip .. "[NEWLINE][NEWLINE][COLOR_Red]Battle " .. pendingBattle .. " is waiting for the battle program.[ENDCOLOR]";
	elseif pUnit:GetMovesRemaining() <= 0 then
		tooltip = tooltip .. "[NEWLINE][NEWLINE][COLOR_Red]No movement left.[ENDCOLOR]";
	end

	local targetOwner, targetId = pTarget:GetOwner(), pTarget:GetID();
	local callback = function()
		local pSelected = UI.GetHeadSelectedUnit();
		if pSelected == nil then
			return;
		end
		local params = {
			OnStart			= "Shogun_Engage",
			UnitID			= pSelected:GetID(),
			TargetPlayer	= targetOwner,
			TargetUnit		= targetId,
		};
		UI.RequestPlayerOperation(pSelected:GetOwner(), PlayerOperations.EXECUTE_SCRIPT, params);
	end

	AddActionToTable(actions, ENGAGE_ACTION, disabled, tooltip, UnitCommandTypes.EXECUTE_SCRIPT, callback);
	return actions;
end
