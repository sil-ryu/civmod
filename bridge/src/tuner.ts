// Bridge -> Civ VI channel: the FireTuner debug socket (enable with
// `EnableTuner 1` in AppOptions.txt). The game listens on TCP 4318 and
// accepts one client at a time.
//
// Framing: [uint32 LE payload length][int32 LE tag][payload, NUL-terminated]
//   tag 4 handshake: "APP:" (identity), "LSQ:" (list Lua states)
//   tag 3 command:   "CMD:<stateIndex>:<lua code>"
// Replies: print() output arrives as "O<text>", errors as "ERR:<text>".
// Replies are not correlated with requests, so each command ends with a
// sentinel print and we collect output until it arrives.

import { Socket, connect } from "node:net";

export const TAG_COMMAND = 3;
export const TAG_HANDSHAKE = 4;
const SENTINEL = "__SHOGUN_DONE__";

export interface LuaState {
  index: number;
  name: string;
}

export function encodeFrame(tag: number, payload: string): Buffer {
  const body = Buffer.concat([Buffer.from(payload, "utf8"), Buffer.from([0])]);
  const header = Buffer.alloc(8);
  header.writeUInt32LE(body.length, 0);
  header.writeInt32LE(tag, 4);
  return Buffer.concat([header, body]);
}

/** Splits a byte stream into frames; returns decoded frames and leftover bytes. */
export function decodeFrames(buffer: Buffer): { frames: { tag: number; payload: string }[]; rest: Buffer } {
  const frames: { tag: number; payload: string }[] = [];
  let offset = 0;
  while (buffer.length - offset >= 8) {
    const length = buffer.readUInt32LE(offset);
    const tag = buffer.readInt32LE(offset + 4);
    if (buffer.length - offset - 8 < length) break;
    const payload = buffer
      .subarray(offset + 8, offset + 8 + length)
      .toString("utf8")
      .replace(/\0+$/, "");
    frames.push({ tag, payload });
    offset += 8 + length;
  }
  return { frames, rest: buffer.subarray(offset) };
}

/** LSQ reply: NUL-separated "index, name" pairs. */
export function parseStates(payload: string): LuaState[] {
  const fields = payload.replace(/^LSQ:/, "").split("\0").map((s) => s.trim()).filter((s) => s.length > 0);
  const states: LuaState[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const index = Number(fields[i]);
    if (Number.isInteger(index)) states.push({ index, name: fields[i + 1] });
  }
  return states;
}

/** Wraps text in the longest-safe Lua long bracket, so any content is a literal. */
export function luaLongString(text: string): string {
  let level = 0;
  while (text.includes("]" + "=".repeat(level) + "]")) level++;
  const eq = "=".repeat(level);
  return `[${eq}[${text}]${eq}]`;
}

export class TunerClient {
  private socket: Socket | undefined;
  private buffer: Buffer = Buffer.alloc(0);
  private waiters: ((frame: { tag: number; payload: string }) => void)[] = [];
  private queue: { tag: number; payload: string }[] = [];
  private busy: Promise<unknown> = Promise.resolve();
  states: LuaState[] = [];
  app = "";
  host: string;
  port: number;

  constructor(host = "127.0.0.1", port = 4318) {
    this.host = host;
    this.port = port;
  }

  get connected(): boolean {
    return this.socket !== undefined && !this.socket.destroyed;
  }

  async connect(timeoutMs = 3000): Promise<void> {
    this.close();
    const unreachable = (why: string) =>
      new Error(`no FireTuner at ${this.host}:${this.port} (${why}); is Civ VI running with EnableTuner 1?`);
    this.socket = await new Promise<Socket>((resolve, reject) => {
      const s = connect({ host: this.host, port: this.port });
      const timer = setTimeout(() => {
        s.destroy();
        reject(unreachable("timed out"));
      }, timeoutMs);
      s.once("connect", () => {
        clearTimeout(timer);
        resolve(s);
      });
      s.once("error", (e) => {
        clearTimeout(timer);
        reject(unreachable(e.message));
      });
    });
    this.socket.on("data", (data) => this.onData(data));
    this.socket.on("error", () => this.close());
    this.socket.on("close", () => (this.socket = undefined));

    await this.drain(300);
    this.send(TAG_HANDSHAKE, "APP:");
    this.app = (await this.next(5000))?.payload ?? "";
    this.send(TAG_HANDSHAKE, "LSQ:");
    this.states = parseStates((await this.next(5000))?.payload ?? "");
  }

  close(): void {
    this.socket?.destroy();
    this.socket = undefined;
    this.buffer = Buffer.alloc(0);
    this.queue = [];
  }

  findState(...names: string[]): LuaState | undefined {
    for (const name of names) {
      const hit = this.states.find((s) => s.name.toLowerCase().includes(name.toLowerCase()));
      if (hit) return hit;
    }
    return undefined;
  }

  /** Runs Lua in a state; returns its printed output lines. Calls are serialized. */
  execute(state: LuaState, code: string, timeoutMs = 5000): Promise<string[]> {
    const run = this.busy.then(() => this.executeNow(state, code, timeoutMs));
    this.busy = run.catch(() => undefined);
    return run;
  }

  private async executeNow(state: LuaState, code: string, timeoutMs: number): Promise<string[]> {
    if (!this.connected) throw new Error("tuner not connected");
    await this.drain(0);
    this.send(TAG_COMMAND, `CMD:${state.index}:${code}\nprint("${SENTINEL}")`);
    const lines: string[] = [];
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const frame = await this.next(deadline - Date.now());
      if (!frame) throw new Error(`tuner timeout; output so far: ${lines.join(" / ")}`);
      if (frame.payload.startsWith("ERR:")) throw new Error(`Lua error: ${frame.payload.slice(4)}`);
      const text = frame.payload.startsWith("O") ? frame.payload.slice(1) : frame.payload;
      for (const line of text.split("\n").map((l) => l.replace(/^\0+/, "").trim())) {
        if (line === SENTINEL) return lines;
        if (line) lines.push(line);
      }
    }
  }

  private send(tag: number, payload: string): void {
    this.socket?.write(encodeFrame(tag, payload));
  }

  private onData(data: Buffer): void {
    const { frames, rest } = decodeFrames(Buffer.concat([this.buffer, data]));
    this.buffer = rest;
    for (const frame of frames) {
      const waiter = this.waiters.shift();
      if (waiter) waiter(frame);
      else this.queue.push(frame);
    }
  }

  private next(timeoutMs: number): Promise<{ tag: number; payload: string } | undefined> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    if (timeoutMs <= 0) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const waiter = (frame: { tag: number; payload: string }) => {
        clearTimeout(timer);
        resolve(frame);
      };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        resolve(undefined);
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  /** Discards unsolicited output (log spam from other states). */
  private async drain(quietMs: number): Promise<void> {
    this.queue = [];
    if (quietMs > 0) while (await this.next(quietMs));
  }
}
