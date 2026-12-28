// Runs the real SHOGUN mod scripts inside fengari (a Lua VM in JS) on top of
// the fake Civ VI API in fakeciv.lua.

import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { lua, lauxlib, lualib, to_luastring } = require("fengari");

const here = dirname(fileURLToPath(import.meta.url));
const modDir = join(here, "..", "..", "mod", "Shogun");

export class LuaGame {
  private L = lauxlib.luaL_newstate();

  constructor() {
    lualib.luaL_openlibs(this.L);
    const files: Record<string, string> = {};
    for (const sub of ["Scripts", "UI"]) {
      for (const f of readdirSync(join(modDir, sub)).filter((f) => f.endsWith(".lua"))) {
        files[f.replace(/\.lua$/, "")] = readFileSync(join(modDir, sub, f), "utf8");
      }
    }
    lua.lua_newtable(this.L);
    for (const [name, source] of Object.entries(files)) {
      lua.lua_pushstring(this.L, to_luastring(source));
      lua.lua_setfield(this.L, -2, to_luastring(name));
    }
    lua.lua_setglobal(this.L, to_luastring("MOD_FILES"));
    this.exec(readFileSync(join(here, "fakeciv.lua"), "utf8"));
  }

  /** Runs a chunk; returns its first result converted with tostring (or undefined for nil). */
  exec(code: string): string | undefined {
    const status = lauxlib.luaL_dostring(this.L, to_luastring(code));
    if (status !== 0) {
      const err = lua.lua_tojsstring(this.L, -1);
      lua.lua_settop(this.L, 0);
      throw new Error(`Lua error: ${err}`);
    }
    const top = lua.lua_gettop(this.L);
    const value = top > 0 && !lua.lua_isnil(this.L, 1) ? lauxlib.luaL_tolstring(this.L, 1) && lua.lua_tojsstring(this.L, -1) : undefined;
    lua.lua_settop(this.L, 0);
    return value;
  }

  /** Lines printed by the mod since the last call. */
  takeOutput(): string[] {
    const n = Number(this.exec("return #OUT"));
    const lines: string[] = [];
    for (let i = 1; i <= n; i++) lines.push(this.exec(`return OUT[${i}]`)!);
    this.exec("OUT = {}");
    return lines;
  }
}
