import { listProfileFiles, loadGt7Modules, loadProfile, parseArgs } from "./lib/loader.mjs";
import { analyzeTrackKinematics } from "./lib/physics.mjs";

const args = parseArgs();
const query = args.profile || args._[0] || "all";
const detail = Boolean(args.detail);

const { controller, residualMlp, types } = loadGt7Modules();
const { Gt7HybridController } = controller;
const { ResidualMlp } = residualMlp;
const { DEFAULT_AUTOPILOT_CONFIG } = types;

const files =
  query === "all"
    ? listProfileFiles().map((f) => f.path)
    : [loadProfile(query).path];

if (files.length === 0) {
  console.error("No profiles found.");
  process.exit(1);
}

console.log("=== GT7 TRACK PROFILE KINEMATIC FINGERPRINT ===");
for (const filePath of files) {
  const { profile } = loadProfile(filePath);
  const kin = analyzeTrackKinematics(profile);
  const ctrl = new Gt7HybridController(
    profile,
    DEFAULT_AUTOPILOT_CONFIG,
    [],
    ResidualMlp.createZero()
  );
  const san = ctrl.getSanitizedSteerStats();
  const lf = ctrl.getLooseSurfaceFactor();

  console.log(
    `${profile.name.padEnd(14)} car:${String(profile.carCode).padEnd(5)} ` +
      `len:${profile.totalLengthM.toFixed(0).padStart(5)}m ` +
      `lf:${lf.toFixed(2)} ` +
      `cYC:${kin.cYC.toFixed(3)} ` +
      `m|dB|:${kin.meanAbsDBeta.toFixed(3)} ` +
      `p90|dB|:${kin.p90AbsDBeta.toFixed(3)} ` +
      `max|B|:${kin.maxBetaRefDeg.toFixed(1).padStart(4)}d ` +
      `latG:${kin.p90LatG.toFixed(2)} ` +
      `brkG:${kin.p75BrkG.toFixed(2)} ` +
      `san:${String(san.modifiedPoints).padStart(3)} ` +
      `ceil:${ctrl.getProactiveCeilingZoneCount()} ` +
      `brkDec:${ctrl.getMaxBrakeDecelMps2().toFixed(1)} ` +
      `dY:${kin.elevationSpanM.toFixed(1)}m`
  );

  if (detail) {
    console.log(
      `  Start gate: ${ctrl.getEffectiveStartS().toFixed(1)}m | Finish gate: ${ctrl.getEffectiveFinishS().toFixed(1)}m | Fitted kYaw: ${san.fittedYawSteerGain.toFixed(2)}`
    );
    console.log(`  Crests/jumps (aVert < -4 m/s^2): ${kin.crests.length}`);
    for (const c of kin.crests.slice(0, 15)) {
      console.log(
        `    s=${c.sStart.toFixed(0)}-${c.sEnd.toFixed(0)}m (peak ${c.sPeak.toFixed(0)}m): aVert=${c.minAVert.toFixed(1)} m/s^2 (${(c.minAVert / 9.81).toFixed(2)}G) @ ${c.vKmh.toFixed(0)} km/h`
      );
    }
    const peaks = [];
    const pts = profile.points;
    for (let s = 0; s < profile.totalLengthM; s += 100) {
      const i0 = Math.floor(s / Math.max(0.1, profile.sampleStepM));
      const i1 = Math.min(pts.length - 1, Math.floor((s + 100) / Math.max(0.1, profile.sampleStepM)));
      let pk = 0;
      let pkS = s;
      for (let i = i0; i <= i1; i += 1) {
        if (Math.abs(kin.betaRef[i]) > Math.abs(pk)) {
          pk = kin.betaRef[i];
          pkS = pts[i].s;
        }
      }
      if (Math.abs(pk) * (180 / Math.PI) >= 7.0) {
        peaks.push(`s=${pkS.toFixed(0)}m:${((pk * 180) / Math.PI).toFixed(1)}d`);
      }
    }
    if (peaks.length > 0) {
      console.log(`  Major drift peaks (|betaRef|>=7d): ${peaks.join(", ")}`);
    }
  }
}
