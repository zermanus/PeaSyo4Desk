import { loadGt7Modules, solveOls } from "./loader.mjs";

const clamp = (v, mn, mx) => (v < mn ? mn : v > mx ? mx : v);

const DUALSENSE_WHEEL_LOCK_TABLE = [
  [0, 2.95],
  [16.7, 2.95],
  [22.2, 2.40],
  [30.6, 1.35],
  [38.9, 1.00],
  [47.2, 0.80],
  [55.6, 0.68],
  [70.0, 0.62],
  [120.0, 0.58],
];

function estimateDualSenseMaxWheelRad(speedMps) {
  for (let k = 1; k < DUALSENSE_WHEEL_LOCK_TABLE.length; k += 1) {
    const [v1, w1] = DUALSENSE_WHEEL_LOCK_TABLE[k];
    if (speedMps <= v1) {
      const [v0, w0] = DUALSENSE_WHEEL_LOCK_TABLE[k - 1];
      const frac = (speedMps - v0) / (v1 - v0);
      return w0 + frac * (w1 - w0);
    }
  }
  return 0.58;
}

function sampleArr(arr, s, stepM) {
  const f = clamp(s / Math.max(0.1, stepM), 0, arr.length - 1);
  const i0 = Math.floor(f);
  const i1 = Math.min(arr.length - 1, i0 + 1);
  return arr[i0] + (arr[i1] - arr[i0]) * (f - i0);
}

function makeRng(seed = 42) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const u1 = Math.max(1e-6, state / 4294967296);
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos((2 * Math.PI * state) / 4294967296);
  };
}

/**
 * Computes kinematic surface fingerprint, reconstructed demo sideslip betaRef(s),
 * vertical crest acceleration, road banking/surface residuals, and longitudinal
 * calibration arrays for a TrackProfile.
 */
export function analyzeTrackKinematics(profile) {
  const pts = profile.points || [];
  const nPts = pts.length;
  const stepM = Math.max(0.1, profile.sampleStepM || 0.5);

  const dBetaVals = [];
  const pathYawVals = [];
  const obsYawVals = [];
  const latGs = [];
  const brkGs = [];

  for (let i = 0; i < nPts; i += 1) {
    const p = pts[i];
    if (p.vRef > 12 && (Math.abs(p.curvature) > 0.0015 || Math.abs(p.yawRateRef) > 0.1)) {
      const pathYaw = p.vRef * p.curvature;
      dBetaVals.push(Math.abs(p.yawRateRef - pathYaw));
      pathYawVals.push(pathYaw);
      obsYawVals.push(p.yawRateRef);
    }
    if (p.vRef > 12 && Math.abs(p.curvature) > 0.004) {
      latGs.push((p.vRef * p.vRef * Math.abs(p.curvature)) / 9.81);
    }
    if (i > 0 && p.brakeRef > 0.3 && p.vRef < pts[i - 1].vRef - 0.1) {
      const ds = p.s - pts[i - 1].s;
      if (ds > 0.1) {
        const dec = (pts[i - 1].vRef ** 2 - p.vRef ** 2) / (2 * ds);
        if (dec > 1 && dec < 30) brkGs.push(dec / 9.81);
      }
    }
  }

  let meanAbsDBeta = 0;
  let p90AbsDBeta = 0;
  let cYC = 1;
  let looseSurfaceFactor = 0;

  if (dBetaVals.length >= 20) {
    let sumDB = 0;
    let sumX = 0;
    let sumY = 0;
    for (let i = 0; i < dBetaVals.length; i += 1) {
      sumDB += dBetaVals[i];
      sumX += pathYawVals[i];
      sumY += obsYawVals[i];
    }
    meanAbsDBeta = sumDB / dBetaVals.length;
    const meanX = sumX / dBetaVals.length;
    const meanY = sumY / dBetaVals.length;
    let num = 0;
    let denX = 0;
    let denY = 0;
    for (let i = 0; i < dBetaVals.length; i += 1) {
      const dx = pathYawVals[i] - meanX;
      const dy = obsYawVals[i] - meanY;
      num += dx * dy;
      denX += dx * dx;
      denY += dy * dy;
    }
    cYC = denX * denY > 1e-12 ? num / Math.sqrt(denX * denY) : 1;
    dBetaVals.sort((a, b) => a - b);
    p90AbsDBeta = dBetaVals[Math.floor(dBetaVals.length * 0.9)];
    const fMean = clamp((meanAbsDBeta - 0.065) / 0.035, 0, 1);
    const fP90 = clamp((p90AbsDBeta - 0.155) / 0.075, 0, 1);
    const fCorr = clamp((0.895 - cYC) / 0.065, 0, 1);
    looseSurfaceFactor = clamp(0.45 * fMean + 0.35 * fP90 + 0.20 * fCorr, 0, 1);
  }

  latGs.sort((a, b) => a - b);
  brkGs.sort((a, b) => a - b);
  const p90LatG = latGs.length ? latGs[Math.floor(latGs.length * 0.9)] : 0;
  const p75BrkG = brkGs.length ? brkGs[Math.floor(brkGs.length * 0.75)] : 0;

  // Demo sideslip trajectory betaRef(s) via complementary steady-state ODE
  const kLatSS = clamp((p90LatG || 1.15) * 27.5, 24.0, 42.0);
  const betaRef = new Float64Array(nPts);
  let maxBetaRefDeg = 0;
  let b = 0;
  for (let i = 1; i < nPts; i += 1) {
    const p = pts[i];
    const pv = pts[i - 1];
    const vMid = 0.5 * (p.vRef + pv.vRef);
    const kMid = 0.5 * (p.curvature + pv.curvature);
    const rMid = 0.5 * (p.yawRateRef + pv.yawRateRef);
    const dt = (p.s - pv.s) / Math.max(2, vMid);
    const isStr =
      Math.abs(p.curvature) < 0.0012 &&
      Math.abs(p.yawRateRef) < 0.06 &&
      Math.abs(p.steerRef) < 0.15;
    const bSS = isStr ? 0 : clamp((vMid * vMid * kMid) / kLatSS, -0.45, 0.45);
    const leak = isStr ? 1.5 : 0.14;
    const e = Math.exp(-leak * dt);
    const drive = (rMid - vMid * kMid) / leak;
    b = clamp(b * e + (bSS + drive) * (1 - e), -0.75, 0.75);
    betaRef[i] = b;
    const deg = Math.abs(b) * (180 / Math.PI);
    if (deg > maxBetaRefDeg) maxBetaRefDeg = deg;
  }

  // Elevation slope, vertical curvature, crests/jumps
  const slope = new Float64Array(nPts);
  const d2y = new Float64Array(nPts);
  const aVert = new Float64Array(nPts);
  const wIdx = Math.max(2, Math.round(5.0 / stepM));
  const spanVert = wIdx * stepM;
  const crests = [];
  let inCrest = null;
  let minY = Infinity;
  let maxY = -Infinity;

  for (let i = 0; i < nPts; i += 1) {
    const p = pts[i];
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
    const k = nPts > 2 * wIdx + 1 ? clamp(i, wIdx, nPts - 1 - wIdx) : i;
    if (k >= wIdx && k + wIdx < nPts) {
      const dy1 = (pts[k].y - pts[k - wIdx].y) / spanVert;
      const dy2 = (pts[k + wIdx].y - pts[k].y) / spanVert;
      slope[i] = 0.5 * (dy1 + dy2);
      d2y[i] = (dy2 - dy1) / spanVert;
      aVert[i] = p.vRef * p.vRef * d2y[i];
    }
    if (aVert[i] < -4.0) {
      if (!inCrest) {
        inCrest = {
          sStart: p.s,
          sEnd: p.s,
          sPeak: p.s,
          minAVert: aVert[i],
          vKmh: p.vRef * 3.6,
        };
      } else {
        inCrest.sEnd = p.s;
        if (aVert[i] < inCrest.minAVert) {
          inCrest.minAVert = aVert[i];
          inCrest.sPeak = p.s;
          inCrest.vKmh = p.vRef * 3.6;
        }
      }
    } else if (inCrest) {
      crests.push(inCrest);
      inCrest = null;
    }
  }
  if (inCrest) crests.push(inCrest);

  // Dirt longitudinal regression (falls back to S-5 calibrated defaults if insufficient samples)
  let longCoef = [1.047, 2.276, -9.676, -0.217, -19.969, -0.263, -1.504];
  const longRows = [];
  for (let i = 10; i < nPts - 10; i += 2) {
    const p0 = pts[i - 4];
    const p1 = pts[i + 4];
    const p = pts[i];
    const ds = p1.s - p0.s;
    if (ds < 1 || p.s > profile.totalLengthM * 0.92) continue;
    const aDemo = (p1.vRef ** 2 - p0.vRef ** 2) / (2 * ds);
    const aNoSlope = aDemo + 9.81 * clamp(slope[i], -0.25, 0.25);
    longRows.push({
      v: p.vRef,
      thr: p.throttleRef,
      brk: p.brakeRef,
      s2b: Math.sin(betaRef[i]) ** 2,
      w2: Math.min(6, p.steerRef * p.steerRef),
      aNoSlope,
    });
  }
  if (looseSurfaceFactor >= 0.35 && longRows.length >= 100) {
    const fit = solveOls(
      longRows,
      (r) => [r.thr, r.thr * (30 / Math.max(15, r.v)), r.brk, (r.v * r.v) / 1000, r.s2b, r.w2, 1],
      (r) => r.aNoSlope
    );
    if (fit.r2 > 0.35 && fit.coef[2] < -3.0) {
      longCoef = fit.coef;
    }
  }

  // Smooth banking/surface residuals for calibrated dirt physics simulation
  const rawBank = new Float64Array(nPts);
  const rawRS = new Float64Array(nPts);
  const rawLS = new Float64Array(nPts);
  const [cThr, cThrV, cBrk, cV2, cB2, cW2, c0] = longCoef;

  for (let i = 0; i < nPts; i += 1) {
    const p = pts[i];
    const nl = clamp(1 + aVert[i] / 9.81, 0.10, 1.55);
    const uDemo = clamp(
      (0.622 * p.yawRateRef + (0.615 + 1.352 * p.throttleRef) * betaRef[i]) /
        Math.max(1.2, 2.309 - 0.532 * (p.vRef / 30)),
      -1,
      1
    );
    const ayFlat =
      nl *
      ((8.785 + 1.498 * p.throttleRef) * Math.tanh(betaRef[i] / 0.30) +
        2.217 * uDemo -
        0.203 * p.steerRef);
    rawBank[i] = clamp(p.vRef * p.vRef * p.curvature - ayFlat, -4.5, 4.5);
    const rFlat =
      (4.0 * Math.tanh(p.steerRef / 1.3) - 0.6 * Math.tanh(betaRef[i] / 0.35)) / 6.0;
    rawRS[i] = clamp(p.yawRateRef - rFlat, -0.35, 0.35);

    const pA = pts[Math.max(0, i - 4)];
    const pB = pts[Math.min(nPts - 1, i + 4)];
    const ds = Math.max(0.5, pB.s - pA.s);
    const aDemo = (pB.vRef ** 2 - pA.vRef ** 2) / (2 * ds);
    const af = Math.min(1, nl);
    const aModel =
      af *
        (p.throttleRef * (cThr + cThrV * (30 / Math.max(15, p.vRef))) +
          p.brakeRef * cBrk +
          cB2 * Math.sin(betaRef[i]) ** 2 +
          cW2 * Math.min(6, p.steerRef * p.steerRef)) +
      cV2 * ((p.vRef * p.vRef) / 1000) +
      c0 -
      9.81 * clamp(slope[i], -0.25, 0.25);
    rawLS[i] = clamp(aDemo - aModel, -2.5, 2.5);
  }

  const aBank = new Float64Array(nPts);
  const rSurf = new Float64Array(nPts);
  const aLongSurf = new Float64Array(nPts);
  const smWin = Math.max(2, Math.round(5.0 / stepM));
  for (let i = 0; i < nPts; i += 1) {
    let sb = 0;
    let sr = 0;
    let sl = 0;
    let cnt = 0;
    const j0 = Math.max(0, i - smWin);
    const j1 = Math.min(nPts - 1, i + smWin);
    for (let j = j0; j <= j1; j += 1) {
      sb += rawBank[j];
      sr += rawRS[j];
      sl += rawLS[j];
      cnt += 1;
    }
    aBank[i] = sb / cnt;
    rSurf[i] = sr / cnt;
    aLongSurf[i] = sl / cnt;
  }

  return {
    looseSurfaceFactor,
    cYC,
    meanAbsDBeta,
    p90AbsDBeta,
    p90LatG,
    p75BrkG,
    maxBetaRefDeg,
    elevationSpanM: Number.isFinite(maxY - minY) ? maxY - minY : 0,
    crests,
    betaRef,
    slope,
    d2y,
    aVert,
    aBank,
    rSurf,
    aLongSurf,
    longCoef,
  };
}

/**
 * 60Hz closed-loop 4WD gravel rally simulator calibrated against S-5 PS5 telemetry.
 */
export function runDirtSim(profile, controller, opts = {}) {
  const { trajectory } = loadGt7Modules();
  const { projectToTrack } = trajectory;

  const pts = profile.points;
  const stepM = Math.max(0.1, profile.sampleStepM || 0.5);
  const kin = opts.kinematics || analyzeTrackKinematics(profile);
  const dt = 1 / 60;
  const latFrames = Math.max(1, Math.round((opts.latencyMs ?? 45) / (dt * 1000)));
  const gripScale = opts.gripScale ?? 1.0;
  const yawGainScale = opts.yawGainScale ?? 1.0;
  const restoreScale = opts.restoreScale ?? 1.0;
  const tauU = opts.tauU ?? 0.0;
  const cR = opts.cR ?? 0.622;
  const bankScale = opts.bankScale ?? 1.0;
  const longSurfScale = opts.longSurfScale ?? 1.0;
  const noise = opts.noise ?? 0.0;
  const initEy = opts.initEy ?? 0.0;
  const maxOffTrackM = opts.maxOffTrackM ?? 8.5;
  const maxSec = opts.maxSec ?? 130;
  const randn = makeRng(opts.seed ?? 42);

  let x;
  let z;
  let v;
  let psiV;
  let beta;
  let r;
  let wRot;
  let wRate = 0;
  let gear;
  let rpm = 6500;
  let lastIdx = 0;
  let uLagState = opts.startPt ? -(opts.startPt.st ?? 0) : 0;

  if (opts.startPt) {
    const sp = trajectory.sampleAtS(profile, opts.startPt.s);
    x = sp.x + opts.startPt.ey * sp.tz;
    z = sp.z - opts.startPt.ey * sp.tx;
    v = opts.startPt.v / 3.6;
    psiV = Math.atan2(sp.tx, sp.tz) + (opts.startPt.ep * Math.PI) / 180;
    beta = ((opts.startPt.slipDeg ?? 0) * Math.PI) / 180;
    r = opts.startPt.yaw ?? 0;
    wRot = opts.startPt.wRot ?? 0;
    gear = opts.startPt.g || 3;
    rpm = opts.startPt.rpm || 5200;
    lastIdx = Math.round(opts.startPt.s / stepM);
  } else {
    const p0 = pts[0];
    x = p0.x + initEy * p0.tz;
    z = p0.z - initEy * p0.tx;
    v = Math.max(1.0, p0.vRef);
    psiV = Math.atan2(p0.tx, p0.tz);
    beta = 0;
    r = p0.yawRateRef;
    wRot = p0.steerRef;
    gear = p0.gearRef || 3;
  }

  let prevBtn = 0;
  let prevSt = opts.startPt?.st ?? 0;
  let sumDStSq = 0;
  let satCount = 0;
  const cmdQ = Array.from({ length: latFrames }, () => ({
    st: opts.startPt?.st ?? 0,
    r2: opts.startPt?.r2 !== undefined ? opts.startPt.r2 / 255 : 1,
    l2: 0,
    btn: 0,
  }));

  controller.reset?.();
  const effStart = controller.getEffectiveStartS();
  const effFinish = opts.endS ?? controller.getEffectiveFinishS();
  let startMs = null;
  let finishMs = null;
  let maxAbsEy = 0;
  let sumSqEy = 0;
  let nSteps = 0;
  let maxSlipDeg = 0;
  let minV = Infinity;
  let failReason = null;
  let maxS = 0;
  let worstS = 0;
  const guards = { C: 0, O: 0, B: 0, W: 0, S: 0, T: 0, A: 0 };
  const trace = [];
  const gearMaxV = [0, 17, 27.5, 39.0, 50.0, 62.0, 75.0];
  const [cThr, cThrV, cBrk, cV2, cB2, cW2, c0] = kin.longCoef;

  for (let step = 0; step < 60 * maxSec; step += 1) {
    const tMs = step * dt * 1000;
    const vx = v * Math.sin(psiV);
    const vz = v * Math.cos(psiV);
    const proj = projectToTrack(profile, x, z, lastIdx);
    lastIdx = proj.index;

    const slope = sampleArr(kin.slope, proj.s, stepM);
    const d2y = sampleArr(kin.d2y, proj.s, stepM);
    const aBank = bankScale * sampleArr(kin.aBank, proj.s, stepM);
    const aLongSurf = longSurfScale * sampleArr(kin.aLongSurf, proj.s, stepM);
    const normalLoad = clamp(1.0 + (v * v * d2y) / 9.81, 0.10, 1.55);
    const airFactor = Math.min(1.0, normalLoad);

    const appPrev = cmdQ[0];
    const rearSlip =
      airFactor < 0.25
        ? 0.28 * appPrev.r2
        : Math.max(
            0,
            0.04 +
              (0.09 / gripScale) * appPrev.r2 * (1 + Math.abs(beta) * 1.4) -
              0.03 * Math.min(1, v / 35)
          );

    const nW = noise ? randn() * 0.06 * noise : 0;
    const nR = noise ? randn() * 0.05 * noise : 0;
    const nB = noise ? randn() * 0.03 * noise : 0;

    const frame = {
      receivedAtMs: tMs,
      packetLength: 316,
      packetFormat: "B",
      xorKeyHex: "0xDEADBEEF",
      packageId: step + 1,
      carCode: profile.carCode,
      posX: x,
      posY: proj.refY,
      posZ: z,
      velX: vx,
      velY: 0,
      velZ: vz,
      rotX: 0,
      rotY: 0,
      rotZ: 0,
      rotW: 1,
      angVelX: 0,
      angVelY: r + nR,
      angVelZ: 0,
      bodyHeight: 0.2,
      rpm,
      minAlertRpm: 7000,
      maxAlertRpm: 7800,
      speedMps: v,
      lapCount: 0,
      totalLaps: 1,
      bestLapTimeMs: -1,
      lastLapTimeMs: -1,
      timeOfDayMs: 0,
      currentGear: gear,
      suggestedGear: gear,
      throttle: appPrev.r2,
      brake: appPrev.l2,
      throttleRaw: Math.round(appPrev.r2 * 255),
      brakeRaw: Math.round(appPrev.l2 * 255),
      wheelRps: [0, 0, 0, 0],
      wheelRadius: [0.33, 0.33, 0.33, 0.33],
      wheelSpeedMps: [v, v, v, v],
      wheelSlipFront: -0.18 * appPrev.l2,
      wheelSlipRear: rearSlip,
      flags: {
        raw: 0x0019,
        inRace: true,
        paused: false,
        loading: false,
        inGear: true,
        hasTurbo: true,
        revLimiter: rpm > 7600,
        handbrake: false,
        lightsOn: false,
        asmActive: false,
        tcsActive: false,
      },
      planarSpeedMps: v,
      headingRad: psiV,
      bodySlipRad: beta + nB,
      wheelRotation: wRot + nW,
      steeringAngularVelocity: wRate,
    };

    const res = controller.step(frame);
    const dbg = res.debug;
    const out = res.output;
    const stNow = out.leftX / 32767;
    sumDStSq += (stNow - prevSt) ** 2;
    if (Math.abs(stNow) > 0.98) satCount += 1;
    prevSt = stNow;
    cmdQ.push({
      st: stNow,
      r2: out.r2State / 255,
      l2: out.l2State / 255,
      btn: out.buttons,
    });
    const app = cmdQ.shift();

    if (startMs === null && dbg.s >= Math.max(0.5, effStart)) startMs = tMs;
    if (dbg.s > maxS) maxS = dbg.s;
    if (Math.abs(dbg.lateralErrorM) > maxAbsEy) {
      maxAbsEy = Math.abs(dbg.lateralErrorM);
      worstS = dbg.s;
    }
    sumSqEy += dbg.lateralErrorM * dbg.lateralErrorM;
    nSteps += 1;
    const slipDeg = Math.abs(beta) * (180 / Math.PI);
    if (slipDeg > maxSlipDeg) maxSlipDeg = slipDeg;
    if (v * 3.6 < minV) minV = v * 3.6;
    for (const ch of dbg.guardFlags || "") {
      if (guards[ch] !== undefined) guards[ch] += 1;
    }

    if (opts.recordTrace && step % (opts.traceEvery ?? 15) === 0) {
      trace.push({
        s: dbg.s,
        vKmh: v * 3.6,
        vRefKmh: dbg.vRefMps * 3.6,
        ey: dbg.lateralErrorM,
        epDeg: dbg.headingErrorRad * (180 / Math.PI),
        wRot,
        wTgt: dbg.targetWheelRad,
        yaw: r,
        slipDeg: beta * (180 / Math.PI),
        st: stNow,
        r2: out.r2State,
        l2: out.l2State,
        g: gear,
        grd: dbg.guardFlags || "",
      });
    }

    if (Math.abs(dbg.lateralErrorM) > maxOffTrackM) {
      failReason = `OFFTRACK s=${dbg.s.toFixed(0)}m ey=${dbg.lateralErrorM.toFixed(2)}m`;
      break;
    }
    if (dbg.s >= effFinish) {
      finishMs = tMs;
      break;
    }

    if ((app.btn & 1) && !(prevBtn & 1)) gear = Math.min(6, gear + 1);
    if ((app.btn & 4) && !(prevBtn & 4)) gear = Math.max(1, gear - 1);
    prevBtn = app.btn;

    const u = -app.st;
    const uLag =
      tauU > 0.001
        ? uLagState + (u - uLagState) * (1 - Math.exp(-dt / tauU))
        : u;
    uLagState = uLag;
    const prevW = wRot;
    const dw =
      -1.643 * wRot +
      (11.06 - 0.186 * v) * uLag -
      0.709 * beta -
      0.971 * r;
    wRot = clamp(wRot + dw * dt, -3.14, 3.14);
    wRate = (wRot - prevW) / dt;

    const ay =
      normalLoad *
        gripScale *
        ((8.785 + 1.498 * app.r2) * Math.tanh(beta / 0.30) +
          2.217 * uLag -
          0.203 * wRot) +
      aBank * airFactor;
    const psiVDot = ay / Math.max(4.0, v);
    const dr =
      -cR * r +
      airFactor *
        gripScale *
        (yawGainScale * (2.309 - 0.532 * (v / 30)) * uLag -
          restoreScale * (0.615 + 1.352 * app.r2) * beta -
          0.091 * wRot);
    r += dr * dt;
    beta = clamp(beta + (r - psiVDot) * dt, -1.1, 1.1);
    psiV += psiVDot * dt;

    const gMaxV = gearMaxV[gear] || 50;
    rpm = clamp(1500 + clamp(v / gMaxV, 0.15, 1.15) * 6000, 1500, 8200);
    const revCut = rpm > 7900 ? 0.15 : 1.0;
    const aLong =
      airFactor *
        (app.r2 * revCut * (cThr + cThrV * (30 / Math.max(15, v))) +
          app.l2 * cBrk +
          cB2 * Math.sin(beta) ** 2 +
          cW2 * Math.min(6, wRot * wRot)) +
      cV2 * ((v * v) / 1000) +
      c0 -
      9.81 * clamp(slope, -0.25, 0.25) +
      aLongSurf * airFactor;
    v = Math.max(2.0, v + aLong * dt);
    x += v * Math.sin(psiV) * dt;
    z += v * Math.cos(psiV) * dt;
  }

  return {
    surface: "dirt",
    ok: finishMs !== null,
    lapSec: finishMs !== null && startMs !== null ? (finishMs - startMs) / 1000 : null,
    maxS,
    maxAbsEy,
    worstS,
    rmsEy: Math.sqrt(sumSqEy / Math.max(1, nSteps)),
    maxSlipDeg,
    minVKmh: minV === Infinity ? 0 : minV,
    rmsDSt: Math.sqrt(sumDStSq / Math.max(1, nSteps)),
    satPct: (100 * satCount) / Math.max(1, nSteps),
    failReason,
    guards,
    trace,
  };
}

/**
 * 60Hz closed-loop tarmac/wet simulator using the Demo's own steering-to-yaw gain,
 * DualSense speed-sensitive steering lock, Packet-B wheelRotation lag, and latency queue.
 */
export function runTarmacSim(profile, controller, opts = {}) {
  const { trajectory } = loadGt7Modules();
  const { projectToTrack, sampleAtS } = trajectory;

  const pts = profile.points;
  const dt = 1 / 60;
  const latFrames = Math.max(1, Math.round((opts.latencyMs ?? 45) / (dt * 1000)));
  const gripScale = opts.gripScale ?? 1.0;
  const wScaleMult = opts.wScaleMult ?? 1.0;
  const tauSteer = opts.tauSteer ?? 0.24;
  const maxOffTrackM = opts.maxOffTrackM ?? 8.5;
  const maxSec = opts.maxSec ?? 160;
  const noise = opts.noise ?? 0.0;
  const initEy = opts.initEy ?? 0.0;
  const randn = makeRng(opts.seed ?? 42);

  // Estimate per-speed-bin steering-to-yaw gain directly from Demo telemetry
  // so low-speed hairpins and high-speed sweepers both match real car response.
  const binSize = 10; // m/s
  const numBins = 12;
  const globalRatios = [];
  const binRatios = Array.from({ length: numBins }, () => []);
  for (const p of pts) {
    if (
      p.vRef > 5 &&
      Math.abs(p.steerRef) > 0.18 &&
      Math.abs(p.yawRateRef) > 0.10 &&
      p.steerRef * p.yawRateRef > 0
    ) {
      const ratio = clamp(Math.abs(p.yawRateRef) / Math.abs(p.steerRef), 0.15, 1.35);
      globalRatios.push(ratio);
      const b = clamp(Math.floor(p.vRef / binSize), 0, numBins - 1);
      binRatios[b].push(ratio);
    }
  }
  globalRatios.sort((a, b) => a - b);
  const globalMedKYaw =
    globalRatios.length >= 10 ? globalRatios[Math.floor(globalRatios.length * 0.5)] : 0.36;
  const kYawByBin = new Float64Array(numBins);
  for (let b = 0; b < numBins; b += 1) {
    if (binRatios[b].length >= 8) {
      binRatios[b].sort((a, c) => a - c);
      kYawByBin[b] = binRatios[b][Math.floor(binRatios[b].length * 0.5)];
    } else {
      kYawByBin[b] = -1;
    }
  }
  const getKYawW = (spd) => {
    const b = clamp(Math.floor(spd / binSize), 0, numBins - 1);
    if (kYawByBin[b] > 0) return kYawByBin[b];
    for (let d = 1; d < numBins; d += 1) {
      if (b - d >= 0 && kYawByBin[b - d] > 0) return kYawByBin[b - d];
      if (b + d < numBins && kYawByBin[b + d] > 0) return kYawByBin[b + d];
    }
    return globalMedKYaw;
  };

  // Estimate peak tire lateral accel for realistic tarmac curvature tracking
  let maxLatG = 1.3;
  for (const p of pts) {
    const lg = (p.vRef * p.vRef * Math.abs(p.curvature)) / 9.81;
    if (lg > maxLatG && lg < 4.5) maxLatG = lg;
  }
  const maxLatAccel = maxLatG * 9.81 * 1.15 * gripScale;

  // Build per-speed-bin peak |steerRef| envelope from Demo so runTarmacSim reflects
  // the actual car's steering authority instead of starving high-lock cars.
  const demoMaxWByBin = new Float64Array(numBins);
  for (let b = 0; b < numBins; b += 1) {
    demoMaxWByBin[b] = estimateDualSenseMaxWheelRad(b * binSize + 5);
  }
  for (const p of pts) {
    const b = clamp(Math.floor(p.vRef / binSize), 0, numBins - 1);
    if (Math.abs(p.steerRef) > demoMaxWByBin[b]) {
      demoMaxWByBin[b] = Math.min(3.4, Math.abs(p.steerRef));
    }
  }
  const getCarMaxW = (spd) => {
    const b = clamp(Math.floor(spd / binSize), 0, numBins - 1);
    return Math.max(estimateDualSenseMaxWheelRad(spd), demoMaxWByBin[b]);
  };
  const p0 = pts[0];
  let x = p0.x + initEy * p0.tz;
  let z = p0.z - initEy * p0.tx;
  let v = Math.max(profile.isStandingStart ? 1.5 : p0.vRef, 1.5);
  let psiV = Math.atan2(p0.tx, p0.tz);
  let r = p0.yawRateRef;
  let wRot = p0.steerRef;
  let wRate = 0;
  let wLagReport = p0.steerRef;
  let gear = Math.max(1, p0.gearRef || 1);
  let rpm = 5500;
  let prevSt = 0;
  let sumDStSq = 0;
  let satCount = 0;
  let prevBtn = 0;
  const cmdQ = Array.from({ length: latFrames }, () => ({
    st: 0,
    r2: 1,
    l2: 0,
    btn: 0,
  }));

  controller.reset?.();
  const effStart = controller.getEffectiveStartS();
  const effFinish = controller.getEffectiveFinishS();
  let startMs = null;
  let finishMs = null;
  let maxAbsEy = 0;
  let sumSqEy = 0;
  let nSteps = 0;
  let failReason = null;
  let maxS = 0;
  let worstS = 0;
  let lastIdx = 0;
  const guards = { C: 0, O: 0, B: 0, W: 0, S: 0, T: 0, A: 0 };
  const trace = [];
  const maxBrkDecel = controller.getMaxBrakeDecelMps2();

  for (let step = 0; step < 60 * maxSec; step += 1) {
    const tMs = step * dt * 1000;
    const vx = v * Math.sin(psiV);
    const vz = v * Math.cos(psiV);
    const proj = projectToTrack(profile, x, z, lastIdx);
    lastIdx = proj.index;

    const appPrev = cmdQ[0];
    const rearSlip = Math.max(0, 0.02 + (0.04 / gripScale) * appPrev.r2);
    const frontSlip = -0.14 * appPrev.l2;
    const nW = noise ? randn() * 0.04 * noise : 0;
    const nR = noise ? randn() * 0.03 * noise : 0;

    const frame = {
      receivedAtMs: tMs,
      packetLength: 316,
      packetFormat: profile.packetFormat === "A" ? "A" : "B",
      xorKeyHex: "0xDEADBEEF",
      packageId: step + 1,
      carCode: profile.carCode,
      posX: x,
      posY: proj.refY,
      posZ: z,
      velX: vx,
      velY: 0,
      velZ: vz,
      rotX: 0,
      rotY: 0,
      rotZ: 0,
      rotW: 1,
      angVelX: 0,
      angVelY: r + nR,
      angVelZ: 0,
      bodyHeight: 0.1,
      rpm,
      minAlertRpm: Math.max(4500, profile.estimatedShiftRpm),
      maxAlertRpm: Math.max(5200, profile.estimatedShiftRpm + 700),
      speedMps: v,
      lapCount: 0,
      totalLaps: 1,
      bestLapTimeMs: -1,
      lastLapTimeMs: -1,
      timeOfDayMs: 0,
      currentGear: gear,
      suggestedGear: gear,
      throttle: appPrev.r2,
      brake: appPrev.l2,
      throttleRaw: Math.round(appPrev.r2 * 255),
      brakeRaw: Math.round(appPrev.l2 * 255),
      wheelRps: [0, 0, 0, 0],
      wheelRadius: [0.33, 0.33, 0.33, 0.33],
      wheelSpeedMps: [v, v, v, v],
      wheelSlipFront: frontSlip,
      wheelSlipRear: rearSlip,
      flags: {
        raw: 0x0019,
        inRace: true,
        paused: false,
        loading: false,
        inGear: true,
        hasTurbo: false,
        revLimiter: false,
        handbrake: false,
        lightsOn: false,
        asmActive: false,
        tcsActive: false,
      },
      planarSpeedMps: v,
      headingRad: psiV,
      bodySlipRad: clamp(r * 0.04, -0.15, 0.15),
      wheelRotation: profile.hasSteeringField ? wLagReport + nW : undefined,
      steeringAngularVelocity: profile.hasSteeringField ? wRate : undefined,
    };

    const res = controller.step(frame);
    const dbg = res.debug;
    const out = res.output;
    const stNow = out.leftX / 32767;
    sumDStSq += (stNow - prevSt) ** 2;
    if (Math.abs(stNow) > 0.98) satCount += 1;
    prevSt = stNow;
    cmdQ.push({
      st: stNow,
      r2: out.r2State / 255,
      l2: out.l2State / 255,
      btn: out.buttons,
    });
    const app = cmdQ.shift();

    if (startMs === null && dbg.s >= Math.max(0.5, effStart)) startMs = tMs;
    if (dbg.s > maxS) maxS = dbg.s;
    if (Math.abs(dbg.lateralErrorM) > maxAbsEy) {
      maxAbsEy = Math.abs(dbg.lateralErrorM);
      worstS = dbg.s;
    }
    sumSqEy += dbg.lateralErrorM * dbg.lateralErrorM;
    nSteps += 1;
    for (const ch of dbg.guardFlags || "") {
      if (guards[ch] !== undefined) guards[ch] += 1;
    }

    if (opts.recordTrace && step % (opts.traceEvery ?? 15) === 0) {
      trace.push({
        s: dbg.s,
        vKmh: v * 3.6,
        vRefKmh: dbg.vRefMps * 3.6,
        ey: dbg.lateralErrorM,
        epDeg: dbg.headingErrorRad * (180 / Math.PI),
        wRot: wLagReport,
        wTgt: dbg.targetWheelRad,
        yaw: r,
        slipDeg: (frame.bodySlipRad || 0) * (180 / Math.PI),
        st: stNow,
        r2: out.r2State,
        l2: out.l2State,
        g: gear,
        grd: dbg.guardFlags || "",
      });
    }

    if (Math.abs(dbg.lateralErrorM) > maxOffTrackM) {
      failReason = `OFFTRACK s=${dbg.s.toFixed(0)}m ey=${dbg.lateralErrorM.toFixed(2)}m`;
      break;
    }
    if (dbg.s >= effFinish) {
      finishMs = tMs;
      break;
    }

    if ((app.btn & 1) && !(prevBtn & 1)) gear = Math.min(8, gear + 1);
    if ((app.btn & 4) && !(prevBtn & 4)) gear = Math.max(1, gear - 1);
    prevBtn = app.btn;

    // Tarmac chassis steering & yaw response
    const u = -app.st;
    const baseMaxW = getCarMaxW(v) * wScaleMult;
    const wTarget = baseMaxW * Math.sign(u) * Math.pow(Math.abs(u), 1.05);
    const prevW = wLagReport;
    wRot += (wTarget - wRot) * (1 - Math.exp(-dt / Math.max(0.08, tauSteer * 0.45)));
    wLagReport += (wTarget - wLagReport) * (1 - Math.exp(-dt / tauSteer));
    wRate = (wLagReport - prevW) / dt;

    // Yaw tracks speed-dependent bicycle gain kYawW(v) * wRot clamped by tire lateral grip
    const rMax = maxLatAccel / Math.max(6.0, v);
    const rTarget = clamp(getKYawW(v) * wRot, -rMax, rMax);
    r += (rTarget - r) * (1 - Math.exp(-dt / 0.11));
    psiV += r * dt;

    // Longitudinal: match demo acceleration capability when throttle=1, decel on brake
    const pA = sampleAtS(profile, proj.s);
    const pB = sampleAtS(profile, Math.min(profile.totalLengthM, proj.s + 6));
    const dsDemo = Math.max(0.5, pB.s - pA.s);
    const aDemo = (pB.vRef ** 2 - pA.vRef ** 2) / (2 * dsDemo);
    const maxAccel = Math.max(3.8, aDemo > 0 && pA.throttleRef > 0.5 ? aDemo * 1.15 : 4.8);
    const aLong =
      app.r2 * maxAccel * (1 - clamp((v - pA.vRef - 2.0) / 30.0, 0, 0.5)) -
      app.l2 * maxBrkDecel * gripScale -
      0.0004 * v * v;
    v = Math.max(1.5, v + aLong * dt);
    rpm = clamp(
      pA.vRef > 2 ? (v / Math.max(2, pA.vRef)) * profile.estimatedShiftRpm * 0.85 : 3000,
      1500,
      profile.estimatedShiftRpm * 1.05
    );
    x += v * Math.sin(psiV) * dt;
    z += v * Math.cos(psiV) * dt;
  }

  return {
    surface: "tarmac",
    ok: finishMs !== null,
    lapSec: finishMs !== null && startMs !== null ? (finishMs - startMs) / 1000 : null,
    maxS,
    maxAbsEy,
    worstS,
    rmsEy: Math.sqrt(sumSqEy / Math.max(1, nSteps)),
    maxSlipDeg: 0,
    minVKmh: 0,
    rmsDSt: Math.sqrt(sumDStSq / Math.max(1, nSteps)),
    satPct: (100 * satCount) / Math.max(1, nSteps),
    failReason,
    guards,
    trace,
  };
}

/**
 * Runs the appropriate closed-loop simulator (dirt or tarmac) based on opts.surface or auto-detection.
 */
export function runClosedLoopSim(profile, controller, opts = {}) {
  const mode = opts.surface || "auto";
  if (mode === "dirt") {
    return runDirtSim(profile, controller, opts);
  }
  if (mode === "tarmac") {
    return runTarmacSim(profile, controller, opts);
  }
  const lf = controller.getLooseSurfaceFactor?.() ?? 0;
  return lf >= 0.35
    ? runDirtSim(profile, controller, opts)
    : runTarmacSim(profile, controller, opts);
}

/**
 * Standard 18-case dirt torture suite matching the S-5 validation matrix.
 */
export const DIRT_STRESS_SCENARIOS = [
  ["Nominal (45ms)", {}],
  ["Sensor Noise 1.0x", { noise: 1.0 }],
  ["Noise 1.5x + 80ms", { noise: 1.5, latencyMs: 80 }],
  ["Start Offset +2.0m", { initEy: 2.0 }],
  ["Start Offset -2.0m", { initEy: -2.0 }],
  ["Low Grip 0.85x", { gripScale: 0.85 }],
  ["Low Grip 0.78x", { gripScale: 0.78 }],
  ["High Grip 1.15x", { gripScale: 1.15 }],
  ["No LongSurf Residual (0x)", { longSurfScale: 0.0 }],
  ["Zero Bank/Surf (0.0x)", { bankScale: 0.0 }],
  ["Bank/Surf 1.35x", { bankScale: 1.35 }],
  ["YawGain 0.70x", { yawGainScale: 0.70 }],
  ["YawGain 1.35x", { yawGainScale: 1.35 }],
  ["Restore 1.40x", { restoreScale: 1.40 }],
  ["Restore 0.60x", { restoreScale: 0.60 }],
  ["High Latency (120ms)", { latencyMs: 120 }],
  ["Actuator Lag (tauU=0.15s)", { tauU: 0.15 }],
  [
    "LowGrip85+Lat80+HalfBank",
    { gripScale: 0.85, latencyMs: 80, bankScale: 0.5 },
  ],
];

export const TARMAC_STRESS_SCENARIOS = [
  ["Nominal (calibrated)", {}],
  ["Sensor Noise 1.0x", { noise: 1.0 }],
  ["Start Offset +1.5m", { initEy: 1.5 }],
  ["Start Offset -1.5m", { initEy: -1.5 }],
  ["Low Grip 0.85x", { gripScale: 0.85 }],
  ["High Latency (90ms)", { latencyMs: 90 }],
  ["Slow Steer (tau=0.40)", { tauSteer: 0.40 }],
];
