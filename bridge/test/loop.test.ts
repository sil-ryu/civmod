// End-to-end campaign loop without the game: the real mod Lua emits a battle
// request, the bridge parses it, the auto-resolver fights it, and the exact
// Lua calls the bridge would send through FireTuner apply it to the campaign.

import { test } from "node:test";
import assert from "node:assert/strict";
import { autoResolve } from "../src/autoresolve.ts";
import { deliveryCalls } from "../src/bridge.ts";
import { validateResult, type BattleRequest, type BattleResult, type Formation } from "../src/contract.ts";
import { ChunkAssembler, parseLine } from "../src/luaLog.ts";
import { LuaGame } from "./luaHarness.ts";

function setup(): LuaGame {
  const game = new LuaGame();
  game.exec(`
    MakeUnit(0, 1, "UNIT_SWORDSMAN", 1, 2, 0, MilitaryFormationTypes.CORPS_FORMATION)  -- attacker west of the river
    MakeUnit(1, 2, "UNIT_ARCHER", 2, 2, 50)                                         -- defender on forested hills
    include "Shogun_Gameplay"
  `);
  assert.ok(game.takeOutput().some((l) => l.startsWith("SHOGUN|READY|1")));
  return game;
}

function engage(game: LuaGame): BattleRequest {
  game.exec(`GameEvents.Shogun_Engage.handlers[1](0, { UnitID = 1, TargetPlayer = 1, TargetUnit = 2 })`);
  const assembler = new ChunkAssembler();
  let json: string | undefined;
  for (const line of game.takeOutput()) {
    const msg = parseLine(`Shogun_Gameplay: ${line}`);
    if (msg?.kind === "REQ") json = assembler.add(msg.battleId, msg.index, msg.count, msg.chunk) ?? json;
  }
  assert.ok(json, "mod emitted a complete request");
  return JSON.parse(json) as BattleRequest;
}

function deliver(game: LuaGame, result: BattleResult, chunkSize?: number): string {
  let status = "";
  for (const call of deliveryCalls(result, chunkSize)) status = game.exec(`return ${call}`)!;
  return status;
}

function army(game: LuaGame, unitId: number): { formations: Formation[]; commander: { alive: boolean } } {
  const json = game.exec(`for _, u in ipairs(ALL_UNITS) do if u.id == ${unitId} then return u:GetProperty("SHOGUN_ARMY") end end`);
  return JSON.parse(json!);
}

test("engage produces a request describing the hex and both armies", () => {
  const game = setup();
  const request = engage(game);

  assert.equal(request.version, 1);
  assert.equal(request.turn, 42);
  assert.equal(request.hex.terrain, "TERRAIN_GRASS_HILLS");
  assert.equal(request.hex.feature, "FEATURE_FOREST");
  assert.equal(request.hex.hills, true);
  assert.equal(request.neighbors.length, 6);
  assert.equal(request.approachDirection, 3, "attacker is to the west");
  assert.equal(request.riverCrossing, true);

  const attacker = request.attacker.army;
  assert.equal(request.attacker.civilization, "CIVILIZATION_ROME");
  assert.equal(attacker.unitEra, "ERA_CLASSICAL");
  assert.equal(attacker.formations.length, 2, "a corps fields two formations");
  assert.deepEqual(attacker.formations.map((f) => f.soldiers), [160, 160]);

  const defender = request.defender.army;
  assert.equal(defender.formations.length, 1);
  assert.equal(defender.formations[0].kind, "RANGED");
  assert.equal(defender.formations[0].soldiers, 60, "50% HP -> 60 of 120 soldiers");

  const ids = [...attacker.formations, ...defender.formations].map((f) => f.id);
  assert.equal(new Set(ids).size, ids.length, "formation ids are unique");
  assert.equal(game.exec("return Players[0].units[1].moves"), "0", "engaging uses the attacker's turn");
  assert.equal(game.exec(`return Players[0].units[1]:GetProperty("SHOGUN_PENDING_BATTLE")`), request.battleId);
});

test("a battle result flows back into the campaign exactly once", () => {
  const game = setup();
  const request = engage(game);
  const result = autoResolve(request);
  assert.deepEqual(validateResult(request, result), []);

  // Small chunks force the multi-part path.
  const status = deliver(game, result, 300);
  assert.match(status, /^OK/);

  for (const [side, unitId] of [["attacker", 1], ["defender", 2]] as const) {
    const outcome = result[side];
    const survivors = outcome.formations.reduce((a, f) => a + f.survivors, 0);
    const dead = game.exec(`for _, u in ipairs(ALL_UNITS) do if u.id == ${unitId} then return tostring(u.dead == true) end end`);
    if (survivors === 0) {
      assert.equal(dead, "true");
      continue;
    }
    const persisted = army(game, unitId);
    for (const o of outcome.formations) {
      const f = persisted.formations.find((x) => x.id === o.id)!;
      assert.equal(f.soldiers, o.survivors, `${side} ${o.id} keeps exactly the survivors`);
      assert.equal(f.battles, 1);
    }
    const max = persisted.formations.reduce((a, f) => a + f.maxSoldiers, 0);
    const damage = Number(game.exec(`for _, u in ipairs(ALL_UNITS) do if u.id == ${unitId} then return u.damage end end`));
    assert.equal(damage, 100 - Math.max(1, Math.round((100 * survivors) / max)), `${side} Civ HP follows the roster`);
    assert.equal(game.exec(`for _, u in ipairs(ALL_UNITS) do if u.id == ${unitId} then return tostring(u:GetProperty("SHOGUN_PENDING_BATTLE")) end end`), "nil");
  }

  assert.match(deliver(game, result), /already applied/, "re-delivery is harmless");
});

test("a result that creates soldiers is rejected and changes nothing", () => {
  const game = setup();
  const request = engage(game);
  const result = autoResolve(request);
  result.attacker.formations[0].survivors += 1;

  const before = game.exec(`return Players[0].units[1]:GetProperty("SHOGUN_ARMY")`);
  assert.match(deliver(game, result), /^ERR.*survivors/);
  assert.equal(game.exec(`return Players[0].units[1]:GetProperty("SHOGUN_ARMY")`), before);
  assert.equal(game.exec(`return Players[0].units[1]:GetProperty("SHOGUN_PENDING_BATTLE")`), request.battleId, "battle stays pending");
});

test("post-battle rosters are stable when Civ HP has not changed", () => {
  for (let i = 0; i < 5; i++) {
    const game = setup();
    // Vary the battle by shifting the id counter (and so the seed).
    game.exec(`Game:SetProperty("SHOGUN_NEXT_ID", ${i * 17})`);
    const request = engage(game);
    deliver(game, autoResolve(request));
    if (game.exec("return tostring(Players[0].units[1].dead == true)") === "true") continue;
    const before = army(game, 1).formations.map((f) => f.soldiers);
    game.exec(`GameEvents.PlayerTurnStarted.handlers[1](0)`);
    assert.deepEqual(army(game, 1).formations.map((f) => f.soldiers), before);
  }
});

test("armies persist identity across battles and refill from Civ healing", () => {
  const game = setup();
  const first = engage(game);
  deliver(game, autoResolve(first));
  const ids = army(game, 1).formations.map((f) => f.id);

  // Civ heals the unit fully between turns; the roster takes replacements.
  game.exec(`Players[0].units[1].damage = 0; Players[0].units[1].moves = 2; Players[0].units[1].x = 1; Players[0].units[1].y = 2`);
  game.exec(`Players[1].units[1].x = 2; Players[1].units[1].y = 2`);
  game.exec(`GameEvents.PlayerTurnStarted.handlers[1](0)`);
  const healed = army(game, 1);
  assert.deepEqual(healed.formations.map((f) => f.id), ids, "same formations, not new ones");
  assert.deepEqual(healed.formations.map((f) => f.soldiers), [160, 160]);
  assert.ok(healed.formations.every((f) => f.battles === 1), "history is kept");
});
