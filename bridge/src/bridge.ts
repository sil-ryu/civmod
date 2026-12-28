// The bridge loop: Lua.log -> BattleRequest file -> battle program ->
// validated BattleResult file -> FireTuner -> Civ VI.
// Every step is idempotent: request/result files are kept per battle id, a
// result already on disk is reused instead of re-fighting, and the mod
// ignores a result it has already applied.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { autoResolve } from "./autoresolve.ts";
import { validateResult, type BattleRequest, type BattleResult } from "./contract.ts";
import { ChunkAssembler, LogTailer, parseLine } from "./luaLog.ts";
import { TunerClient, luaLongString, type LuaState } from "./tuner.ts";

const RESULT_CHUNK_SIZE = 2000;
const RETURN_TAG = "SHOGUN_RET:";

export interface BridgeOptions {
  logPath: string;
  battlesDir: string;
  /** "auto" for the built-in resolver, otherwise a command run as `<cmd> <request.json> <result.json>`. */
  resolver: string;
  tuner?: TunerClient;
  fromStart?: boolean;
}

export function requestPath(dir: string, battleId: string): string {
  return join(dir, `${battleId}.request.json`);
}

export function resultPath(dir: string, battleId: string): string {
  return join(dir, `${battleId}.result.json`);
}

/** Runs the battle program, or reuses a result already on disk. */
export async function fight(request: BattleRequest, dir: string, resolver: string): Promise<BattleResult> {
  const out = resultPath(dir, request.battleId);
  if (!existsSync(out)) {
    if (resolver === "auto") {
      await writeFile(out, JSON.stringify(autoResolve(request), null, 2));
    } else {
      await runProgram(resolver, [resolve(requestPath(dir, request.battleId)), resolve(out)]);
      if (!existsSync(out)) throw new Error(`battle program exited without writing ${out}`);
    }
  }
  const result = JSON.parse(await readFile(out, "utf8")) as BattleResult;
  const errors = validateResult(request, result);
  if (errors.length > 0) throw new Error(`invalid result for ${request.battleId}:\n  ${errors.join("\n  ")}`);
  return result;
}

function runProgram(command: string, args: string[]): Promise<void> {
  return new Promise((ok, fail) => {
    const child = spawn(command, args, { stdio: "inherit", shell: true });
    child.on("error", fail);
    child.on("exit", (code) => (code === 0 ? ok() : fail(new Error(`battle program exited with code ${code}`))));
  });
}

/** Picks the Lua state to talk to: the mod's own script context, else the gameplay tuner state. */
export function gameplayState(tuner: TunerClient): LuaState {
  const state = tuner.findState("Shogun_Gameplay", "Shogun", "GameCore_Tuner");
  if (!state) throw new Error(`no gameplay Lua state found; states: ${tuner.states.map((s) => s.name).join(", ")}`);
  return state;
}

/** The Lua expressions that hand a result to the mod, one per chunk. */
export function deliveryCalls(result: BattleResult, chunkSize = RESULT_CHUNK_SIZE): string[] {
  const json = JSON.stringify(result);
  const count = Math.max(1, Math.ceil(json.length / chunkSize));
  const calls: string[] = [];
  for (let i = 1; i <= count; i++) {
    const chunk = json.slice((i - 1) * chunkSize, i * chunkSize);
    calls.push(`ExposedMembers.Shogun.ReceiveChunk(${luaLongString(result.battleId)}, ${i}, ${count}, ${luaLongString(chunk)})`);
  }
  return calls;
}

/** Sends a result to the game in chunks; returns the mod's status line. */
export async function sendResult(tuner: TunerClient, result: BattleResult): Promise<string> {
  const state = gameplayState(tuner);
  let status = "";
  for (const call of deliveryCalls(result)) {
    const lines = await tuner.execute(state, `print("${RETURN_TAG}" .. tostring(${call}))`);
    status = lines.find((l) => l.includes(RETURN_TAG))?.split(RETURN_TAG)[1] ?? lines.join(" / ");
  }
  return status;
}

export async function resendPending(tuner: TunerClient): Promise<string> {
  const lines = await tuner.execute(gameplayState(tuner), `print("${RETURN_TAG}" .. tostring(ExposedMembers.Shogun.ResendPending()))`);
  return lines.find((l) => l.includes(RETURN_TAG))?.split(RETURN_TAG)[1] ?? lines.join(" / ");
}

export class Bridge {
  private assembler = new ChunkAssembler();
  private inFlight = new Set<string>();
  private unsent = new Map<string, BattleResult>();
  private tailer: LogTailer;
  private options: BridgeOptions;
  private retryTimer: NodeJS.Timeout | undefined;

  constructor(options: BridgeOptions) {
    this.options = options;
    this.tailer = new LogTailer(options.logPath, (line) => this.onLine(line));
  }

  async start(): Promise<void> {
    await mkdir(this.options.battlesDir, { recursive: true });
    log(`watching ${this.options.logPath}`);
    log(`battles in ${resolve(this.options.battlesDir)}, resolver: ${this.options.resolver}`);
    await this.tailer.start(this.options.fromStart ?? false);
    await this.ensureTuner(true);
    this.retryTimer = setInterval(() => void this.flush(), 5000);
  }

  stop(): void {
    this.tailer.stop();
    clearInterval(this.retryTimer);
    this.options.tuner?.close();
  }

  private onLine(line: string): void {
    const msg = parseLine(line);
    if (!msg) return;
    switch (msg.kind) {
      case "REQ": {
        const json = this.assembler.add(msg.battleId, msg.index, msg.count, msg.chunk);
        if (json !== undefined) void this.onRequest(msg.battleId, json);
        break;
      }
      case "ACK":
        log(`${msg.battleId}: game says ${msg.status} ${msg.detail}`);
        break;
      case "READY":
        log(`mod loaded (contract v${msg.version})`);
        // A game was just loaded: its Lua states are new (reconnect to relist
        // them) and its save may hold battles from an earlier session.
        setTimeout(() => {
          this.options.tuner?.close();
          void this.ensureTuner(true);
        }, 2000);
        break;
      case "WARN":
        log(`mod warning: ${msg.text}`);
        break;
    }
  }

  private async onRequest(battleId: string, json: string): Promise<void> {
    if (this.inFlight.has(battleId)) return;
    this.inFlight.add(battleId);
    try {
      const request = JSON.parse(json) as BattleRequest;
      await writeFile(requestPath(this.options.battlesDir, battleId), JSON.stringify(request, null, 2));
      const a = request.attacker.army;
      const d = request.defender.army;
      log(`${battleId}: ${a.name} attacks ${d.name} at (${request.hex.x},${request.hex.y}) ${request.hex.terrain}`);
      const result = await fight(request, this.options.battlesDir, this.options.resolver);
      log(`${battleId}: ${result.winner} wins after ${result.durationSeconds}s`);
      this.unsent.set(battleId, result);
      await this.flush();
    } catch (e) {
      log(`${battleId}: ${(e as Error).message}`);
    } finally {
      this.inFlight.delete(battleId);
    }
  }

  /** Delivers results waiting for the game; keeps them queued if the tuner is down. */
  private async flush(): Promise<void> {
    if (this.unsent.size === 0 || !(await this.ensureTuner(false))) return;
    for (const [battleId, result] of this.unsent) {
      try {
        const status = await sendResult(this.options.tuner!, result);
        log(`${battleId}: delivered -> ${status}`);
        if (status.startsWith("OK") || status.includes("no pending battle")) this.unsent.delete(battleId);
      } catch (e) {
        log(`${battleId}: delivery failed, will retry: ${(e as Error).message}`);
        this.options.tuner!.close();
        return;
      }
    }
  }

  private async ensureTuner(resend: boolean): Promise<boolean> {
    const tuner = this.options.tuner;
    if (!tuner) return false;
    try {
      if (!tuner.connected) {
        await tuner.connect();
        log(`tuner connected: ${tuner.app || "?"}; ${tuner.states.length} Lua states`);
        resend = true;
      }
      if (resend) log(`pending battles: ${await resendPending(tuner)}`);
      return true;
    } catch (e) {
      if (resend) log(`tuner unavailable: ${(e as Error).message}`);
      tuner.close();
      return false;
    }
  }
}

function log(text: string): void {
  console.log(`${new Date().toLocaleTimeString()} ${text}`);
}
