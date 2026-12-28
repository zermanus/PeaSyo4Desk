# GT7 Autopilot Diagnostic & Physics Simulation Toolkit

Reusable zero-dependency Node ESM scripts (uses the repo's existing `typescript` devDependency to load `main/gt7/*.ts` in memory — no build step required).

Default data directory is auto-resolved from `%APPDATA%\peasyo4desk\gt7-autopilot` (Windows) or platform equivalent. Override with `GT7_AUTOPILOT_DIR`.

## Tools

| Script | Purpose |
| --- | --- |
| `inspect-log.mjs` | Summarize all attempts in a GT7 log and inspect frame-by-frame `[drive]` telemetry vs Demo |
| `analyze-profile.mjs` | Fingerprint one or all saved `TrackProfile` JSONs (surface factor, drift peaks, crests/jumps, sanitizer stats) |
| `sysid.mjs` | Fit lateral force, steering actuator, and yaw ODE parameters from real PS5 logs |
| `sim-closed-loop.mjs` | Run the real `Gt7HybridController` at 60Hz in calibrated dirt or tarmac physics sim (`--stress` for perturbation matrix) |
| `verify-suite.mjs` | One-command regression suite (surface detection, symmetry, sanitizer, bog downshift, takeover detection, S-5 torture test, tarmac regressions) |

## Quick Examples

```bash
# Run full verification & regression suite
node scripts/gt7-tools/verify-suite.mjs

# Fingerprint all saved track profiles
node scripts/gt7-tools/analyze-profile.mjs --profile all

# Detailed profile report (crests/jumps & drift peaks)
node scripts/gt7-tools/analyze-profile.mjs --profile s5 --detail

# Inspect latest log summary
node scripts/gt7-tools/inspect-log.mjs

# Inspect Attempt #1 between s=180..450m alongside Demo reference
node scripts/gt7-tools/inspect-log.mjs --attempt 1 --profile s5 --s-min 180 --s-max 450

# System-identify vehicle dynamics from S-5 telemetry log
node scripts/gt7-tools/sysid.mjs --profile s5 --max-s 580

# Run S-5 60Hz closed-loop dirt simulation (single run or 18-case stress test)
node scripts/gt7-tools/sim-closed-loop.mjs --profile s5
node scripts/gt7-tools/sim-closed-loop.mjs --profile s5 --stress
```
