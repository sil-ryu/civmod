// SHOGUN bridge command line.
//   watch    run the bridge: Lua.log -> battle program -> Civ VI
//   probe    check the FireTuner connection and list Lua states
//   resolve  auto-resolve a request file offline
//   send     deliver a result file to the running game
//   lua      run Lua in the game (debugging)

import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { autoResolve } from "./autoresolve.ts";
import { Bridge, gameplayState, sendResult } from "./bridge.ts";
import { validateResult, type BattleRequest, type BattleResult } from "./contract.ts";
import { defaultLogPath } from "./luaLog.ts";
import { TunerClient } from "./tuner.ts";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    log: { type: "string", default: defaultLogPath() },
    battles: { type: "string", default: "battles" },
    resolver: { type: "string", default: "auto" },
    host: { type: "string", default: "127.0.0.1" },
    port: { type: "string", default: "4318" },
    state: { type: "string" },
    out: { type: "string" },
    "no-tuner": { type: "boolean", default: false },
    "from-start": { type: "boolean", default: false },
  },
});

const [command, ...args] = positionals;
const tuner = () => new TunerClient(values.host, Number(values.port));

async function main(): Promise<void> {
  switch (command) {
    case "watch": {
      const bridge = new Bridge({
        logPath: values.log,
        battlesDir: values.battles,
        resolver: values.resolver,
        tuner: values["no-tuner"] ? undefined : tuner(),
        fromStart: values["from-start"],
      });
      await bridge.start();
      process.on("SIGINT", () => {
        bridge.stop();
        process.exit(0);
      });
      return;
    }
    case "probe": {
      const t = tuner();
      await t.connect();
      console.log(`app: ${JSON.stringify(t.app)}`);
      for (const s of t.states) console.log(`  [${s.index}] ${s.name}`);
      try {
        const state = gameplayState(t);
        console.log(`gameplay state: [${state.index}] ${state.name}`);
        const lines = await t.execute(
          state,
          'print("SHOGUN mod loaded: " .. tostring(ExposedMembers.Shogun ~= nil)); print("turn: " .. tostring(Game and Game.GetCurrentGameTurn and Game.GetCurrentGameTurn()))',
        );
        for (const l of lines) console.log(`  > ${l}`);
      } catch (e) {
        console.log(`(${(e as Error).message}; load a game with the SHOGUN mod enabled)`);
      }
      t.close();
      return;
    }
    case "resolve": {
      const request = JSON.parse(await readFile(need(args[0], "request.json"), "utf8")) as BattleRequest;
      const result = autoResolve(request);
      const errors = validateResult(request, result);
      if (errors.length) throw new Error(errors.join("\n"));
      const json = JSON.stringify(result, null, 2);
      if (values.out) await writeFile(values.out, json);
      else console.log(json);
      return;
    }
    case "send": {
      const result = JSON.parse(await readFile(need(args[0], "result.json"), "utf8")) as BattleResult;
      const t = tuner();
      await t.connect();
      console.log(await sendResult(t, result));
      t.close();
      return;
    }
    case "lua": {
      const t = tuner();
      await t.connect();
      const state = values.state ? t.findState(values.state) : gameplayState(t);
      if (!state) throw new Error(`no Lua state matching ${values.state}`);
      for (const l of await t.execute(state, need(args.join(" "), "lua code"))) console.log(l);
      t.close();
      return;
    }
    default:
      console.log(`usage: node bridge/src/cli.ts <watch|probe|resolve|send|lua> [options]
  watch [--resolver auto|"<cmd>"] [--battles dir] [--log Lua.log] [--no-tuner] [--from-start]
  probe [--host 127.0.0.1] [--port 4318]
  resolve <request.json> [--out result.json]
  send <result.json>
  lua <code> [--state name]`);
      process.exitCode = command ? 1 : 0;
  }
}

function need(value: string | undefined, what: string): string {
  if (!value) throw new Error(`missing ${what}`);
  return value;
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
