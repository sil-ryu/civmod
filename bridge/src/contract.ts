// Battle contract between the Civ VI mod and a battle program.
// The Lua side (mod/Shogun/Scripts/Shogun_Gameplay.lua) produces BattleRequest
// and consumes BattleResult with the same field names. Bump CONTRACT_VERSION on
// any breaking change and update both sides together.

export const CONTRACT_VERSION = 1;

export type FormationKind = "INFANTRY" | "RANGED" | "CAVALRY" | "SIEGE";
export type Winner = "ATTACKER" | "DEFENDER" | "DRAW";

export interface PlotInfo {
  x: number;
  y: number;
  terrain: string;
  feature?: string;
  improvement?: string;
  route?: string;
  district?: string;
  hills: boolean;
  mountain: boolean;
  water: boolean;
  river: boolean;
  city: boolean;
  owner: number;
}

export interface NeighborInfo extends PlotInfo {
  /** Civ DirectionTypes index, 0..5, as seen from the battle hex. */
  direction: number;
  /** A river runs along the edge between the battle hex and this neighbor. */
  riverCrossing: boolean;
}

export interface Commander {
  id: string;
  name: string;
  leadership: number;
  tactics: number;
  alive: boolean;
}

export interface Formation {
  id: string;
  kind: FormationKind;
  name: string;
  soldiers: number;
  maxSoldiers: number;
  experience: number;
  morale: number;
  cohesion: number;
  fatigue: number;
  battles: number;
  kills: number;
}

export interface Army {
  armyId: string;
  unitId: number;
  unitType: string;
  unitEra: string;
  name: string;
  civCombat: number;
  civRangedCombat: number;
  civBombard: number;
  civRange: number;
  commander: Commander;
  formations: Formation[];
  battles: number;
}

export interface Side {
  playerId: number;
  civilization: string;
  era: string;
  army: Army;
}

export interface BattleRequest {
  version: number;
  battleId: string;
  turn: number;
  /** Deterministic seed: the same request must always produce the same battlefield. */
  seed: number;
  /** The defender's hex: the battle is fought here. */
  hex: PlotInfo;
  neighbors: NeighborInfo[];
  /** Direction from the battle hex toward the attacker, or -1 if unknown. */
  approachDirection: number;
  /** The attacker crosses a river to reach the battle hex. */
  riverCrossing: boolean;
  attacker: Side;
  defender: Side;
}

export interface FormationOutcome {
  id: string;
  survivors: number;
  killed: number;
  experienceGained: number;
  morale: number;
  cohesion: number;
  fatigue: number;
  kills: number;
  routed: boolean;
}

export interface SideOutcome {
  retreat: boolean;
  commanderKilled: boolean;
  formations: FormationOutcome[];
}

export interface BattleResult {
  version: number;
  battleId: string;
  winner: Winner;
  durationSeconds: number;
  attacker: SideOutcome;
  defender: SideOutcome;
}

/**
 * Checks a result against its request. The core invariant: a battle never
 * creates or loses soldiers by accident, so for every formation
 * survivors + killed equals the soldiers it brought.
 * The mod repeats these checks before applying anything.
 */
export function validateResult(request: BattleRequest, result: BattleResult): string[] {
  const errors: string[] = [];
  if (result.version !== CONTRACT_VERSION) {
    errors.push(`contract version ${result.version}, expected ${CONTRACT_VERSION}`);
  }
  if (result.battleId !== request.battleId) {
    errors.push(`battleId ${result.battleId} does not match request ${request.battleId}`);
  }
  if (!["ATTACKER", "DEFENDER", "DRAW"].includes(result.winner)) {
    errors.push(`invalid winner ${result.winner}`);
  }
  for (const sideName of ["attacker", "defender"] as const) {
    const side = request[sideName];
    const outcome = result[sideName];
    if (!outcome || !Array.isArray(outcome.formations)) {
      errors.push(`missing ${sideName} outcome`);
      continue;
    }
    const byId = new Map(outcome.formations.map((f) => [f.id, f]));
    for (const formation of side.army.formations) {
      const o = byId.get(formation.id);
      if (!o) {
        errors.push(`${sideName} formation ${formation.id} missing from result`);
        continue;
      }
      byId.delete(formation.id);
      if (!Number.isInteger(o.survivors) || !Number.isInteger(o.killed) || o.survivors < 0 || o.killed < 0) {
        errors.push(`${sideName} formation ${formation.id}: survivors and killed must be non-negative integers`);
      } else if (o.survivors + o.killed !== formation.soldiers) {
        errors.push(
          `${sideName} formation ${formation.id}: survivors ${o.survivors} + killed ${o.killed} != ${formation.soldiers} soldiers`,
        );
      }
    }
    for (const id of byId.keys()) {
      errors.push(`${sideName} result has unknown formation ${id}`);
    }
  }
  return errors;
}
