import fs from "node:fs";
import { findLogPath, findProfilePath, listProfileFiles, loadGt7Modules, loadProfile } from "./lib/loader.mjs";
import { DIRT_STRESS_SCENARIOS, runDirtSim, runTarmacSim } from "./lib/physics.mjs";

const { controller, residualMlp, trajectory, types } = loadGt7Modules();
const { Gt7HybridController } = controller;
const { OnlineGoldOptimizer, ResidualMlp } = residualMlp;
const { DEFAULT_AUTOPILOT_CONFIG } = types;

let failures = 0;
function assert(cond, msg) {
  if (cond) {
    console.log(`  [PASS] ${msg}`);
  } else {
    console.error(`  [FAIL] ${msg}`);
    failures += 1;
  }
}

function makeDummyFrame(profile, s, overrides = {}) {
  const stepM = Math.max(0.1, profile.sampleStepM || 0.5);
  const idx = Math.max(0, Math.min(profile.points.length - 1, Math.round(s / stepM)));
  const p = profile.points[idx];
  const heading = Math.atan2(p.tx, p.tz);
  return {
    receivedAtMs: 1000,
    packetLength: 316,
    packetFormat: "B",
    xorKeyHex: "0xDEADBEEF",
    packageId: 100,
    carCode: profile.carCode,
    posX: p.x,
    posY: p.y,
    posZ: p.z,
    velX: p.vRef * p.tx,
    velY: 0,
    velZ: p.vRef * p.tz,
    rotX: 0,
    rotY: 0,
    rotZ: 0,
    rotW: 1,
    angVelX: 0,
    angVelY: p.yawRateRef,
    angVelZ: 0,
    bodyHeight: 0.2,
    rpm: 5200,
    minAlertRpm: 7000,
    maxAlertRpm: 7800,
    speedMps: p.vRef,
    lapCount: 0,
    totalLaps: 1,
    bestLapTimeMs: -1,
    lastLapTimeMs: -1,
    timeOfDayMs: 0,
    currentGear: p.gearRef || 3,
    suggestedGear: p.gearRef || 3,
    throttle: 0.8,
    brake: 0,
    throttleRaw: 204,
    brakeRaw: 0,
    wheelRps: [0, 0, 0, 0],
    wheelRadius: [0.33, 0.33, 0.33, 0.33],
    wheelSpeedMps: [p.vRef, p.vRef, p.vRef, p.vRef],
    wheelSlipFront: 0,
    wheelSlipRear: 0.04,
    flags: {
      raw: 0x0019,
      inRace: true,
      paused: false,
      loading: false,
      inGear: true,
      hasTurbo: true,
      revLimiter: false,
      handbrake: false,
      lightsOn: false,
      asmActive: false,
      tcsActive: false,
    },
    planarSpeedMps: p.vRef,
    headingRad: heading,
    bodySlipRad: 0.12,
    wheelRotation: p.steerRef,
    steeringAngularVelocity: 0,
    ...overrides,
  };
}

console.log("=== 1. LOOSE-SURFACE DETECTOR INVARIANTS ===");
const allProfiles = listProfileFiles();
let tarmacChecked = 0;
let hasS5 = false;
for (const entry of allProfiles) {
  const { profile } = loadProfile(entry.path);
  const ctrl = new Gt7HybridController(profile, DEFAULT_AUTOPILOT_CONFIG, [], ResidualMlp.createZero());
  const lf = ctrl.getLooseSurfaceFactor();
  const fa = ctrl.getFormulaAeroFactor();
  if (profile.name.toLowerCase().includes("s5")) {
    hasS5 = true;
    assert(lf >= 0.9, `S-5 dirt detected: looseSurfaceFactor=${lf.toFixed(3)} >= 0.90`);
    assert(fa === 0, `S-5 formulaAeroFactor=${fa} === 0`);
    assert(ctrl.getSanitizedSteerStats().modifiedPoints === 0, `S-5 sanitizer preserves rally catches (modifiedPoints=0)`);
    assert(ctrl.getProactiveCeilingZoneCount() === 0, `S-5 proactiveCeilingZones=0`);
  } else if (profile.name.toLowerCase().includes("s7")) {
    tarmacChecked += 1;
    assert(lf === 0, `${profile.name} tarmac/wet strict zero: looseSurfaceFactor=${lf}`);
    assert(fa >= 0.9, `${profile.name} formula aero detected: formulaAeroFactor=${fa.toFixed(3)} >= 0.90`);
  } else {
    tarmacChecked += 1;
    assert(lf === 0, `${profile.name} tarmac/wet strict zero: looseSurfaceFactor=${lf}`);
    assert(fa === 0, `${profile.name} non-formula strict zero: formulaAeroFactor=${fa}`);
  }
}
assert(tarmacChecked > 0, `Checked ${tarmacChecked} tarmac/wet profiles`);

console.log("\n=== 2. INVERT STEERING SYMMETRY ===");
for (const q of ["s4", "s5", "s6", "s7"]) {
  if (!findProfilePath(q)) continue;
  const { profile } = loadProfile(q);
  const sTest = q === "s5" ? 260 : 1200;
  const cNorm = new Gt7HybridController(profile, { ...DEFAULT_AUTOPILOT_CONFIG, invertSteering: false }, [], ResidualMlp.createZero());
  const cInv = new Gt7HybridController(profile, { ...DEFAULT_AUTOPILOT_CONFIG, invertSteering: true }, [], ResidualMlp.createZero());
  const f = makeDummyFrame(profile, sTest, { bodySlipRad: q === "s5" ? 0.22 : 0.02, wheelRotation: 0.45 });
  const r1 = cNorm.step(f);
  const r2 = cInv.step(f);
  const diff = Math.abs(r1.debug.steerCmd + r2.debug.steerCmd);
  assert(diff < 1e-6, `${q.toUpperCase()} invertSteering symmetry diff=${diff.toExponential(2)} (st=${r1.debug.steerCmd.toFixed(3)} vs ${r2.debug.steerCmd.toFixed(3)})`);
}

console.log("\n=== 3. SANITIZER & PROACTIVE CEILING ZONE INVARIANTS ===");
if (findProfilePath("s1")) {
  const { profile } = loadProfile("s1");
  const c = new Gt7HybridController(profile, DEFAULT_AUTOPILOT_CONFIG, [], ResidualMlp.createZero());
  assert(c.getProactiveCeilingZoneCount() === 3, `S-1 proactiveCeilingZones=${c.getProactiveCeilingZoneCount()} === 3`);
}
if (findProfilePath("s4")) {
  const { profile } = loadProfile("s4");
  const c = new Gt7HybridController(profile, DEFAULT_AUTOPILOT_CONFIG, [], ResidualMlp.createZero());
  assert(c.getProactiveCeilingZoneCount() === 0, `S-4 proactiveCeilingZones=${c.getProactiveCeilingZoneCount()} === 0`);
  // Verify S-4 has minimal sanitizer modifications (vs IA-10's 300+ dip fixes)
  // and no steady-state high-speed inflation beyond local steering envelope.
  const sanStats = c.getSanitizedSteerStats();
  assert(
    sanStats.modifiedPoints <= 60,
    `S-4 sanitizer minimal dip fixes (${sanStats.modifiedPoints} <= 60 pts)`
  );
  const san = c.sanitizedSteerRef;
  const pts = profile.points;
  const stepM = Math.max(0.1, profile.sampleStepM);
  let maxEnvExcess = 0;
  for (let i = 0; i < pts.length; i += 1) {
    const p = pts[i];
    if (p.vRef > 45 && Math.abs(p.steerRef) > 0.2) {
      const lookIdx = Math.min(pts.length - 1, i + Math.round((p.vRef * 0.14) / stepM));
      const localMax = Math.max(
        Math.abs(p.steerRef),
        Math.abs(pts[lookIdx].steerRef)
      );
      const excess = Math.abs(san[i]) - localMax;
      if (excess > maxEnvExcess) maxEnvExcess = excess;
    }
  }
  assert(
    maxEnvExcess < 0.05,
    `S-4 high-speed sanitizedSteerRef stays within Demo envelope (maxExcess=${maxEnvExcess.toFixed(3)} rad)`
  );
}
if (findProfilePath("ia10")) {
  const { profile } = loadProfile("ia10");
  const c = new Gt7HybridController(profile, DEFAULT_AUTOPILOT_CONFIG, [], ResidualMlp.createZero());
  assert(c.getSanitizedSteerStats().modifiedPoints > 0, `IA-10 countersteer dip sanitized (${c.getSanitizedSteerStats().modifiedPoints} pts)`);
}
if (findProfilePath("s7")) {
  const { profile } = loadProfile("s7");
  const c = new Gt7HybridController(profile, DEFAULT_AUTOPILOT_CONFIG, [], ResidualMlp.createZero());
  const fa = c.getFormulaAeroFactor();
  const maxBrk = c.getMaxBrakeDecelMps2();
  let maxProLat = 0;
  for (let i = 0; i < c.proactiveLatOffsetM.length; i += 1) {
    const a = Math.abs(c.proactiveLatOffsetM[i]);
    if (a > maxProLat) maxProLat = a;
  }
  assert(fa >= 0.9, `S-7 formulaAeroFactor=${fa.toFixed(3)} >= 0.90`);
  assert(maxBrk >= 25.0, `S-7 maxBrakeDecelMps2=${maxBrk.toFixed(2)} >= 25.0`);
  assert(maxProLat === 0, `S-7 zero inside sausage curb dive (max|proLat|=${maxProLat.toFixed(3)})`);
}
if (findProfilePath("s10")) {
  const { profile } = loadProfile("s10");
  const c = new Gt7HybridController(profile, DEFAULT_AUTOPILOT_CONFIG, [], ResidualMlp.createZero());
  const rackScale = c.getRackCapScale();
  const ceilZones = c.getProactiveCeilingZoneCount();
  let maxProLat = 0;
  for (let i = 0; i < c.proactiveLatOffsetM.length; i += 1) {
    const a = Math.abs(c.proactiveLatOffsetM[i]);
    if (a > maxProLat) maxProLat = a;
  }
  assert(rackScale >= 1.40, `S-10 rackCapScale=${rackScale.toFixed(3)} >= 1.40`);
  assert(ceilZones === 0, `S-10 proactiveCeilingZones=${ceilZones} === 0`);
  assert(maxProLat === 0, `S-10 zero false wet-kerb dive (max|proLat|=${maxProLat.toFixed(3)})`);
}

console.log("\n=== 4. BOG-RECOVERY AUTO-DOWNSHIFT UNIT TEST ===");
if (hasS5) {
  const { profile } = loadProfile("s5");
  const cBog = new Gt7HybridController(profile, { ...DEFAULT_AUTOPILOT_CONFIG, autoShift: true }, [], ResidualMlp.createZero());
  const fBog = makeDummyFrame(profile, 350, {
    speedMps: 81 / 3.6,
    currentGear: 4,
    rpm: 3100,
    minAlertRpm: 7000,
    maxAlertRpm: 7800,
  });
  const rBog = cBog.step(fBog);
  assert(rBog.debug.shiftAction === "down", `S-5 gear 4 @ 81 km/h / 3100 RPM triggers bog-recovery downshift (got ${rBog.debug.shiftAction})`);
}
if (findProfilePath("s4")) {
  const { profile } = loadProfile("s4");
  const cOk = new Gt7HybridController(profile, { ...DEFAULT_AUTOPILOT_CONFIG, autoShift: true }, [], ResidualMlp.createZero());
  const fOk = makeDummyFrame(profile, 1500, {
    currentGear: 4,
    rpm: 5600,
    minAlertRpm: 7200,
    maxAlertRpm: 8000,
  });
  const rOk = cOk.step(fOk);
  assert(rOk.debug.shiftAction !== "down", `S-4 healthy gear 4 does not false-downshift (got ${rOk.debug.shiftAction})`);
}

console.log("\n=== 5. DIRT 80 KM/H AUTO-DRIVE TAKEOVER DETECTOR CHECK ===");
const logPath = findLogPath("gt7-20261228-210321");
if (logPath && fs.existsSync(logPath)) {
  const lines = fs.readFileSync(logPath, "utf8").split(/\r?\n/);
  const s5Start = lines.findIndex((l) => l.includes("license-s5"));
  let attIdx = 0;
  let hits = 0;
  let checked = 0;
  for (let i = Math.max(0, s5Start); i < lines.length; i += 1) {
    if (lines[i].includes("Attempt timer started")) {
      attIdx += 1;
      if (attIdx > 6) break;
    } else if (attIdx === 6 && lines[i].includes("[drive]")) {
      const d = JSON.parse(lines[i].slice(lines[i].indexOf("{")));
      if (d.s >= 805 && d.s <= 829) {
        checked += 1;
        const vMps = d.v / 3.6;
        const vTgtMps = d.vTgt / 3.6;
        const cmdThr = d.r2 / 255;
        const speedCapCut =
          vMps >= 19.5 &&
          vMps <= 23.2 &&
          d.tRaw < 210 &&
          cmdThr * 255 - d.tRaw > 45 &&
          vTgtMps - vMps > 7.5;
        if (cmdThr > 0.75 && d.l2 < 12 && d.bRaw < 15 && speedCapCut) {
          hits += 1;
        }
      }
    }
  }
  assert(checked > 0 && hits === checked, `S-5 Attempt #6 uphill 80 km/h takeover caught on ${hits}/${checked} frames (s=805..829m)`);
} else {
  console.log("  [SKIP] Historical log gt7-20261228-210321.log not present");
}

console.log("\n=== 6. S-5 DIRT CLOSED-LOOP NOMINAL & 18-CASE TORTURE SUITE ===");
if (hasS5) {
  const { profile } = loadProfile("s5");
  let passed = 0;
  let nomRes = null;
  for (const [name, opts] of DIRT_STRESS_SCENARIOS) {
    const c = new Gt7HybridController(profile, DEFAULT_AUTOPILOT_CONFIG, [], ResidualMlp.createZero());
    const r = runDirtSim(profile, c, opts);
    if (name.startsWith("Nominal")) nomRes = r;
    if (r.ok) passed += 1;
    console.log(
      `    ${name.padEnd(28)} ${r.ok ? "PASS" : "FAIL"} ` +
        `lap=${(r.lapSec !== null ? `${r.lapSec.toFixed(2)}s` : "---").padEnd(7)} ` +
        `maxEy=${r.maxAbsEy.toFixed(2).padEnd(5)} rms=${r.rmsEy.toFixed(2)} slp=${r.maxSlipDeg.toFixed(1)}d ${r.failReason || ""}`
    );
  }
  assert(nomRes && nomRes.ok && nomRes.lapSec <= 95.3, `S-5 nominal Gold: ${nomRes?.lapSec?.toFixed(2)}s <= 95.30s`);
  assert(nomRes && nomRes.maxAbsEy < 1.5 && nomRes.rmsEy < 0.4, `S-5 nominal tracking: maxEy=${nomRes?.maxAbsEy.toFixed(2)}m rms=${nomRes?.rmsEy.toFixed(2)}m`);
  assert(passed >= 17, `S-5 torture suite: ${passed}/${DIRT_STRESS_SCENARIOS.length} passed (>= 17 required)`);

  // 6b. S-5 real-PS5 offline replays & hairpin recovery regressions
  const loadAttemptsFromLog = (logQuery) => {
    const p = findLogPath(logQuery);
    if (!p || !fs.existsSync(p)) return null;
    const lines = fs.readFileSync(p, "utf8").split(/\r?\n/);
    let attNum = 1;
    const attPts = {};
    for (const l of lines) {
      if (l.includes("[attempt] Attempt #")) {
        attNum += 1;
        continue;
      }
      if (l.includes("[drive]")) {
        if (!attPts[attNum]) attPts[attNum] = [];
        attPts[attNum].push(JSON.parse(l.slice(l.indexOf("{"))));
      }
    }
    return attPts;
  };
  const replayStats = (ptsArr, sWarm, sCheck0, sCheck1) => {
    const cRep = new Gt7HybridController(profile, DEFAULT_AUTOPILOT_CONFIG, [], ResidualMlp.createZero());
    let t = 0;
    let checkedCnt = 0;
    let minWTgt = Infinity;
    let maxWTgt = -Infinity;
    let minSteerCmd = Infinity;
    let maxSteerCmd = -Infinity;
    for (const p of ptsArr) {
      if (p.s < sWarm || p.s > sCheck1) continue;
      t += 100;
      const sp = trajectory.sampleAtS(profile, p.s);
      const v = p.v / 3.6;
      const psi = Math.atan2(sp.tx, sp.tz) + (p.ep * Math.PI) / 180;
      const f = makeDummyFrame(profile, p.s, {
        receivedAtMs: t,
        posX: sp.x + p.ey * sp.tz,
        posY: sp.y,
        posZ: sp.z - p.ey * sp.tx,
        velX: v * Math.sin(psi),
        velZ: v * Math.cos(psi),
        angVelY: p.yaw,
        speedMps: v,
        planarSpeedMps: v,
        headingRad: psi,
        bodySlipRad: (p.slipDeg * Math.PI) / 180,
        wheelRotation: p.wRot,
        steeringAngularVelocity: p.wRate || 0,
        rpm: p.rpm,
        currentGear: p.g,
        throttle: p.tRaw / 255,
        brake: p.bRaw / 255,
        throttleRaw: p.tRaw,
        brakeRaw: p.bRaw,
        wheelSlipRear: p.slipR,
      });
      const r = cRep.step(f);
      if (p.s >= sCheck0 && p.s <= sCheck1) {
        checkedCnt += 1;
        if (r.debug.targetWheelRad < minWTgt) minWTgt = r.debug.targetWheelRad;
        if (r.debug.targetWheelRad > maxWTgt) maxWTgt = r.debug.targetWheelRad;
        if (r.debug.steerCmd < minSteerCmd) minSteerCmd = r.debug.steerCmd;
        if (r.debug.steerCmd > maxSteerCmd) maxSteerCmd = r.debug.steerCmd;
      }
    }
    return { checkedCnt, minWTgt, maxWTgt, minSteerCmd, maxSteerCmd };
  };

  const att220633 = loadAttemptsFromLog("gt7-20261228-220633");
  if (att220633) {
    const rep1 = replayStats(att220633[1] || [], 1525, 1565, 1572);
    assert(rep1.checkedCnt > 0 && rep1.minWTgt > 0.0, `S-5 220633 Att#1 wall-clip replay (s=1565..1572m) steers into turn (minWTgt=${rep1.minWTgt.toFixed(2)} > 0.00, n=${rep1.checkedCnt})`);
    const rep2 = replayStats(att220633[2] || [], 2445, 2525, 2532.5);
    assert(rep2.checkedCnt > 0 && rep2.minWTgt > 2.0 && rep2.maxSteerCmd < -0.7, `S-5 220633 Att#2 guardrail replay (s=2525..2532.5m) holds left recovery (minWTgt=${rep2.minWTgt.toFixed(2)} > 2.00, maxSt=${rep2.maxSteerCmd.toFixed(2)} < -0.70, n=${rep2.checkedCnt})`);
  } else {
    console.log("  [SKIP] Historical log gt7-20261228-220633.log not present");
  }

  const att213856 = loadAttemptsFromLog("gt7-20261229-213856");
  if (att213856) {
    const rep1 = replayStats(att213856[1] || [], 1480, 1541, 1558);
    assert(rep1.checkedCnt > 0 && rep1.maxWTgt < -2.0, `S-5 213856 Att#1 spinout replay (s=1541..1558m) countersteers full right (maxWTgt=${rep1.maxWTgt.toFixed(2)} < -2.00, n=${rep1.checkedCnt})`);
    const rep2 = replayStats(att213856[2] || [], 2445, 2509, 2539);
    assert(rep2.checkedCnt > 0 && rep2.maxSteerCmd < -0.60, `S-5 213856 Att#2 guardrail replay (s=2509..2539m) holds strong left recovery (maxSt=${rep2.maxSteerCmd.toFixed(2)} < -0.60, n=${rep2.checkedCnt})`);
  } else {
    console.log("  [SKIP] Historical log gt7-20261229-213856.log not present");
  }

  for (const [label, pt, maxAllowedEy, requireOk] of [
    ["Att#2 @2465m", { s: 2465.5, v: 109, ey: -0.29, ep: -1.5, slipDeg: 24.6, yaw: 0.48, wRot: 2.07, st: -1.0, g: 3 }, 2.0, true],
    ["Att#2 @2515m", { s: 2514.5, v: 79, ey: -1.24, ep: -2.8, slipDeg: 27.7, yaw: 0.17, wRot: 1.37, st: 0.28, g: 3 }, 2.5, true],
    ["Att#2 @2525m", { s: 2524.3, v: 84, ey: -1.54, ep: -4.5, slipDeg: 12.3, yaw: -0.32, wRot: 1.36, st: -1.0, g: 3 }, 5.0, true],
  ]) {
    const cLoc = new Gt7HybridController(profile, DEFAULT_AUTOPILOT_CONFIG, [], ResidualMlp.createZero());
    const rec = runDirtSim(profile, cLoc, { startPt: pt, endS: 2730 });
    assert((!requireOk || rec.ok) && rec.maxAbsEy < maxAllowedEy, `S-5 hairpin recovery from ${label}: ok=${rec.ok} maxEy=${rec.maxAbsEy.toFixed(2)}m @ ${rec.worstS.toFixed(1)}m < ${maxAllowedEy.toFixed(2)}m`);
  }

  // 6c. OnlineGoldOptimizer non-deadlock check when lateral trims are blocked
  console.log("\n=== 6c. OPTIMIZER REPEATED-CRASH NON-DEADLOCK TEST ===");
  const opt = new OnlineGoldOptimizer("test-deadlock", profile.totalLengthM, 42);
  for (let i = 0; i < 3; i += 1) {
    opt.recordAttemptAndPrepareNext(
      {
        timestamp: new Date().toISOString(),
        outcome: "FAILED_GAME_FLAG",
        lapTimeSec: null,
        goldTargetSec: 95.3,
        maxProgressM: 2597,
        progressRatio: 0.75,
        maxAbsLateralErrorM: 6.0,
        rmsLateralErrorM: 1.1,
        rmsSpeedErrorMps: 1.5,
        failSegmentIndex: 56,
        note: "Simulated repeated crash",
      },
      {
        failLateralNudgeM: 0.35,
        failIsOutsideWall: false,
        isSegmentLatAllowed: () => false,
      }
    );
  }
  const seg55 = opt.candidateSegments[55];
  const seg56 = opt.candidateSegments[56];
  assert(
    seg55.speedScaleDelta < 0 && seg55.brakeAdvanceM > 0 && seg56.speedScaleDelta < 0 && seg56.brakeAdvanceM > 0,
    `Optimizer breaks deadlock after 3 blocked crashes (seg55: spd=${seg55.speedScaleDelta.toFixed(3)}, brk=${seg55.brakeAdvanceM.toFixed(1)}; seg56: spd=${seg56.speedScaleDelta.toFixed(3)}, brk=${seg56.brakeAdvanceM.toFixed(1)})`
  );
}

console.log("\n=== 7. TARMAC / WET CLOSED-LOOP REGRESSION SUITE ===");
for (const q of ["s10", "s7", "s6", "s4", "s3", "s2", "s1", "ia10", "ia7", "ib10", "ib7"]) {
  if (!findProfilePath(q)) {
    console.log(`  [SKIP] Profile ${q} not found`);
    continue;
  }
  const { profile } = loadProfile(q);
  const c = new Gt7HybridController(profile, DEFAULT_AUTOPILOT_CONFIG, [], ResidualMlp.createZero());
  const r = runTarmacSim(profile, c, {
    gripScale: q === "ia7" ? 0.85 : 1.0,
    maxSec: q === "s10" ? 170 : 160,
  });
  const goldOk =
    (q !== "s7" || (r.lapSec !== null && r.lapSec <= 66.2)) &&
    (q !== "s10" || (r.lapSec !== null && r.lapSec <= 145.5));
  assert(
    r.ok && goldOk,
    `${profile.name} closed-loop: ${r.ok && goldOk ? "PASS" : "FAIL"} lap=${r.lapSec?.toFixed(2) ?? "---"}s maxEy=${r.maxAbsEy.toFixed(2)}m rms=${r.rmsEy.toFixed(2)}m ${r.failReason || ""}`
  );
}

console.log("\n=== 7b. S-6 RWD POWER-OVERSTEER & UNWIND REPLAY CHECK ===");
const s6LogPath = findLogPath("gt7-20261229-221849");
if (findProfilePath("s6") && s6LogPath && fs.existsSync(s6LogPath)) {
  const { profile: s6Prof } = loadProfile("s6");
  const lines = fs.readFileSync(s6LogPath, "utf8").split(/\r?\n/);
  const s6Idx = lines.findIndex((l) => l.includes("license-s6"));
  let s6AttNum = 0;
  const s6Att1 = [];
  for (let i = Math.max(0, s6Idx); i < lines.length; i += 1) {
    if (lines[i].includes("Attempt timer started")) {
      s6AttNum += 1;
      if (s6AttNum > 1) break;
    } else if (s6AttNum === 1 && lines[i].includes("[drive]")) {
      s6Att1.push(JSON.parse(lines[i].slice(lines[i].indexOf("{"))));
    }
  }
  const cS6 = new Gt7HybridController(s6Prof, DEFAULT_AUTOPILOT_CONFIG, [], ResidualMlp.createZero());
  let tMs = 0;
  let minR2 = Infinity;
  let maxR2 = -Infinity;
  let minWTgt = Infinity;
  let maxSt = -Infinity;
  let nPow = 0;
  let nUnw = 0;
  let powThrottleCuts = 0;
  for (const p of s6Att1) {
    if (p.s < 450 || p.s > 1260) continue;
    tMs += 100;
    const sp = trajectory.sampleAtS(s6Prof, p.s);
    const v = p.v / 3.6;
    const psi = Math.atan2(sp.tx, sp.tz) + (p.ep * Math.PI) / 180;
    const f = makeDummyFrame(s6Prof, p.s, {
      receivedAtMs: tMs,
      posX: sp.x + p.ey * sp.tz,
      posY: sp.y,
      posZ: sp.z - p.ey * sp.tx,
      velX: v * Math.sin(psi),
      velZ: v * Math.cos(psi),
      angVelY: p.yaw,
      speedMps: v,
      planarSpeedMps: v,
      headingRad: psi,
      bodySlipRad: ((p.slipDeg ?? 0) * Math.PI) / 180,
      wheelRotation: p.wRot,
      steeringAngularVelocity: p.wRate || 0,
      rpm: p.rpm,
      currentGear: p.g,
      throttle: p.tRaw / 255,
      brake: p.bRaw / 255,
      throttleRaw: p.tRaw,
      brakeRaw: p.bRaw,
      wheelSlipRear: p.slipR,
    });
    const r = cS6.step(f);
    if (
      p.s <= 1185 &&
      p.slipR <= 0.05 &&
      Math.abs(p.slipDeg ?? 0) < 4.5 &&
      !(p.grd || "").includes("O") &&
      r.debug.guardFlags.includes("O")
    ) {
      powThrottleCuts += 1;
    }
    if (p.s >= 1207 && p.s <= 1234) {
      nPow += 1;
      if (r.output.r2State < minR2) minR2 = r.output.r2State;
      if (r.output.r2State > maxR2) maxR2 = r.output.r2State;
    }
    if (p.s >= 1236 && p.s <= 1250) {
      nUnw += 1;
      if (r.debug.targetWheelRad < minWTgt) minWTgt = r.debug.targetWheelRad;
      if (r.debug.steerCmd > maxSt) maxSt = r.debug.steerCmd;
    }
  }
  assert(
    nPow > 0 && minR2 <= 55 && maxR2 < 120,
    `S-6 Att#1 power-oversteer feather (s=1207..1234m): minR2=${minR2} <= 55, maxR2=${maxR2} < 120 (n=${nPow})`
  );
  assert(
    nUnw > 0 && minWTgt < -0.90 && maxSt > 0.65,
    `S-6 Att#1 off-line unwind recovery (s=1236..1250m): minWTgt=${minWTgt.toFixed(2)} < -0.90, maxSt=${maxSt.toFixed(2)} > 0.65 (n=${nUnw})`
  );
  assert(
    powThrottleCuts === 0,
    `S-6 clean grip driving (s=450..1185m) zero false power-oversteer triggers (count=${powThrottleCuts})`
  );
} else {
  console.log("  [SKIP] S-6 profile or gt7-20261229-221849.log not present");
}

console.log("\n=== 7c. S-7 FORMULA BRAKING, CURB-AVOIDANCE & OVERSTEER REPLAY CHECK ===");
const s7LogPath = findLogPath("gt7-20261230-214504");
if (findProfilePath("s7") && s7LogPath && fs.existsSync(s7LogPath)) {
  const { profile: s7Prof } = loadProfile("s7");
  const lines = fs.readFileSync(s7LogPath, "utf8").split(/\r?\n/);
  const s7Idx = lines.findIndex((l) => l.includes('Saved compiled GT7 TrackProfile {"id":"license-s7'));
  let s7AttNum = 0;
  const s7Atts = [[], [], []];
  for (let i = Math.max(0, s7Idx); i < lines.length; i += 1) {
    if (lines[i].includes("Attempt timer started")) {
      s7AttNum += 1;
      if (s7AttNum > 3) break;
    } else if (s7AttNum >= 1 && s7AttNum <= 3 && lines[i].includes("[drive]")) {
      s7Atts[s7AttNum - 1].push(JSON.parse(lines[i].slice(lines[i].indexOf("{"))));
    }
  }
  const cS7 = new Gt7HybridController(s7Prof, DEFAULT_AUTOPILOT_CONFIG, [], ResidualMlp.createZero());
  let tMs = 0;
  let minT2R2 = Infinity;
  let maxT2L2 = -Infinity;
  let nT2 = 0;
  let maxApexR2 = -Infinity;
  let nApex = 0;
  let minOutR2 = Infinity;
  let sawOutW = false;
  let nOut = 0;
  for (const p of s7Atts[0]) {
    tMs += 100;
    const sp = trajectory.sampleAtS(s7Prof, p.s);
    // In Turn 2 (s=314..360m), old proLat === 0 so logged d.ey === rawEy.
    const rawEy = p.ey;
    const v = p.v / 3.6;
    const psi = Math.atan2(sp.tx, sp.tz) + (p.ep * Math.PI) / 180;
    const f = makeDummyFrame(s7Prof, p.s, {
      receivedAtMs: tMs,
      posX: sp.x + rawEy * sp.tz,
      posY: sp.y,
      posZ: sp.z - rawEy * sp.tx,
      velX: v * Math.sin(psi),
      velZ: v * Math.cos(psi),
      angVelY: p.yaw,
      speedMps: v,
      planarSpeedMps: v,
      headingRad: psi,
      bodySlipRad: ((p.slipDeg ?? 0) * Math.PI) / 180,
      wheelRotation: p.wRot,
      steeringAngularVelocity: p.wRate || 0,
      rpm: p.rpm,
      currentGear: p.g,
      throttle: p.tRaw / 255,
      brake: p.bRaw / 255,
      throttleRaw: p.tRaw,
      brakeRaw: p.bRaw,
      wheelSlipRear: p.slipR,
    });
    const r = cS7.step(f);
    if (p.s >= 314 && p.s <= 360) {
      nT2 += 1;
      if (r.output.r2State < minT2R2) minT2R2 = r.output.r2State;
      if (r.output.l2State > maxT2L2) maxT2L2 = r.output.l2State;
    }
    if (p.s >= 767 && p.s <= 780) {
      nApex += 1;
      if (r.output.r2State > maxApexR2) maxApexR2 = r.output.r2State;
    }
    if (p.s >= 801 && p.s <= 806) {
      nOut += 1;
      if (r.output.r2State < minOutR2) minOutR2 = r.output.r2State;
      if (r.debug.guardFlags.includes("W")) sawOutW = true;
    }
  }
  assert(
    nT2 > 0 && minT2R2 === 255 && maxT2L2 === 0,
    `S-7 Att#1 Turn 2 straight (s=314..360m) stays full throttle: minR2=${minT2R2}, maxL2=${maxT2L2} (n=${nT2})`
  );
  assert(
    nApex > 0 && maxApexR2 < 215,
    `S-7 Att#1 Turn 3 apex partial throttle (s=767..780m): maxR2=${maxApexR2} < 215 (n=${nApex})`
  );
  assert(
    nOut > 0 && minOutR2 < 200 && sawOutW,
    `S-7 Att#1 Turn 3 outward recovery (s=801..806m): minR2=${minOutR2} < 200, guardW=${sawOutW} (n=${nOut})`
  );

  // Synthetic inside-curb unwind check at Turn 3 (s=735..760m, rawEy=-0.85m, ep=-1.0 deg)
  const cUnw = new Gt7HybridController(s7Prof, DEFAULT_AUTOPILOT_CONFIG, [], ResidualMlp.createZero());
  let maxUnwSt = -Infinity;
  let nUnw7 = 0;
  for (let s = 735; s <= 760; s += 5) {
    const sp = trajectory.sampleAtS(s7Prof, s);
    const v = sp.vRef;
    const psi = Math.atan2(sp.tx, sp.tz) + (-1.0 * Math.PI) / 180;
    const f = makeDummyFrame(s7Prof, s, {
      receivedAtMs: 1000 + nUnw7 * 100,
      posX: sp.x + -0.85 * sp.tz,
      posY: sp.y,
      posZ: sp.z - -0.85 * sp.tx,
      velX: v * Math.sin(psi),
      velZ: v * Math.cos(psi),
      angVelY: sp.yawRateRef,
      speedMps: v,
      planarSpeedMps: v,
      headingRad: psi,
      bodySlipRad: (-1.2 * Math.PI) / 180,
      wheelRotation: -0.90,
      steeringAngularVelocity: 0,
      throttle: 0.5,
      brake: 0,
    });
    const r = cUnw.step(f);
    nUnw7 += 1;
    if (r.debug.steerCmd > maxUnwSt) maxUnwSt = r.debug.steerCmd;
  }
  assert(
    nUnw7 > 0 && maxUnwSt < 0.50,
    `S-7 Turn 3 inside-curb unwind (s=735..760m, rawEy=-0.85m): maxSteerCmd=${maxUnwSt.toFixed(2)} < 0.50 (n=${nUnw7})`
  );

  // Att#2 curb bounce frame s=777.8m (yaw=-1.19, slipDeg=0.1, wRot=-1.13, v=153): no false opposite-lock O snap
  const spBounce = trajectory.sampleAtS(s7Prof, 777.8);
  const vBounce = 153 / 3.6;
  const psiBounce = Math.atan2(spBounce.tx, spBounce.tz) + (1.8 * Math.PI) / 180;
  const cB = new Gt7HybridController(s7Prof, DEFAULT_AUTOPILOT_CONFIG, [], ResidualMlp.createZero());
  const rBounce = cB.step(
    makeDummyFrame(s7Prof, 777.8, {
      receivedAtMs: 1000,
      posX: spBounce.x + -0.04 * spBounce.tz,
      posY: spBounce.y,
      posZ: spBounce.z - -0.04 * spBounce.tx,
      velX: vBounce * Math.sin(psiBounce),
      velZ: vBounce * Math.cos(psiBounce),
      angVelY: -1.19,
      speedMps: vBounce,
      planarSpeedMps: vBounce,
      headingRad: psiBounce,
      bodySlipRad: (0.1 * Math.PI) / 180,
      wheelRotation: -1.13,
      steeringAngularVelocity: 0,
      throttle: 0.6,
      brake: 0,
      currentGear: 3,
    })
  );
  assert(
    !rBounce.debug.guardFlags.includes("O") && rBounce.debug.targetWheelRad < -0.8,
    `S-7 Att#2 curb bounce (s=777.8m) zero false O snap: grd="${rBounce.debug.guardFlags}", wTgt=${rBounce.debug.targetWheelRad.toFixed(2)} < -0.80`
  );
} else {
  console.log("  [SKIP] S-7 profile or gt7-20261230-214504.log not present");
}

console.log("\n=== 7d. S-10 WET SPA BLANCHIMONT & LONG-TRACK TAKEOVER REPLAY CHECK ===");
const s10LogPath = findLogPath("gt7-20261230-223718");
if (findProfilePath("s10") && s10LogPath && fs.existsSync(s10LogPath)) {
  const { profile: s10Prof } = loadProfile("s10");
  const lines = fs.readFileSync(s10LogPath, "utf8").split(/\r?\n/);
  const s10Idx = lines.findIndex((l) => l.includes("license-s10"));
  let s10AttNum = 0;
  const s10Att1 = [];
  for (let i = Math.max(0, s10Idx); i < lines.length; i += 1) {
    if (lines[i].includes("Attempt timer started")) {
      s10AttNum += 1;
      if (s10AttNum > 1) break;
    } else if (s10AttNum === 1 && lines[i].includes("[drive]")) {
      s10Att1.push(JSON.parse(lines[i].slice(lines[i].indexOf("{"))));
    }
  }
  const oldProLatTbl = [
    [5947.0, 0.0],
    [5973.9, 0.44],
    [5980.7, 0.59],
    [5986.5, 0.72],
    [5992.3, 0.82],
    [5999.0, 0.9],
    [6005.7, 0.95],
    [6047.3, 0.95],
    [6053.1, 0.93],
    [6059.8, 0.87],
    [6065.6, 0.81],
    [6072.2, 0.72],
    [6077.9, 0.63],
    [6084.5, 0.51],
    [6090.2, 0.42],
    [6096.7, 0.31],
    [6102.3, 0.21],
    [6107.9, 0.14],
    [6114.4, 0.07],
    [6120.8, 0.02],
    [6126.4, 0.0],
  ];
  const interpOldProLat = (s) => {
    if (s <= oldProLatTbl[0][0] || s >= oldProLatTbl[oldProLatTbl.length - 1][0]) {
      return 0;
    }
    for (let k = 1; k < oldProLatTbl.length; k += 1) {
      if (s <= oldProLatTbl[k][0]) {
        const [s0, v0] = oldProLatTbl[k - 1];
        const [s1, v1] = oldProLatTbl[k];
        return v0 + ((s - s0) / (s1 - s0)) * (v1 - v0);
      }
    }
    return 0;
  };
  const cS10 = new Gt7HybridController(s10Prof, DEFAULT_AUTOPILOT_CONFIG, [], ResidualMlp.createZero());
  let tMs = 0;
  let nEntry = 0;
  let maxEntrySt = -Infinity;
  let nOutSlide = 0;
  let maxOutR2 = -Infinity;
  let nZeroWindow = 0;
  let minZeroR2 = Infinity;
  let sawOutW = false;
  let thrLowHits = 0;
  let brkHits = 0;
  const effFinS10 = cS10.getEffectiveFinishS();
  for (const p of s10Att1) {
    if (p.s >= 6140 && p.s <= 6280 && p.s < effFinS10 - 120) {
      const cmdThr = p.r2 / 255;
      const cmdBrk = p.l2 / 255;
      const vMps = p.v / 3.6;
      const vTgtMps = p.vTgt / 3.6;
      if (cmdBrk < 0.04 && cmdThr > 0.35 && p.bRaw >= 50) {
        brkHits += 1;
      }
      if (
        cmdBrk < 0.04 &&
        p.bRaw < 15 &&
        cmdThr >= 0.70 &&
        p.tRaw < 210 &&
        cmdThr * 255 - p.tRaw >= 50 &&
        vTgtMps - vMps > 2.8
      ) {
        thrLowHits += 1;
      }
    }
    if (p.s < 5850 || p.s > 6085) continue;
    tMs += 100;
    const sp = trajectory.sampleAtS(s10Prof, p.s);
    const rawEy = p.ey + interpOldProLat(p.s);
    const v = p.v / 3.6;
    const psi = Math.atan2(sp.tx, sp.tz) + (p.ep * Math.PI) / 180;
    const r = cS10.step(
      makeDummyFrame(s10Prof, p.s, {
        receivedAtMs: tMs,
        posX: sp.x + rawEy * sp.tz,
        posY: sp.y,
        posZ: sp.z - rawEy * sp.tx,
        velX: v * Math.sin(psi),
        velZ: v * Math.cos(psi),
        angVelY: p.yaw,
        speedMps: v,
        planarSpeedMps: v,
        headingRad: psi,
        bodySlipRad: ((p.slipDeg ?? 0) * Math.PI) / 180,
        wheelRotation: p.wRot,
        steeringAngularVelocity: p.wRate || 0,
        rpm: p.rpm,
        currentGear: p.g,
        throttle: p.tRaw / 255,
        brake: p.bRaw / 255,
        throttleRaw: p.tRaw,
        brakeRaw: p.bRaw,
        wheelSlipRear: p.slipR,
      })
    );
    if (p.s >= 5988 && p.s <= 6001) {
      nEntry += 1;
      if (r.debug.steerCmd > maxEntrySt) maxEntrySt = r.debug.steerCmd;
    }
    if (p.s >= 6037 && p.s <= 6062.5) {
      nOutSlide += 1;
      if (r.output.r2State > maxOutR2) maxOutR2 = r.output.r2State;
      if (r.debug.guardFlags.includes("W")) sawOutW = true;
    }
    if (p.s >= 6050 && p.s <= 6062.5) {
      nZeroWindow += 1;
      if (r.output.r2State < minZeroR2) minZeroR2 = r.output.r2State;
    }
  }
  assert(
    nEntry > 0 && maxEntrySt > -0.60,
    `S-10 Att#1 Blanchimont entry unwinds off wet kerb (s=5988..6001m): maxSteerCmd=${maxEntrySt.toFixed(2)} > -0.60 (n=${nEntry})`
  );
  assert(
    nOutSlide > 0 && maxOutR2 < 120 && sawOutW && nZeroWindow > 0 && minZeroR2 === 0,
    `S-10 Att#1 Blanchimont outward slide throttle lift (s=6037..6062.5m): maxR2=${maxOutR2} < 120, minR2(6050..6062.5)=${minZeroR2}, guardW=${sawOutW} (n=${nOutSlide})`
  );
  assert(
    thrLowHits >= 10 && brkHits >= 8,
    `S-10 Att#1 post-Blanchimont long-track takeover caught (s=6140..6280m < ${(effFinS10 - 120).toFixed(0)}m): aiThrLow=${thrLowHits} >= 10, aiBrake=${brkHits} >= 8`
  );
} else {
  console.log("  [SKIP] S-10 profile or gt7-20261230-223718.log not present");
}

console.log(`\n=== SUMMARY: ${failures === 0 ? "ALL CHECKS PASSED" : `${failures} FAILURE(S)`} ===`);
process.exit(failures === 0 ? 0 : 1);
