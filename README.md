# Project SHOGUN

Civilization VI is the campaign: hexes, cities, economy, technology, eras, diplomacy.
SHOGUN turns each land combat unit into an **army of persistent formations**, and
fights battles between them in a separate **real-time battle program**. Casualties,
experience, morale and commanders carry back to the campaign.

Civ VI mods cannot render 3D battles or run real-time simulations (Lua sandbox,
no gameplay DLL source), so the battle runs outside the game and a bridge
connects the two:

```
Civ VI + SHOGUN mod ── Lua.log (SHOGUN|REQ lines) ──► bridge ──► battle program
        ▲                                               │        (auto-resolver today,
        └──────── FireTuner socket :4318 ◄──────────────┘         3D engine later)
```

## Layout

| Path | What |
|---|---|
| `mod/Shogun/` | The Civ VI mod (Lua). Requires Gathering Storm. |
| `mod/Shogun/Scripts/Shogun_Army.lua` | Persistent armies: formations, soldiers, commander, stored on the Civ unit and saved with the game. |
| `mod/Shogun/Scripts/Shogun_Gameplay.lua` | Battle lifecycle: Engage → request → pending → validated, exactly-once result. |
| `mod/Shogun/UI/UnitPanel_Shogun.lua` | The **Engage** button on the unit panel. |
| `bridge/src/contract.ts` | The battle contract (BattleRequest / BattleResult) and its validation. |
| `bridge/src/autoresolve.ts` | Deterministic stand-in battle program. |
| `bridge/src/bridge.ts` | Log watcher → battle program → tuner delivery loop. |
| `bridge/test/` | Tests, including the real mod Lua running against a fake Civ API. |

## Rules the code enforces

- **One Civ unit = one army marker.** A standard unit fields 1 formation, a corps 2, an army 3.
- **Formations keep their identity.** Stable ids (`A-`, `F-`, `C-`, `B-`) come from a counter saved with the game.
- **No soldier is created or destroyed by accident.** For each formation, survivors + killed equals the soldiers it brought. The bridge and the mod both check this, and a result that fails changes nothing.
- **Results apply exactly once.** Re-sending a result is harmless, and pending battles survive save/load and bridge restarts.
- **Civ HP mirrors the roster.** After a battle, Civ damage is set from survivors. Civ healing adds untrained replacements, which dilute experience. Vanilla combat removes soldiers.
- **Battles are reproducible.** Every request carries a seed derived from the battle id, turn and hex.

## Setup

Requires Node 24+ and Civ VI with Gathering Storm.

```powershell
npm install
npm test                                   # 14 tests, no game needed
npm run install-mod -- -EnableTuner        # copy the mod, turn on FireTuner (game closed)
```

Then:

1. Start Civ VI. Under **Additional Content**, enable *Project SHOGUN* and start a game.
2. Run `npm run probe`. It should list the Lua states and report `SHOGUN mod loaded: true`.
3. Run `npm run bridge` and leave it running.
4. In the game, move a land unit next to an enemy army you are at war with, then click **Engage**.
   The bridge writes `battles/B-n.request.json`, fights the battle and sends the result back.
   You'll see the casualties float over both units.

To plug in a different battle program:

```powershell
node bridge/src/cli.ts watch --resolver "path\to\battle.exe"   # called as: <exe> <request.json> <result.json>
```

## Status

The FireTuner protocol was confirmed against a working Civ VI client
([lmwilki/civ6-mcp](https://github.com/lmwilki/civ6-mcp)), and the full loop runs in
tests against a fake Civ API. **Nothing has run inside the real game yet.** The first
in-game check is `npm run probe`.

Known prototype limits:
- Engage picks the first adjacent enemy army; there is no target picker yet.
- Only humans use Engage. AI armies fight with vanilla combat, and their rosters follow their HP.
- Until a battle resolves, its armies can still be hit by vanilla attacks. The mod never brings back soldiers lost that way.
- If `IsRiverCrossingToPlot` is missing from the game's API, river crossings fall back to "both hexes touch a river".
