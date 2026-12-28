// Deterministic auto-resolver: a stand-in battle program that turns a
// BattleRequest into a BattleResult without the real-time engine. It lets the
// full campaign loop (Civ -> battle -> persistent casualties -> Civ) run before
// the 3D battle exists, and later serves "resolve without fighting" requests.
// Same request + same seed always gives the same result.

import {
  CONTRACT_VERSION,
  type BattleRequest,
  type BattleResult,
  type Formation,
  type FormationKind,
  type FormationOutcome,
  type Side,
  type Winner,
} from "./contract.ts";

const MAX_TICKS = 40;
const SECONDS_PER_TICK = 30;
const LETHALITY = 0.012;
const ROUT_MORALE = 20;

const POWER_PER_SOLDIER: Record<FormationKind, number> = {
  INFANTRY: 1.0,
  RANGED: 0.85,
  CAVALRY: 1.6,
  SIEGE: 2.0,
};

/** mulberry32: small, fast, and identical on every platform. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Unit {
  f: Formation;
  side: "attacker" | "defender";
  soldiers: number;
  killed: number;
  kills: number;
  morale: number;
  cohesion: number;
  fatigue: number;
  routed: boolean;
}

const ROUGH_FEATURES = new Set(["FEATURE_FOREST", "FEATURE_JUNGLE", "FEATURE_MARSH"]);

function terrainModifier(request: BattleRequest, u: Unit): number {
  const hex = request.hex;
  let m = 1;
  if (u.side === "defender") {
    if (hex.hills) m *= 1.25;
    if (hex.feature === "FEATURE_FOREST" || hex.feature === "FEATURE_JUNGLE") m *= 1.15;
    if (hex.city) m *= 1.4;
    else if (hex.district) m *= 1.15;
  } else if (request.riverCrossing) {
    m *= 0.75;
  }
  if (u.f.kind === "CAVALRY" && hex.feature && ROUGH_FEATURES.has(hex.feature)) m *= 0.7;
  return m;
}

function power(request: BattleRequest, side: Side, u: Unit): number {
  if (u.routed || u.soldiers <= 0) return 0;
  const army = side.army;
  const strength = Math.max(army.civCombat, army.civRangedCombat, army.civBombard, 10);
  const quality =
    (1 + Math.min(u.f.experience, 1000) / 1000) *
    (0.5 + u.morale / 200) *
    (0.6 + u.cohesion / 250) *
    (1 - u.fatigue / 200) *
    (1 + 0.02 * (army.commander?.alive ? army.commander.tactics : 0));
  return u.soldiers * POWER_PER_SOLDIER[u.f.kind] * (strength / 30) * quality * terrainModifier(request, u);
}

/**
 * Splits an integer `total` by weight. Each share is capped at caps[i]; the
 * rounding remainder goes to whoever has the most room left. The shares sum
 * to min(total, sum of caps), so no soldier is ever created or lost.
 */
export function distribute(total: number, weights: number[], caps: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  const shares = weights.map(() => 0);
  if (sum <= 0 || total <= 0) return shares;
  let left = total;
  weights.forEach((w, i) => {
    shares[i] = Math.min(caps[i], Math.floor((total * w) / sum));
    left -= shares[i];
  });
  const order = shares.map((_, i) => i).sort((a, b) => caps[b] - shares[b] - (caps[a] - shares[a]));
  for (const i of order) {
    if (left <= 0) break;
    const extra = Math.min(left, caps[i] - shares[i]);
    shares[i] += extra;
    left -= extra;
  }
  return shares;
}

export function autoResolve(request: BattleRequest): BattleResult {
  const random = rng(request.seed);
  const make = (side: "attacker" | "defender") =>
    request[side].army.formations.map(
      (f): Unit => ({
        f,
        side,
        soldiers: f.soldiers,
        killed: 0,
        kills: 0,
        morale: f.morale,
        cohesion: f.cohesion,
        fatigue: f.fatigue,
        routed: f.soldiers <= 0,
      }),
    );
  const units = { attacker: make("attacker"), defender: make("defender") };
  const sidePower = (s: "attacker" | "defender") =>
    units[s].reduce((sum, u) => sum + power(request, request[s], u), 0);
  const active = (s: "attacker" | "defender") => units[s].filter((u) => !u.routed && u.soldiers > 0);

  let ticks = 0;
  while (ticks < MAX_TICKS && active("attacker").length > 0 && active("defender").length > 0) {
    ticks++;
    const p = { attacker: sidePower("attacker"), defender: sidePower("defender") };
    for (const [own, enemy] of [["attacker", "defender"], ["defender", "attacker"]] as const) {
      const targets = active(enemy);
      const shooters = active(own);
      const losses = Math.round(p[own] * LETHALITY * (0.85 + 0.3 * random()));
      const shares = distribute(losses, targets.map((u) => u.soldiers), targets.map((u) => u.soldiers));
      const dealt = shares.reduce((a, b) => a + b, 0);
      const credit = distribute(dealt, shooters.map((u) => power(request, request[own], u)), shooters.map(() => dealt));
      shooters.forEach((u, i) => (u.kills += credit[i]));
      const enemyLeadership = request[enemy].army.commander?.alive ? request[enemy].army.commander.leadership : 0;
      targets.forEach((u, i) => {
        u.soldiers -= shares[i];
        u.killed += shares[i];
        const lossFraction = shares[i] / Math.max(1, u.f.soldiers);
        u.morale -= lossFraction * 220 * (1 - 0.03 * enemyLeadership) + 1;
        u.cohesion -= 2 + lossFraction * 100;
      });
    }
    for (const u of [...units.attacker, ...units.defender]) {
      u.fatigue += 2;
      if (!u.routed && (u.morale < ROUT_MORALE || u.soldiers < u.f.soldiers * 0.1)) u.routed = true;
    }
  }

  const remaining = { attacker: sidePower("attacker"), defender: sidePower("defender") };
  let winner: Winner;
  if (active("attacker").length === 0 && active("defender").length > 0) winner = "DEFENDER";
  else if (active("defender").length === 0 && active("attacker").length > 0) winner = "ATTACKER";
  else {
    const total = remaining.attacker + remaining.defender;
    const edge = total > 0 ? (remaining.attacker - remaining.defender) / total : 0;
    winner = edge > 0.1 ? "ATTACKER" : edge < -0.1 ? "DEFENDER" : "DRAW";
  }
  const loser = winner === "ATTACKER" ? "defender" : winner === "DEFENDER" ? "attacker" : null;

  // Pursuit: routed formations of the losing side lose a further share.
  if (loser) {
    for (const u of units[loser]) {
      if (u.routed && u.soldiers > 0) {
        const extra = Math.floor(u.soldiers * 0.05 * random());
        u.soldiers -= extra;
        u.killed += extra;
      }
    }
  }

  const outcome = (s: "attacker" | "defender") => {
    const won = (winner === "ATTACKER" && s === "attacker") || (winner === "DEFENDER" && s === "defender");
    const formations = units[s].map(
      (u): FormationOutcome => ({
        id: u.f.id,
        survivors: u.soldiers,
        killed: u.killed,
        experienceGained:
          u.f.soldiers > 0 ? Math.round(10 + (won ? 40 : 0) + Math.min(100, (u.kills / u.f.soldiers) * 100)) : 0,
        morale: clamp(won ? u.morale + 15 : u.morale),
        cohesion: clamp(u.cohesion),
        fatigue: clamp(u.fatigue),
        kills: u.kills,
        routed: u.routed,
      }),
    );
    const survivors = formations.reduce((a, f) => a + f.survivors, 0);
    return {
      // A draw sends the attacker back: it failed to take the hex.
      retreat: survivors > 0 && (s === loser || (winner === "DRAW" && s === "attacker")),
      commanderKilled: random() < (s === loser ? 0.1 : 0.02),
      formations,
    };
  };

  return {
    version: CONTRACT_VERSION,
    battleId: request.battleId,
    winner,
    durationSeconds: ticks * SECONDS_PER_TICK,
    attacker: outcome("attacker"),
    defender: outcome("defender"),
  };
}

function clamp(v: number): number {
  return Math.max(0, Math.min(100, Math.round(v)));
}
