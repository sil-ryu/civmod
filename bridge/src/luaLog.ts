// Civ VI -> bridge channel. The mod prints protocol lines to Lua.log:
//   <Context>: SHOGUN|REQ|<battleId>|<index>|<count>|<json chunk>
//   <Context>: SHOGUN|ACK|<battleId>|<OK|ERR>|<detail>
//   <Context>: SHOGUN|READY|<contractVersion>
//   <Context>: SHOGUN|WARN|<text>
// Civ rewrites Lua.log on every launch, so the tailer restarts from the top
// when the file shrinks.

import { open, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";

export type ShogunMessage =
  | { kind: "REQ"; battleId: string; index: number; count: number; chunk: string }
  | { kind: "ACK"; battleId: string; status: string; detail: string }
  | { kind: "READY"; version: number }
  | { kind: "WARN"; text: string };

export function parseLine(line: string): ShogunMessage | undefined {
  const at = line.indexOf("SHOGUN|");
  if (at < 0) return undefined;
  const parts = line.slice(at).replace(/\r$/, "").split("|");
  switch (parts[1]) {
    case "REQ": {
      const index = Number(parts[3]);
      const count = Number(parts[4]);
      if (!parts[2] || !Number.isInteger(index) || !Number.isInteger(count)) return undefined;
      // The JSON chunk may itself contain '|'.
      return { kind: "REQ", battleId: parts[2], index, count, chunk: parts.slice(5).join("|") };
    }
    case "ACK":
      return { kind: "ACK", battleId: parts[2], status: parts[3], detail: parts.slice(4).join("|") };
    case "READY":
      return { kind: "READY", version: Number(parts[2]) };
    case "WARN":
      return { kind: "WARN", text: parts.slice(2).join("|") };
  }
  return undefined;
}

/** Reassembles chunked payloads; returns the full text once every chunk has arrived. */
export class ChunkAssembler {
  private boxes = new Map<string, { count: number; parts: (string | undefined)[]; received: number }>();

  add(id: string, index: number, count: number, chunk: string): string | undefined {
    let box = this.boxes.get(id);
    if (!box || box.count !== count) {
      box = { count, parts: new Array(count), received: 0 };
      this.boxes.set(id, box);
    }
    if (index < 1 || index > count) return undefined;
    if (box.parts[index - 1] === undefined) {
      box.parts[index - 1] = chunk;
      box.received++;
    }
    if (box.received < count) return undefined;
    this.boxes.delete(id);
    return box.parts.join("");
  }
}

export function defaultLogPath(): string {
  const base = join(process.env.LOCALAPPDATA ?? "", "Firaxis Games");
  const candidates = [
    join(base, "Sid Meier's Civilization VI (Epic)", "Logs", "Lua.log"),
    join(base, "Sid Meier's Civilization VI", "Logs", "Lua.log"),
  ];
  return candidates.find((p) => existsSync(p)) ?? candidates[0];
}

/** Polls a log file and calls onLine for every complete new line. */
export class LogTailer {
  private position = 0;
  private partial = "";
  private timer: NodeJS.Timeout | undefined;
  private path: string;
  private onLine: (line: string) => void;

  constructor(path: string, onLine: (line: string) => void) {
    this.path = path;
    this.onLine = onLine;
  }

  async start(fromStart: boolean, intervalMs = 250): Promise<void> {
    if (!fromStart && existsSync(this.path)) this.position = (await stat(this.path)).size;
    const tick = async () => {
      try {
        await this.poll();
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error(`[log] ${(e as Error).message}`);
      }
      this.timer = setTimeout(tick, intervalMs);
    };
    await tick();
  }

  stop(): void {
    clearTimeout(this.timer);
  }

  async poll(): Promise<void> {
    const { size } = await stat(this.path);
    if (size < this.position) {
      // New game session: Civ recreated the log.
      this.position = 0;
      this.partial = "";
    }
    if (size === this.position) return;
    const file = await open(this.path, "r");
    try {
      const buffer = Buffer.alloc(size - this.position);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, this.position);
      this.position += bytesRead;
      const lines = (this.partial + buffer.subarray(0, bytesRead).toString("utf8")).split("\n");
      this.partial = lines.pop() ?? "";
      for (const line of lines) this.onLine(line.replace(/\r$/, ""));
    } finally {
      await file.close();
    }
  }
}
