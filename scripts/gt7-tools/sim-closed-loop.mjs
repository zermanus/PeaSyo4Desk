import { loadGt7Modules, loadProfile, parseArgs } from "./lib/loader.mjs";
import {
  analyzeTrackKinematics,
  DIRT_STRESS_SCENARIOS,
  runClosedLoopSim,
  TARMAC_STRESS_SCENARIOS,
} from "./lib/physics.mjs";

const args = parseArgs();
const query = args.profile || args._[0] || "s5";
const surface = args.surface || "auto";
const stress = Boolean(args.stress);
const showTrace = Boolean(args.trace);

const { controller, residualMlp, types } = loadGt7Modules();
const { Gt7HybridController } = controller;
const { ResidualMlp } = residualMlp;
const { DEFAULT_AUTOPILOT_CONFIG } = types;

const { path: profilePath, profile } = loadProfile(query);
const kin = analyzeTrackKinematics(profile);
const probeCtrl = new Gt7HybridController(
  profile,
  DEFAULT_AUTOPILOT_CONFIG,
  [],
  ResidualMlp.createZero()
);
const lf = probeCtrl.getLooseSurfaceFactor();
const resolvedSurface =
  surface === "auto" ? (lf >= 0.35 ? "dirt" : "tarmac") : surface;

console.log(
  `Profile: ${profile.name} (${profilePath})\n` +
    `Surface: ${resolvedSurface} (looseSurfaceFactor=${lf.toFixed(2)}, len=${profile.totalLengthM.toFixed(0)}m, start=${probeCtrl.getEffectiveStartS().toFixed(1)}m, finish=${probeCtrl.getEffectiveFinishS().toFixed(1)}m)`
);

const baseOpts = {
  surface: resolvedSurface,
  kinematics: kin,
  gripScale: args.grip !== undefined ? Number(args.grip) : undefined,
  latencyMs: args.latency !== undefined ? Number(args.latency) : undefined,
  noise: args.noise !== undefined ? Number(args.noise) : undefined,
  tauSteer: args.tau !== undefined ? Number(args.tau) : undefined,
  wScaleMult: args["w-scale"] !== undefined ? Number(args["w-scale"]) : undefined,
  initEy: args["init-ey"] !== undefined ? Number(args["init-ey"]) : undefined,
  invertSteering: Boolean(args.invert),
};

function makeCfg() {
  return {
    ...DEFAULT_AUTOPILOT_CONFIG,
    invertSteering: Boolean(args.invert),
    speedScale: args["speed-scale"] !== undefined ? Number(args["speed-scale"]) : 1.0,
  };
}

if (stress) {
  const list =
    resolvedSurface === "dirt" ? DIRT_STRESS_SCENARIOS : TARMAC_STRESS_SCENARIOS;
  let passed = 0;
  console.log(`\n=== ${resolvedSurface.toUpperCase()} STRESS SUITE (${list.length} scenarios) ===`);
  for (const [name, overrides] of list) {
    const ctrl = new Gt7HybridController(
      profile,
      makeCfg(),
      [],
      ResidualMlp.createZero()
    );
    const res = runClosedLoopSim(profile, ctrl, { ...baseOpts, ...overrides });
    if (res.ok) passed += 1;
    console.log(
      `${name.padEnd(30)} ${res.ok ? "PASS" : "FAIL"} ` +
        `lap=${(res.lapSec !== null ? `${res.lapSec.toFixed(2)}s` : "---").padEnd(7)} ` +
        `maxEy=${res.maxAbsEy.toFixed(2).padEnd(5)}@${res.worstS.toFixed(0).padEnd(4)} ` +
        `rms=${res.rmsEy.toFixed(2)} ` +
        `slp=${res.maxSlipDeg.toFixed(1).padEnd(4)}d ` +
        `dSt=${res.rmsDSt.toFixed(3)} sat=${res.satPct.toFixed(1)}% ` +
        `${res.failReason || ""}`
    );
  }
  console.log(`\nSCORE: ${passed}/${list.length}`);
  process.exit(passed === list.length ? 0 : 1);
}

const ctrl = new Gt7HybridController(
  profile,
  makeCfg(),
  [],
  ResidualMlp.createZero()
);
const res = runClosedLoopSim(profile, ctrl, {
  ...baseOpts,
  recordTrace: showTrace,
  traceEvery: args.every !== undefined ? Number(args.every) : 15,
});

console.log("\n=== RESULT ===");
console.log({
  ok: res.ok,
  surface: res.surface,
  lapSec: res.lapSec !== null ? Number(res.lapSec.toFixed(2)) : null,
  maxS: Number(res.maxS.toFixed(1)),
  maxAbsEy: Number(res.maxAbsEy.toFixed(2)),
  worstS: Number(res.worstS.toFixed(1)),
  rmsEy: Number(res.rmsEy.toFixed(2)),
  maxSlipDeg: Number(res.maxSlipDeg.toFixed(1)),
  rmsDSt: Number(res.rmsDSt.toFixed(3)),
  satPct: Number(res.satPct.toFixed(1)),
  guards: res.guards,
  failReason: res.failReason,
});

if (showTrace) {
  console.log("\n=== TRACE ===");
  for (const t of res.trace) {
    console.log(
      `s=${t.s.toFixed(0).padEnd(5)} v=${t.vKmh.toFixed(0)}/${t.vRefKmh.toFixed(0)} ` +
        `ey=${t.ey.toFixed(2).padEnd(6)} ep=${t.epDeg.toFixed(1).padEnd(6)} ` +
        `w=${t.wRot.toFixed(2)}/${(t.wTgt ?? 0).toFixed(2)} slp=${t.slipDeg.toFixed(1).padEnd(5)}d ` +
        `st=${t.st.toFixed(2).padEnd(6)} r2=${String(t.r2).padEnd(3)} l2=${String(t.l2).padEnd(3)} g=${t.g} ${t.grd}`
    );
  }
}

process.exit(res.ok ? 0 : 1);
