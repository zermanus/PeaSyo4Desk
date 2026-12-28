import fs from "node:fs";
import { findLogPath, findProfilePath, listProfileFiles, loadGt7Modules, loadProfile } from "./lib/loader.mjs";
import { analyzeTrackKinematics, DIRT_STRESS_SCENARIOS, runDirtSim, runTarmacSim } from "./lib/physics.mjs";

const { controller, residualMlp, trajectory, types } = loadGt7Modules();
const { Gt7HybridController } = controller;
const { ResidualMlp } = residualMlp;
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
  if (profile.name.toLowerCase().includes("s5")) {
    hasS5 = true;
    assert(lf >= 0.9, `S-5 dirt detected: looseSurfaceFactor=${lf.toFixed(3)} >= 0.90`);
    assert(ctrl.getSanitizedSteerStats().modifiedPoints === 0, `S-5 sanitizer preserves rally catches (modifiedPoints=0)`);
    assert(ctrl.getProactiveCeilingZoneCount() === 0, `S-5 proactiveCeilingZones=0`);
  } else {
    tarmacChecked += 1;
    assert(lf === 0, `${profile.name} tarmac/wet strict zero: looseSurfaceFactor=${lf}`);
  }
}
assert(tarmacChecked > 0, `Checked ${tarmacChecked} tarmac/wet profiles`);

console.log("\n=== 2. INVERT STEERING SYMMETRY ===");
for (const q of ["s4", "s5"]) {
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
  assert(nomRes && nomRes.maxAbsEy < 2.0 && nomRes.rmsEy < 0.5, `S-5 nominal tracking: maxEy=${nomRes?.maxAbsEy.toFixed(2)}m rms=${nomRes?.rmsEy.toFixed(2)}m`);
  assert(passed >= 17, `S-5 torture suite: ${passed}/${DIRT_STRESS_SCENARIOS.length} passed (>= 17 required)`);

  // 6b. S-5 real-PS5 guardrail replay & hairpin recovery regressions
  const crashLogPath = findLogPath("gt7-20261228-220633");
  if (crashLogPath && fs.existsSync(crashLogPath)) {
    const cLines = fs.readFileSync(crashLogPath, "utf8").split(/\r?\n/);
    let attNum = 1;
    const attPts = { 1: [], 2: [] };
    for (const l of cLines) {
      if (l.includes("[attempt] Attempt #")) {
        attNum += 1;
        continue;
      }
      if (l.includes("[drive]") && attPts[attNum]) {
        attPts[attNum].push(JSON.parse(l.slice(l.indexOf("{"))));
      }
    }
    const replayCheck = (ptsArr, sWarm, sCheck0, sCheck1, minWTgt) => {
      const cRep = new Gt7HybridController(profile, DEFAULT_AUTOPILOT_CONFIG, [], ResidualMlp.createZero());
      let t = 0;
      let checkedCnt = 0;
      let minSeen = Infinity;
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
          if (r.debug.targetWheelRad < minSeen) minSeen = r.debug.targetWheelRad;
        }
      }
      return { checkedCnt, minSeen, ok: checkedCnt > 0 && minSeen > minWTgt };
    };
    const rep1 = replayCheck(attPts[1], 1525, 1565, 1572, 0.0);
    assert(rep1.ok, `S-5 Att#1 wall-clip replay (s=1565..1572m) steers into turn (minWTgt=${rep1.minSeen.toFixed(2)} > 0.00, n=${rep1.checkedCnt})`);
    const rep2 = replayCheck(attPts[2], 2445, 2525, 2532.5, 2.4);
    assert(rep2.ok, `S-5 Att#2 guardrail replay (s=2525..2532m) steers into turn (minWTgt=${rep2.minSeen.toFixed(2)} > 2.40, n=${rep2.checkedCnt})`);
  } else {
    console.log("  [SKIP] Historical log gt7-20261228-220633.log not present");
  }

  const kinS5 = analyzeTrackKinematics(profile);
  const runLocalRecovery = (startPt) => {
    const stepM = Math.max(0.1, profile.sampleStepM || 0.5);
    const dt = 1 / 60;
    const gripScale = 0.90;
    const sp = trajectory.sampleAtS(profile, startPt.s);
    let x = sp.x + startPt.ey * sp.tz;
    let z = sp.z - startPt.ey * sp.tx;
    let v = startPt.v / 3.6;
    let psiV = Math.atan2(sp.tx, sp.tz) + (startPt.ep * Math.PI) / 180;
    let beta = (startPt.slipDeg * Math.PI) / 180;
    let r = startPt.yaw;
    let wRot = startPt.wRot;
    let wRate = 0;
    let gear = startPt.g;
    let rpm = startPt.rpm;
    let prevBtn = 0;
    let lastIdx = Math.round(startPt.s / stepM);
    let maxAbsEy = Math.abs(startPt.ey);
    let worstS = startPt.s;
    const cmdQ = Array.from({ length: 3 }, () => ({ st: startPt.st, r2: startPt.r2 / 255, l2: 0, btn: 0 }));
    const cLoc = new Gt7HybridController(profile, DEFAULT_AUTOPILOT_CONFIG, [], ResidualMlp.createZero());
    const gearMaxV = [0, 17, 27.5, 39.0, 50.0, 62.0, 75.0];
    const [cThr, cThrV, cBrk, cV2, cB2, cW2, c0] = kinS5.longCoef;
    const sArr = (arr, s) => arr[Math.min(arr.length - 1, Math.max(0, Math.round(s / stepM)))];
    for (let step = 0; step < 60 * 14; step += 1) {
      const proj = trajectory.projectToTrack(profile, x, z, lastIdx);
      lastIdx = proj.index;
      if (proj.s >= 2730) break;
      const slope = sArr(kinS5.slope, proj.s);
      const d2y = sArr(kinS5.d2y, proj.s);
      const aBank = sArr(kinS5.aBank, proj.s);
      const rSurf = sArr(kinS5.rSurf, proj.s);
      const aLongSurf = sArr(kinS5.aLongSurf, proj.s);
      const normalLoad = Math.max(0.08, Math.min(1.55, 1 + (v * v * d2y) / 9.81));
      const airFactor = Math.min(1, normalLoad);
      const appPrev = cmdQ[0];
      const rearSlip = Math.max(0, 0.04 + (0.09 / gripScale) * appPrev.r2 * (1 + Math.abs(beta) * 1.4) - 0.03 * Math.min(1, v / 35));
      const frame = makeDummyFrame(profile, proj.s, {
        receivedAtMs: step * dt * 1000,
        posX: x,
        posY: proj.refY,
        posZ: z,
        velX: v * Math.sin(psiV),
        velZ: v * Math.cos(psiV),
        angVelY: r,
        rpm,
        speedMps: v,
        planarSpeedMps: v,
        headingRad: psiV,
        bodySlipRad: beta,
        wheelRotation: wRot,
        steeringAngularVelocity: wRate,
        currentGear: gear,
        throttle: appPrev.r2,
        brake: appPrev.l2,
        throttleRaw: Math.round(appPrev.r2 * 255),
        brakeRaw: Math.round(appPrev.l2 * 255),
        wheelSlipRear: rearSlip,
      });
      const res = cLoc.step(frame);
      if (Math.abs(res.debug.lateralErrorM) > maxAbsEy) {
        maxAbsEy = Math.abs(res.debug.lateralErrorM);
        worstS = res.debug.s;
      }
      cmdQ.push({
        st: res.output.leftX / 32767,
        r2: res.output.r2State / 255,
        l2: res.output.l2State / 255,
        btn: res.output.buttons,
      });
      const app = cmdQ.shift();
      if ((app.btn & 1) && !(prevBtn & 1)) gear = Math.min(6, gear + 1);
      if ((app.btn & 4) && !(prevBtn & 4)) gear = Math.max(1, gear - 1);
      prevBtn = app.btn;
      const u = -app.st;
      const wMax = Math.min(3.15, 1.80 / (0.4 + (0.6 * v) / 50));
      const wDes = Math.max(-3.15, Math.min(3.15, wMax * u - 0.30 * beta));
      const prevW = wRot;
      wRot += (wDes - wRot) * (1 - Math.exp(-dt / 0.38));
      wRate = (wRot - prevW) / dt;
      const ay = normalLoad * gripScale * ((5.8 + 2.8 * app.r2) * Math.tanh(beta / 0.25) + (0.75 + 1.70 * app.r2) * Math.tanh(wRot / 1.4) * 1.4) + aBank * airFactor;
      const psiVDot = ay / Math.max(4, v);
      const dr = airFactor * (4.0 * gripScale * Math.tanh(wRot / 1.3) - 0.6 * gripScale * Math.tanh(beta / 0.35) + 6.0 * rSurf) - 6.0 * (0.4 + 0.6 * airFactor) * r;
      r += dr * dt;
      beta = Math.max(-1.1, Math.min(1.1, beta + (r - psiVDot) * dt));
      psiV += psiVDot * dt;
      const gMaxV = gearMaxV[gear] || 50;
      rpm = Math.max(1500, Math.min(7900, (v / gMaxV) * 7400));
      const torqueBand = rpm < 3800 ? 0.55 + 0.45 * (rpm / 3800) : rpm > 7500 ? 0.3 : 1.0;
      const aLong = airFactor * (torqueBand * app.r2 * (cThr + cThrV * (30 / Math.max(15, v))) + gripScale * app.l2 * cBrk + cB2 * Math.sin(beta) ** 2 + cW2 * Math.min(6, wRot * wRot)) + cV2 * ((v * v) / 1000) + c0 - 9.81 * Math.max(-0.25, Math.min(0.25, slope)) + aLongSurf;
      v = Math.max(4, v + aLong * dt);
      x += v * Math.sin(psiV) * dt;
      z += v * Math.cos(psiV) * dt;
    }
    return { maxAbsEy, worstS };
  };
  for (const [label, pt] of [
    ["s=2482.8m (ey=-0.94, slp=30.9d)", { s: 2482.8, v: 94, ey: -0.94, ep: -1.5, yaw: 0.42, slipDeg: 30.9, wRot: 1.80, g: 3, rpm: 5839, st: -0.64, r2: 230 }],
    ["s=2515.2m (ey=-1.66, ep=-3.4d)", { s: 2515.2, v: 83, ey: -1.66, ep: -3.4, yaw: 0.08, slipDeg: 24.9, wRot: 0.97, g: 3, rpm: 5201, st: 0.09, r2: 255 }],
  ]) {
    const rec = runLocalRecovery(pt);
    assert(rec.maxAbsEy < 3.5, `S-5 hairpin recovery from ${label}: maxEy=${rec.maxAbsEy.toFixed(2)}m @ ${rec.worstS.toFixed(1)}m < 3.50m`);
  }
}

console.log("\n=== 7. TARMAC / WET CLOSED-LOOP REGRESSION SUITE ===");
for (const q of ["s4", "s3", "s2", "s1", "ia10", "ia7", "ib10", "ib7"]) {
  if (!findProfilePath(q)) {
    console.log(`  [SKIP] Profile ${q} not found`);
    continue;
  }
  const { profile } = loadProfile(q);
  const c = new Gt7HybridController(profile, DEFAULT_AUTOPILOT_CONFIG, [], ResidualMlp.createZero());
  const r = runTarmacSim(profile, c, { gripScale: q === "ia7" ? 0.85 : 1.0 });
  assert(
    r.ok,
    `${profile.name} closed-loop: ${r.ok ? "PASS" : "FAIL"} lap=${r.lapSec?.toFixed(2) ?? "---"}s maxEy=${r.maxAbsEy.toFixed(2)}m rms=${r.rmsEy.toFixed(2)}m ${r.failReason || ""}`
  );
}

console.log(`\n=== SUMMARY: ${failures === 0 ? "ALL CHECKS PASSED" : `${failures} FAILURE(S)`} ===`);
process.exit(failures === 0 ? 0 : 1);
