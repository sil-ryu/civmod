import { test } from "node:test";
import assert from "node:assert/strict";
import { autoResolve, distribute } from "../src/autoresolve.ts";
import { validateResult, type BattleRequest } from "../src/contract.ts";
import { ChunkAssembler, parseLine } from "../src/luaLog.ts";
import { decodeFrames, encodeFrame, luaLongString, parseStates, TAG_COMMAND } from "../src/tuner.ts";

function sampleRequest(seed = 7): BattleRequest {
  const formation = (id: string, kind: "INFANTRY" | "RANGED" | "CAVALRY", soldiers: number) => ({
    id, kind, name: id, soldiers, maxSoldiers: soldiers, experience: 0, morale: 100, cohesion: 100, fatigue: 0, battles: 0, kills: 0,
  });
  const side = (playerId: number, armyId: string, formations: ReturnType<typeof formation>[]) => ({
    playerId, civilization: "CIVILIZATION_TEST", era: "ERA_CLASSICAL",
    army: {
      armyId, unitId: playerId + 1, unitType: "UNIT_SWORDSMAN", unitEra: "ERA_CLASSICAL", name: armyId,
      civCombat: 36, civRangedCombat: 0, civBombard: 0, civRange: 0,
      commander: { id: `C-${armyId}`, name: "c", leadership: 3, tactics: 3, alive: true },
      formations, battles: 0,
    },
  });
  const plot = { x: 0, y: 0, terrain: "TERRAIN_GRASS", hills: false, mountain: false, water: false, river: false, city: false, owner: -1 };
  return {
    version: 1, battleId: "B-1", turn: 1, seed, hex: plot, neighbors: [], approachDirection: 0, riverCrossing: false,
    attacker: side(0, "A-1", [formation("F-1", "INFANTRY", 160), formation("F-2", "CAVALRY", 80)]),
    defender: side(1, "A-2", [formation("F-3", "INFANTRY", 160), formation("F-4", "RANGED", 120)]),
  };
}

test("distribute never creates or loses soldiers", () => {
  for (let total = 0; total < 500; total += 37) {
    const caps = [160, 3, 0, 75];
    const shares = distribute(total, [160, 3, 0, 75], caps);
    assert.equal(shares.reduce((a, b) => a + b, 0), Math.min(total, 238));
    shares.forEach((s, i) => assert.ok(s >= 0 && s <= caps[i]));
  }
});

test("auto-resolve conserves soldiers and is deterministic", () => {
  for (let seed = 1; seed < 50; seed++) {
    const request = sampleRequest(seed);
    const result = autoResolve(request);
    assert.deepEqual(validateResult(request, result), [], `seed ${seed}`);
    assert.deepEqual(autoResolve(request), result, "same seed, same battle");
  }
});

test("terrain matters: hills, forest and a river favour the defender", () => {
  const winsFor = (shape: (r: BattleRequest) => void) => {
    let wins = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const r = sampleRequest(seed);
      shape(r);
      if (autoResolve(r).winner === "DEFENDER") wins++;
    }
    return wins;
  };
  const open = winsFor(() => {});
  const fortified = winsFor((r) => {
    r.hex.hills = true;
    r.hex.feature = "FEATURE_FOREST";
    r.riverCrossing = true;
  });
  assert.ok(fortified > open, `defender wins ${fortified} on hills vs ${open} in the open`);
});

test("validateResult catches broken results", () => {
  const request = sampleRequest();
  const result = autoResolve(request);
  result.defender.formations.pop();
  result.attacker.formations[0].killed += 5;
  const errors = validateResult(request, result);
  assert.ok(errors.some((e) => e.includes("missing from result")));
  assert.ok(errors.some((e) => e.includes("survivors")));
});

test("log lines parse, including '|' inside JSON chunks", () => {
  const msg = parseLine(`Shogun_Gameplay: SHOGUN|REQ|B-3|2|3|{"name":"a|b"}`);
  assert.deepEqual(msg, { kind: "REQ", battleId: "B-3", index: 2, count: 3, chunk: `{"name":"a|b"}` });
  assert.equal(parseLine("LoadScreen: true"), undefined);
  assert.deepEqual(parseLine("X: SHOGUN|ACK|B-3|ERR|bad|thing\r"), { kind: "ACK", battleId: "B-3", status: "ERR", detail: "bad|thing" });
});

test("chunks reassemble in any order, duplicates ignored", () => {
  const a = new ChunkAssembler();
  assert.equal(a.add("B-1", 2, 3, "b"), undefined);
  assert.equal(a.add("B-1", 2, 3, "b"), undefined);
  assert.equal(a.add("B-1", 1, 3, "a"), undefined);
  assert.equal(a.add("B-1", 3, 3, "c"), "abc");
});

test("tuner frames round-trip and split across reads", () => {
  const bytes = Buffer.concat([encodeFrame(TAG_COMMAND, "CMD:1:print(1)"), encodeFrame(4, "LSQ:")]);
  const first = decodeFrames(bytes.subarray(0, 13));
  assert.equal(first.frames.length, 0);
  const all = decodeFrames(Buffer.concat([first.rest, bytes.subarray(13)]));
  assert.deepEqual(all.frames, [
    { tag: 3, payload: "CMD:1:print(1)" },
    { tag: 4, payload: "LSQ:" },
  ]);
  assert.equal(all.rest.length, 0);
});

test("state list parses index/name pairs", () => {
  assert.deepEqual(parseStates("LSQ:\x000\x00Main State\x001\x00GameCore_Tuner\x00"), [
    { index: 0, name: "Main State" },
    { index: 1, name: "GameCore_Tuner" },
  ]);
});

test("Lua long strings survive closing brackets in the payload", () => {
  assert.equal(luaLongString("abc"), "[[abc]]");
  assert.equal(luaLongString("a]]b"), "[=[a]]b]=]");
  assert.equal(luaLongString("a]]b]=]c"), "[==[a]]b]=]c]==]");
});
