# Copies the SHOGUN mod into Civ VI's Mods folder and, with -EnableTuner,
# turns on the FireTuner socket the bridge uses. Run with Civ VI closed.
param(
    [switch]$EnableTuner
)
$ErrorActionPreference = "Stop"

$source = Join-Path $PSScriptRoot "..\mod\Shogun" | Resolve-Path
$documents = [Environment]::GetFolderPath("MyDocuments")
$modsRoot = @(
    (Join-Path $documents "My Games\Sid Meier's Civilization VI (Epic)\Mods"),
    (Join-Path $documents "My Games\Sid Meier's Civilization VI\Mods")
) | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $modsRoot) { throw "Civ VI Mods folder not found under $documents\My Games. Launch the game once first." }

$target = Join-Path $modsRoot "Shogun"
# /MIR keeps the installed copy identical to the repo (only inside Mods\Shogun).
robocopy $source $target /MIR /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy failed with code $LASTEXITCODE" }
Write-Host "Installed mod to $target"

if ($EnableTuner) {
    $optionsRoot = Join-Path $env:LOCALAPPDATA "Firaxis Games"
    $options = @(
        (Join-Path $optionsRoot "Sid Meier's Civilization VI (Epic)\AppOptions.txt"),
        (Join-Path $optionsRoot "Sid Meier's Civilization VI\AppOptions.txt")
    ) | Where-Object { Test-Path $_ } | Select-Object -First 1
    if (-not $options) { throw "AppOptions.txt not found under $optionsRoot" }
    $text = Get-Content $options -Raw
    if ($text -match "(?m)^EnableTuner 1") {
        Write-Host "FireTuner already enabled in $options"
    } else {
        Copy-Item $options "$options.bak" -Force
        ($text -replace "(?m)^EnableTuner 0", "EnableTuner 1") | Set-Content $options -NoNewline
        Write-Host "Enabled FireTuner in $options (backup: AppOptions.txt.bak)"
    }
}
