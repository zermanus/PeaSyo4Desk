import {
  detectEffectiveFinishS,
  detectEffectiveStartS,
  projectToTrack,
  sampleAtS,
} from "./trajectory";
import { ResidualMlp, SEGMENT_LENGTH_M } from "./residualMlp";
import type {
  AutopilotConfig,
  Gt7ControllerOutput,
  Gt7TelemetryFrame,
  SegmentTrim,
  TrackProfile,
} from "./types";

// Controller button bitmasks matching peasyo-lib
export const GT7_BUTTONS = {
  CROSS: 1 << 0,
  MOON: 1 << 1,
  BOX: 1 << 2,
  PYRAMID: 1 << 3,
  DPAD_LEFT: 1 << 4,
  DPAD_RIGHT: 1 << 5,
  DPAD_UP: 1 << 6,
  DPAD_DOWN: 1 << 7,
  L1: 1 << 8,
  R1: 1 << 9,
  OPTIONS: 1 << 12,
};

export interface ControllerStepDebug {
  s: number;
  lateralErrorM: number;
  rawLateralErrorM?: number;
  headingErrorRad: number;
  curvature: number;
  vRefMps: number;
  vTargetMps: number;
  steerCmd: number; // DualSense stick leftX normalized (-1 = LEFT, +1 = RIGHT)
  throttleCmd: number; // 0..1
  brakeCmd: number; // 0..1
  deltaSteerMlp: number;
  deltaPedalMlp: number;
  wheelRotation?: number;
  targetWheelRad?: number;
  wheelRate?: number;
  yawRate: number;
  bodySlipDeg?: number;
  guardFlags: string;
  shiftAction: "none" | "up" | "down";
  shiftNoEffectWarning: boolean;
  measuredLatencyMs: number | null;
  latencyJitterMs: number | null;
  steeringSignWarning: boolean;
}

export interface ControllerStepResult {
  output: Gt7ControllerOutput;
  debug: ControllerStepDebug;
}

const clamp = (value: number, min: number, max: number): number => {
  return value < min ? min : value > max ? max : value;
};

export const wrapAngleRad = (angle: number): number => {
  let a = angle;
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
};

export const neutralControllerOutput = (): Gt7ControllerOutput => ({
  buttons: 0,
  l2State: 0,
  r2State: 0,
  leftX: 0,
  leftY: 0,
  rightX: 0,
  rightY: 0,
});

const MAX_STEER_SLEW_PER_FRAME = 0.34;
const MAX_BRAKE_DECEL_MPS2 = 8.8;
const SHIFT_HOLD_MS = 75;
const SHIFT_COOLDOWN_MS = 220;
const MLP_MAX_DELTA_STEER = 0.28;
const MLP_MAX_DELTA_PEDAL = 0.25;

// Calibrated from real PS5 DualSense full-lock telemetry across S-2, S-1, and IA-10.
const DUALSENSE_WHEEL_LOCK_TABLE: ReadonlyArray<readonly [number, number]> = [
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

const estimateDualSenseMaxWheelRad = (speedMps: number): number => {
  for (let k = 1; k < DUALSENSE_WHEEL_LOCK_TABLE.length; k += 1) {
    const [v1, w1] = DUALSENSE_WHEEL_LOCK_TABLE[k];
    if (speedMps <= v1) {
      const [v0, w0] = DUALSENSE_WHEEL_LOCK_TABLE[k - 1];
      const frac = (speedMps - v0) / (v1 - v0);
      return w0 + frac * (w1 - w0);
    }
  }
  return 0.58;
};

export class Gt7HybridController {
  private readonly profile: TrackProfile;
  private config: AutopilotConfig;
  private segments: SegmentTrim[];
  private mlp: ResidualMlp;

  private lastIndexHint = 0;
  private lastSteerCmd = 0;
  private prevCmdHistory: number[] = [0, 0, 0];
  private wheelModelLagRad = 0;
  private wheelSlowResidualRad = 0;
  private lastStepMs: number | null = null;
  private filteredBetaRad: number | null = null;
  private filteredYawRate: number | null = null;

  // Shift button pulse state
  private readonly demoHasGearShifts: boolean;
  private shiftButtonMask = 0;
  private shiftHoldUntilMs = 0;
  private shiftCooldownUntilMs = 0;
  private pendingUpshiftCheck: { prevGear: number; deadlineMs: number } | null = null;
  private shiftFailStreak = 0;
  private shiftNoEffectWarning = false;
  private pendingDownshiftCheck: { prevGear: number; deadlineMs: number } | null = null;
  private downshiftFailStreak = 0;
  private downshiftDisabledForRun = false;

  // Latency RTT estimator (command step -> telemetry pedal response)
  private prevCmdThrottle = 0;
  private prevCmdBrake = 0;
  private pendingLatencyProbe: {
    kind: "throttle" | "brake";
    sentAtMs: number;
  } | null = null;
  private latencySamplesMs: number[] = [];

  // Steering sign watchdog
  private steerSignTotal = 0;
  private steerSignMismatch = 0;
  private steeringSignWarning = false;

  // Reusable feature vector to avoid GC churn at 60Hz
  private readonly features = new Float64Array(20);
  private readonly effectiveStartS: number;
  private readonly effectiveFinishS: number;
  private readonly maxBrakeDecelMps2: number;
  private readonly sanitizedSteerRef: Float64Array;
  private readonly sanitizedSteerModifiedCount: number;
  private readonly fittedYawSteerGain: number;
  private readonly sanitizedThrottleRef: Float64Array;
  private readonly sanitizedBrakeRef: Float64Array;
  private readonly proactiveLatOffsetM: Float64Array;
  private readonly proactiveSpeedScale: Float64Array;
  private readonly proactiveCeilingZoneCount: number;
  private readonly looseSurfaceFactor: number;
  private readonly formulaAeroFactor: number;
  private readonly rackCapScale: number;
  private readonly demoP72DecelMps2: number;
  private readonly demoMaxWheelByBin: Float64Array;
  private readonly demoBetaRef: Float64Array;
  private readonly roadVerticalAccel: Float64Array;

  constructor(
    profile: TrackProfile,
    config: AutopilotConfig,
    segments: SegmentTrim[],
    mlp: ResidualMlp
  ) {
    this.profile = profile;
    this.config = { ...config };
    this.segments = segments;
    this.mlp = mlp;
    this.effectiveStartS = detectEffectiveStartS(profile);
    this.effectiveFinishS = detectEffectiveFinishS(profile);
    const decelWin = Math.max(
      1,
      Math.round(5.0 / Math.max(0.1, profile.sampleStepM))
    );
    const demoDecels: number[] = [];
    for (let i = decelWin; i < profile.points.length; i += 1) {
      const a = profile.points[i - decelWin];
      const b = profile.points[i];
      const ds = b.s - a.s;
      if (
        ds > 2.0 &&
        b.vRef < a.vRef - 0.5 &&
        (a.brakeRef > 0.2 || b.brakeRef > 0.2)
      ) {
        const dec = (a.vRef * a.vRef - b.vRef * b.vRef) / (2 * ds);
        if (dec > 1.0 && dec < 48.0) {
          demoDecels.push(dec);
        }
      }
    }
    let p90Decel = MAX_BRAKE_DECEL_MPS2;
    if (demoDecels.length >= 5) {
      demoDecels.sort((x, y) => x - y);
      p90Decel = demoDecels[Math.floor(demoDecels.length * 0.72)];
    }
    this.demoP72DecelMps2 = p90Decel;
    const wBins = new Float64Array(10);
    for (const pt of profile.points) {
      const bi = clamp(Math.floor(pt.vRef / 10), 0, 9);
      const aw = Math.abs(pt.steerRef);
      if (aw > wBins[bi]) wBins[bi] = Math.min(3.2, aw);
    }
    this.demoMaxWheelByBin = wBins;
    let minGear = Infinity;
    let maxGear = -Infinity;
    for (const pt of profile.points) {
      if (pt.gearRef >= 1 && pt.gearRef <= 8) {
        if (pt.gearRef < minGear) minGear = pt.gearRef;
        if (pt.gearRef > maxGear) maxGear = pt.gearRef;
      }
    }
    this.demoHasGearShifts = maxGear > minGear;

    const pts = profile.points;
    const nPts = pts.length;
    const stepM = Math.max(0.1, profile.sampleStepM);

    // Kinematic surface detector: on loose gravel/dirt rally tracks, the car
    // continuously rotates into and out of drifts so d(beta)/dt = yawRate - v*curv
    // is ~3x larger and yaw/curvature correlation drops sharply vs tarmac/wet.
    const dBetaVals: number[] = [];
    const pathYawVals: number[] = [];
    const obsYawVals: number[] = [];
    for (let i = 0; i < nPts; i += 1) {
      const p = pts[i];
      if (p.vRef > 12 && (Math.abs(p.curvature) > 0.0015 || Math.abs(p.yawRateRef) > 0.1)) {
        const pathYaw = p.vRef * p.curvature;
        dBetaVals.push(Math.abs(p.yawRateRef - pathYaw));
        pathYawVals.push(pathYaw);
        obsYawVals.push(p.yawRateRef);
      }
    }
    let looseSurf = 0;
    if (dBetaVals.length >= 20) {
      let sumDB = 0;
      let sumX = 0;
      let sumY = 0;
      for (let i = 0; i < dBetaVals.length; i += 1) {
        sumDB += dBetaVals[i];
        sumX += pathYawVals[i];
        sumY += obsYawVals[i];
      }
      const meanAbsDBeta = sumDB / dBetaVals.length;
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
      const cYC = denX * denY > 1e-12 ? num / Math.sqrt(denX * denY) : 1;
      dBetaVals.sort((a, b) => a - b);
      const p90AbsDBeta = dBetaVals[Math.floor(dBetaVals.length * 0.9)];
      const fMean = clamp((meanAbsDBeta - 0.065) / 0.035, 0, 1);
      const fP90 = clamp((p90AbsDBeta - 0.155) / 0.075, 0, 1);
      const fCorr = clamp((0.895 - cYC) / 0.065, 0, 1);
      looseSurf = clamp(0.45 * fMean + 0.35 * fP90 + 0.20 * fCorr, 0, 1);
    }
    this.looseSurfaceFactor = looseSurf;

    // Precompute demo sideslip trajectory beta_ref(s) via complementary ODE:
    // integrates d(beta)/dt = yawRateRef - vRef*curvature while gently relaxing
    // drift error toward physical steady-state gravel slip bSS = v^2*curv/kLatSS
    // instead of decaying to 0 on sustained gravel corners.
    const latGsBeta: number[] = [];
    for (const p of pts) {
      if (p.vRef > 8 && Math.abs(p.curvature) > 0.002) {
        latGsBeta.push((p.vRef * p.vRef * Math.abs(p.curvature)) / 9.81);
      }
    }
    latGsBeta.sort((a, b) => a - b);
    const p90LatGBeta =
      latGsBeta.length >= 10
        ? latGsBeta[Math.floor(latGsBeta.length * 0.9)]
        : 1.15;
    const kLatSS = clamp(p90LatGBeta * 27.5, 24.0, 42.0);
    const rawBetaRef = new Float64Array(nPts);
    let bAcc = 0;
    for (let i = 1; i < nPts; i += 1) {
      const p = pts[i];
      const prev = pts[i - 1];
      const vMid = 0.5 * (p.vRef + prev.vRef);
      const kMid = 0.5 * (p.curvature + prev.curvature);
      const rMid = 0.5 * (p.yawRateRef + prev.yawRateRef);
      const dtSeg = (p.s - prev.s) / Math.max(2, vMid);
      const isStraight =
        Math.abs(p.curvature) < 0.0012 &&
        Math.abs(p.yawRateRef) < 0.06 &&
        Math.abs(p.steerRef) < 0.15;
      const bSS = isStraight
        ? 0
        : clamp((vMid * vMid * kMid) / kLatSS, -0.45, 0.45);
      const leak = isStraight ? 1.5 : 0.14;
      const e = Math.exp(-leak * dtSeg);
      const drive = (rMid - vMid * kMid) / leak;
      bAcc = clamp(bAcc * e + (bSS + drive) * (1 - e), -0.75, 0.75);
      rawBetaRef[i] = bAcc;
    }
    const betaRefSmooth = new Float64Array(nPts);
    for (let i = 0; i < nPts; i += 1) {
      const a0 = rawBetaRef[Math.max(0, i - 1)];
      const a1 = rawBetaRef[i];
      const a2 = rawBetaRef[Math.min(nPts - 1, i + 1)];
      betaRefSmooth[i] = 0.25 * a0 + 0.5 * a1 + 0.25 * a2;
    }
    this.demoBetaRef = betaRefSmooth;

    const vertAccel = new Float64Array(nPts);
    const wIdx = Math.max(2, Math.round(5.0 / stepM));
    const spanVert = wIdx * stepM;
    for (let i = 0; i < nPts; i += 1) {
      const k = nPts > 2 * wIdx + 1 ? clamp(i, wIdx, nPts - 1 - wIdx) : i;
      if (k >= wIdx && k + wIdx < nPts) {
        const dy1 = (pts[k].y - pts[k - wIdx].y) / spanVert;
        const dy2 = (pts[k + wIdx].y - pts[k].y) / spanVert;
        vertAccel[i] = pts[i].vRef * pts[i].vRef * ((dy2 - dy1) / spanVert);
      }
    }
    this.roadVerticalAccel = vertAccel;

    // Physics-based Demo countersteer sanitizer + asymmetric DualSense turn-in lead.
    // On bumpy tracks, the Demo car occasionally oversteers and countersteers
    // mid-corner while curvature and yawRate still point into the turn. Tracking
    // those raw countersteer dips causes a non-sliding car to unwind mid-corner.
    // On loose gravel/dirt (looseSurfaceFactor >= 0.35), countersteers are intentional
    // rally drift catches, so skip dip inflation and only lightly smooth steerRef.
    const sanitized = new Float64Array(nPts);
    for (let i = 0; i < nPts; i += 1) {
      sanitized[i] = pts[i].steerRef;
    }
    let modifiedCount = 0;
    let fittedKYaw = 2.5;

    if (profile.hasSteeringField && nPts >= 30 && looseSurf >= 0.35) {
      const ratios: number[] = [];
      for (const p of pts) {
        if (Math.abs(p.yawRateRef) > 0.20 && p.steerRef * p.yawRateRef > 0) {
          ratios.push(Math.abs(p.steerRef) / Math.abs(p.yawRateRef));
        }
      }
      if (ratios.length >= 20) {
        ratios.sort((a, b) => a - b);
        fittedKYaw = clamp(ratios[Math.floor(ratios.length * 0.5)], 1.2, 6.0);
      }
      for (let i = 0; i < nPts; i += 1) {
        const a0 = pts[Math.max(0, i - 1)].steerRef;
        const a1 = pts[i].steerRef;
        const a2 = pts[Math.min(nPts - 1, i + 1)].steerRef;
        sanitized[i] = 0.25 * a0 + 0.50 * a1 + 0.25 * a2;
      }
    } else if (profile.hasSteeringField && nPts >= 30) {
      const ratios: number[] = [];
      let sXX = 0;
      let sXY = 0;
      let sYY = 0;
      let sXZ = 0;
      let sYZ = 0;
      let nBike = 0;
      for (const p of pts) {
        if (Math.abs(p.yawRateRef) > 0.20 && p.steerRef * p.yawRateRef > 0) {
          ratios.push(Math.abs(p.steerRef) / Math.abs(p.yawRateRef));
        }
        if (
          Math.abs(p.curvature) > 0.003 &&
          p.steerRef * p.curvature > 0 &&
          Math.abs(p.steerRef) > 0.25
        ) {
          const x = Math.abs(p.curvature);
          const y = x * p.vRef * p.vRef;
          const z = Math.abs(p.steerRef);
          sXX += x * x;
          sXY += x * y;
          sYY += y * y;
          sXZ += x * z;
          sYZ += y * z;
          nBike += 1;
        }
      }

      if (ratios.length >= 20 && nBike >= 20) {
        ratios.sort((a, b) => a - b);
        fittedKYaw = clamp(ratios[Math.floor(ratios.length * 0.5)], 1.2, 6.0);
        const det = sXX * sYY - sXY * sXY;
        const bikeA =
          det > 1e-12 ? clamp((sYY * sXZ - sXY * sYZ) / det, 20, 220) : 70;
        const bikeB =
          det > 1e-12 ? clamp((sXX * sYZ - sXY * sXZ) / det, 0, 0.12) : 0.02;

        const step = Math.max(0.1, profile.sampleStepM);
        const look6 = Math.max(1, Math.round(6 / step));
        const look18 = Math.round(18 / step);
        const look22 = Math.round(22 / step);
        const rawSan = new Float64Array(nPts);

        for (let i = 0; i < nPts; i += 1) {
          const p = pts[i];
          let w = p.steerRef;
          const pA = pts[Math.min(nPts - 1, i + look18)];
          const pB = pts[Math.min(nPts - 1, i + look22)];
          if (p.yawRateRef * p.curvature > 0) {
            const dir = Math.sign(p.curvature);
            // Only sanitize continuing corners (never chicane reversals)
            const continues =
              dir * pA.curvature > 0.0025 && dir * pB.steerRef > 0.20;
            if (continues) {
              let preMax = -Infinity;
              const preStart = Math.max(0, i - look22);
              const preEnd = Math.max(0, i - look6);
              for (let j = preStart; j <= preEnd; j += 1) {
                const sw = dir * pts[j].steerRef;
                if (sw > preMax) preMax = sw;
              }
              let postMax = -Infinity;
              const postStart = Math.min(nPts - 1, i + look6);
              const postEnd = Math.min(nPts - 1, i + look22);
              for (let j = postStart; j <= postEnd; j += 1) {
                const sw = dir * pts[j].steerRef;
                if (sw > postMax) postMax = sw;
              }
              const envelopeMin = Math.min(preMax, postMax);
              const isCountersteerDip =
                (dir * w < 0.15 && Math.abs(p.yawRateRef) > 0.18) ||
                (envelopeMin > 0.35 && dir * w < envelopeMin - 0.14);
              if (isCountersteerDip) {
                const yawW = p.yawRateRef * fittedKYaw;
                const bikeW = (bikeA + bikeB * p.vRef * p.vRef) * p.curvature;
                const kinMag = Math.min(Math.abs(yawW), Math.abs(bikeW));
                if (kinMag > 0.30) {
                  const envCap = Math.max(0.45, Math.max(preMax, postMax));
                  const floorMag = Math.min(1.45, kinMag * 0.92, envCap);
                  if (dir * w < floorMag) {
                    const brakeTaper = clamp(
                      1.0 - (p.brakeRef - 0.35) / 0.45,
                      0,
                      1
                    );
                    const blended = dir * w + (floorMag - dir * w) * brakeTaper;
                    if (blended > dir * w + 0.01) {
                      w = dir * blended;
                      modifiedCount += 1;
                    }
                  }
                }
              }
            }
          }
          rawSan[i] = w;
        }

        // Smooth C1 moving average (+-3 samples = +-1.5m)
        const sm = new Float64Array(nPts);
        for (let i = 0; i < nPts; i += 1) {
          let sum = 0;
          let cnt = 0;
          const j0 = Math.max(0, i - 3);
          const j1 = Math.min(nPts - 1, i + 3);
          for (let j = j0; j <= j1; j += 1) {
            sum += rawSan[j];
            cnt += 1;
          }
          sm[i] = sum / cnt;
        }

        // Continuous (C0) asymmetric DualSense turn-in lead (0.12s, gain 0.45)
        // active only when deepening into a corner. Disabled on high-downforce
        // Formula cars where extra lead fires 14m early at 240 km/h.
        const fBrkPre = clamp((this.demoP72DecelMps2 - 22.0) / 8.0, 0, 1);
        const fLatPre = clamp((p90LatGBeta - 3.1) / 0.5, 0, 1);
        const fYawPre = clamp((2.3 - fittedKYaw) / 0.4, 0, 1);
        const faPre =
          this.looseSurfaceFactor < 0.1 ? fBrkPre * fLatPre * fYawPre : 0;
        const turnInLeadGain = 0.45 * (1.0 - faPre);
        const led = new Float64Array(nPts);
        for (let i = 0; i < nPts; i += 1) {
          let w = sm[i];
          const lookIdx = Math.min(
            nPts - 1,
            i + Math.round((pts[i].vRef * 0.12) / step)
          );
          const wF = sm[lookIdx];
          const dir = Math.sign(wF);
          if (
            dir !== 0 &&
            Math.abs(wF) > 0.35 &&
            dir * wF > dir * w + 0.05 &&
            dir * w >= -0.10
          ) {
            const ramp = clamp((Math.abs(wF) - 0.35) / 0.20, 0, 1);
            const signRamp = clamp((dir * w + 0.10) / 0.20, 0, 1);
            const growRamp = clamp((dir * wF - dir * w - 0.05) / 0.15, 0, 1);
            w = w + turnInLeadGain * ramp * signRamp * growRamp * (wF - w);
          }
          led[i] = w;
        }

        // Final [0.25, 0.50, 0.25] smoothing filter
        for (let i = 0; i < nPts; i += 1) {
          const a0 = led[Math.max(0, i - 1)];
          const a1 = led[i];
          const a2 = led[Math.min(nPts - 1, i + 1)];
          sanitized[i] = 0.25 * a0 + 0.50 * a1 + 0.25 * a2;
        }
      }
    }

    this.sanitizedSteerRef = sanitized;
    this.sanitizedSteerModifiedCount = modifiedCount;
    this.fittedYawSteerGain = fittedKYaw;
    // GT7's DualSense speed limiter caps front tyre steering angle delta_max(v),
    // so cars with slower steering racks (higher kYaw = |steerRef/yawRateRef|)
    // achieve proportionally larger |wheelRotation| at full stick lock.
    // Reference baseline (~2.95) preserves all <=3.05 profiles at 1.000 while
    // matching slow-rack cars (e.g. kYaw=4.33 -> 1.47x) against real PS5 lock.
    this.rackCapScale =
      fittedKYaw > 3.05 ? clamp(fittedKYaw / 2.95, 1.0, 1.60) : 1.0;
    const fBrk = clamp((this.demoP72DecelMps2 - 22.0) / 8.0, 0, 1);
    const fLat = clamp((p90LatGBeta - 3.1) / 0.5, 0, 1);
    const fYaw = clamp((2.3 - fittedKYaw) / 0.4, 0, 1);
    this.formulaAeroFactor =
      this.looseSurfaceFactor < 0.1 ? fBrk * fLat * fYaw : 0;
    this.maxBrakeDecelMps2 = clamp(
      Math.max(
        MAX_BRAKE_DECEL_MPS2,
        this.demoP72DecelMps2 * (0.93 - 0.03 * this.formulaAeroFactor)
      ),
      MAX_BRAKE_DECEL_MPS2,
      15.2 + 16.0 * this.formulaAeroFactor
    );

    // Filter artificial Demo upshift ignition-cut throttle dips across upshifts.
    const sanThr = new Float64Array(nPts);
    for (let i = 0; i < nPts; i += 1) {
      sanThr[i] = pts[i].throttleRef;
    }
    for (let i = 1; i < nPts; i += 1) {
      if (
        pts[i].gearRef > pts[i - 1].gearRef &&
        pts[i - 1].gearRef >= 1 &&
        pts[i].brakeRef < 0.05
      ) {
        const maxPreSteps = Math.max(
          4,
          Math.round(Math.max(10, pts[i].vRef * 0.32) / stepM)
        );
        const maxPostSteps = Math.max(
          6,
          Math.round(Math.max(16, pts[i].vRef * 0.52) / stepM)
        );
        let iPre = -1;
        for (let j = i - 1; j >= Math.max(0, i - maxPreSteps); j -= 1) {
          if (pts[j].brakeRef >= 0.05) break;
          if (pts[j].throttleRef >= 0.96) {
            iPre = j;
            break;
          }
          if (iPre === -1 && pts[j].throttleRef >= 0.85) {
            iPre = j;
          }
        }
        let iPost = -1;
        for (let j = i + 1; j <= Math.min(nPts - 1, i + maxPostSteps); j += 1) {
          if (pts[j].brakeRef >= 0.05) break;
          if (pts[j].throttleRef >= 0.96) {
            iPost = j;
            break;
          }
          if (iPost === -1 && pts[j].throttleRef >= 0.85) {
            iPost = j;
          }
        }
        if (iPre !== -1 && iPost !== -1) {
          const fillThr = Math.min(
            pts[iPre].throttleRef,
            pts[iPost].throttleRef
          );
          for (let j = iPre; j <= iPost; j += 1) {
            if (pts[j].brakeRef < 0.05 && sanThr[j] < fillThr) {
              sanThr[j] = fillThr;
            }
          }
        }
      }
    }
    // Filter GT7 replay downshift auto-blip throttle spikes during braking and
    // reconstruct lagged replay brake-onset ramp from kinematic deceleration
    // (only before peak braking >= 0.80 ahead, preserving trail-braking release).
    const sanBrk = new Float64Array(nPts);
    for (let i = 0; i < nPts; i += 1) {
      sanBrk[i] = pts[i].brakeRef;
    }
    const decWin = Math.max(2, Math.round(4.0 / stepM));
    const aheadBrkSteps = Math.round(35.0 / stepM);
    for (let i = decWin; i < nPts - decWin; i += 1) {
      const ds = pts[i + decWin].s - pts[i - decWin].s;
      if (ds < 1.0) continue;
      const v0 = pts[i - decWin].vRef;
      const v1 = pts[i + decWin].vRef;
      if (v1 >= v0 - 0.3) continue;
      const dec = (v0 * v0 - v1 * v1) / (2 * ds);
      if (dec <= 4.5) continue;
      let maxBrakeAhead = pts[i].brakeRef;
      const jEnd = Math.min(nPts - 1, i + aheadBrkSteps);
      for (let j = i + 1; j <= jEnd; j += 1) {
        if (pts[j].brakeRef > maxBrakeAhead) {
          maxBrakeAhead = pts[j].brakeRef;
        }
      }
      if (
        (pts[i].brakeRef > 0.015 || maxBrakeAhead >= 0.35) &&
        sanThr[i] > 0.02
      ) {
        sanThr[i] = 0;
      }
      if (
        dec > 7.5 &&
        v1 < v0 - 0.5 &&
        pts[i].brakeRef < 0.85 &&
        maxBrakeAhead >= 0.80 &&
        sanThr[i] < 0.05
      ) {
        const inferredBrk = clamp(
          (dec - 4.0) / Math.max(5.0, this.maxBrakeDecelMps2 - 4.0),
          0,
          1
        );
        if (inferredBrk > sanBrk[i]) {
          sanBrk[i] = inferredBrk;
        }
      }
    }
    this.sanitizedThrottleRef = sanThr;
    this.sanitizedBrakeRef = sanBrk;

    // Proactive DualSense Steering-Ceiling Corner Planner:
    // On high-speed corners (>=137 km/h) where the steering-wheel Demo sustains
    // |steerRef| well above GT7's DualSense speed-sensitive |wheelRotation| ceiling,
    // pre-plan a smooth inward apex line and a mild pre-apex speed trim (tapering
    // back to 1.00 before corner exit) to avoid late exit-braking washout.
    const proLat = new Float64Array(nPts);
    const proSpd = new Float64Array(nPts);
    proSpd.fill(1.0);
    let zoneCount = 0;

    const estDsCap = (vMps: number): number => {
      const tbl: Array<[number, number]> = [
        [0, 2.20],
        [22.2, 1.80],
        [30.6, 1.38],
        [38.9, 1.15],
        [44.4, 0.99],
        [47.2, 0.88],
        [52.8, 0.74],
        [63.9, 0.65],
        [81.5, 0.64],
        [86.5, 0.59],
        [120.0, 0.58],
      ];
      for (let k = 1; k < tbl.length; k += 1) {
        if (vMps <= tbl[k][0]) {
          const frac = (vMps - tbl[k - 1][0]) / (tbl[k][0] - tbl[k - 1][0]);
          return tbl[k - 1][1] + frac * (tbl[k][1] - tbl[k - 1][1]);
        }
      }
      return 0.65;
    };

    if (this.looseSurfaceFactor < 0.35 && profile.hasSteeringField && nPts >= 40) {
      interface DefZone {
        i0: number;
        i1: number;
        dir: number;
        maxDef: number;
        integral: number;
        maxCurv: number;
        minV: number;
        maxV: number;
      }
      const rawZones: DefZone[] = [];
      let curZ: DefZone | null = null;
      const dsCapScale = Math.max(
        1.0 + 0.45 * this.formulaAeroFactor,
        this.rackCapScale
      );
      for (let i = 0; i < nPts; i += 1) {
        const p = pts[i];
        const def = Math.abs(p.steerRef) - estDsCap(p.vRef) * dsCapScale;
        const dir = Math.sign(p.steerRef);
        if (
          p.vRef >= 38.0 &&
          def > 0.18 &&
          dir !== 0 &&
          p.steerRef * p.curvature > 0
        ) {
          if (!curZ || curZ.dir !== dir) {
            if (curZ) rawZones.push(curZ);
            curZ = {
              i0: i,
              i1: i,
              dir,
              maxDef: def,
              integral: def * stepM,
              maxCurv: Math.abs(p.curvature),
              minV: p.vRef,
              maxV: p.vRef,
            };
          } else {
            curZ.i1 = i;
            curZ.integral += def * stepM;
            if (def > curZ.maxDef) curZ.maxDef = def;
            curZ.maxCurv = Math.max(curZ.maxCurv, Math.abs(p.curvature));
            if (p.vRef < curZ.minV) curZ.minV = p.vRef;
            if (p.vRef > curZ.maxV) curZ.maxV = p.vRef;
          }
        } else if (curZ) {
          rawZones.push(curZ);
          curZ = null;
        }
      }
      if (curZ) rawZones.push(curZ);

      const zones: DefZone[] = [];
      for (const rz of rawZones) {
        const prev = zones[zones.length - 1];
        if (
          prev &&
          prev.dir === rz.dir &&
          pts[rz.i0].s - pts[prev.i1].s <= 30.0
        ) {
          prev.i1 = rz.i1;
          prev.integral += rz.integral;
          prev.maxDef = Math.max(prev.maxDef, rz.maxDef);
          prev.maxCurv = Math.max(prev.maxCurv, rz.maxCurv);
          prev.minV = Math.min(prev.minV, rz.minV);
          prev.maxV = Math.max(prev.maxV, rz.maxV);
        } else {
          zones.push({ ...rz });
        }
      }

      const raisedCos = (t: number): number =>
        0.5 - 0.5 * Math.cos(Math.PI * clamp(t, 0, 1));

      for (const z of zones) {
        if (
          this.formulaAeroFactor > 0.5
            ? z.integral < 10.0 || z.maxDef < 0.20
            : z.integral < 18.0 || z.maxDef < 0.42
        ) {
          continue;
        }
        zoneCount += 1;
        const s0 = pts[z.i0].s;
        const s1 = pts[z.i1].s;
        const len = Math.max(20, s1 - s0);
        const isHighSpeedSweeper = z.minV > 65.0;

        const maxLatCap = isHighSpeedSweeper
          ? 1.05
          : z.maxCurv > 0.011
          ? 0.75
          : 0.95;
        const latPeak =
          this.formulaAeroFactor > 0.5
            ? 0
            : z.dir * clamp(0.55 + (z.maxDef - 0.30) * 1.9, 0.55, maxLatCap);
        const latStart =
          s0 -
          Math.min(125, Math.max(25, z.maxV * (isHighSpeedSweeper ? 1.15 : 0.35)));
        const latHoldStart = s0 + (isHighSpeedSweeper ? 0.08 * len : 0.35 * len);
        const latHoldEnd = s0 + (isHighSpeedSweeper ? 0.78 : 0.66) * len;
        let latEnd = s1 + (isHighSpeedSweeper ? 120 : 45);
        if (isHighSpeedSweeper) {
          for (let k = z.i1; k < nPts && pts[k].s <= latEnd; k += 1) {
            if (z.dir * pts[k].curvature < -0.0015) {
              latEnd = Math.max(s1 + 15, pts[k].s - 10);
              break;
            }
          }
        }

        const spdTrimPeak =
          this.formulaAeroFactor > 0.5
            ? clamp(z.maxDef * 0.10, 0.01, 0.06)
            : isHighSpeedSweeper
            ? clamp(0.022 + (z.maxDef - 0.30) * 0.03, 0.022, 0.030)
            : clamp(0.004 + (z.maxDef - 0.30) * 0.02, 0.004, 0.012);
        const spdStart = s0 - (isHighSpeedSweeper ? 45 : 25);
        const spdHoldStart = s0;
        const spdHoldEnd = s0 + (isHighSpeedSweeper ? 0.35 : 0.25) * len;
        const spdEnd = s0 + (isHighSpeedSweeper ? 0.55 : 0.45) * len;

        for (let i = 0; i < nPts; i += 1) {
          const s = pts[i].s;
          if (s >= latStart && s <= latEnd) {
            let wLat = 0;
            if (s < latHoldStart) {
              wLat = raisedCos(
                (s - latStart) / Math.max(1, latHoldStart - latStart)
              );
            } else if (s <= latHoldEnd) {
              wLat = 1;
            } else {
              wLat =
                1 -
                raisedCos(
                  (s - latHoldEnd) / Math.max(1, latEnd - latHoldEnd)
                );
            }
            const candLat = latPeak * wLat;
            if (Math.abs(candLat) > Math.abs(proLat[i])) {
              proLat[i] = candLat;
            }
          }
          if (spdTrimPeak > 0 && s >= spdStart && s <= spdEnd) {
            let wSpd = 0;
            if (s < spdHoldStart) {
              wSpd = raisedCos(
                (s - spdStart) / Math.max(1, spdHoldStart - spdStart)
              );
            } else if (s <= spdHoldEnd) {
              wSpd = 1;
            } else {
              wSpd =
                1 -
                raisedCos(
                  (s - spdHoldEnd) / Math.max(1, spdEnd - spdHoldEnd)
                );
            }
            const candSpd = 1.0 - spdTrimPeak * wSpd;
            if (candSpd < proSpd[i]) {
              proSpd[i] = candSpd;
            }
          }
        }
      }
    }
    this.proactiveLatOffsetM = proLat;
    this.proactiveSpeedScale = proSpd;
    this.proactiveCeilingZoneCount = zoneCount;
  }

  getSanitizedSteerStats(): {
    modifiedPoints: number;
    totalPoints: number;
    fittedYawSteerGain: number;
  } {
    return {
      modifiedPoints: this.sanitizedSteerModifiedCount,
      totalPoints: this.sanitizedSteerRef.length,
      fittedYawSteerGain: this.fittedYawSteerGain,
    };
  }

  private sampleSanitizedSteerAtS(s: number): number {
    const n = this.sanitizedSteerRef.length;
    if (n === 0) return 0;
    const step = Math.max(0.1, this.profile.sampleStepM);
    const fIdx = clamp(s / step, 0, n - 1);
    const i0 = Math.floor(fIdx);
    const i1 = Math.min(n - 1, i0 + 1);
    const frac = fIdx - i0;
    return (
      this.sanitizedSteerRef[i0] +
      (this.sanitizedSteerRef[i1] - this.sanitizedSteerRef[i0]) * frac
    );
  }

  private sampleArrayAtS(
    arr: Float64Array,
    s: number,
    fallback: number
  ): number {
    const n = arr.length;
    if (n === 0) return fallback;
    const step = Math.max(0.1, this.profile.sampleStepM);
    const fIdx = clamp(s / step, 0, n - 1);
    const i0 = Math.floor(fIdx);
    const i1 = Math.min(n - 1, i0 + 1);
    const frac = fIdx - i0;
    return arr[i0] + (arr[i1] - arr[i0]) * frac;
  }

  getProactiveCeilingZoneCount(): number {
    return this.proactiveCeilingZoneCount;
  }

  getLooseSurfaceFactor(): number {
    return this.looseSurfaceFactor;
  }

  getFormulaAeroFactor(): number {
    return this.formulaAeroFactor;
  }

  getRackCapScale(): number {
    return this.rackCapScale;
  }

  getMaxBrakeDecelMps2(): number {
    return this.maxBrakeDecelMps2;
  }

  getEffectiveStartS(): number {
    return this.effectiveStartS;
  }

  getEffectiveFinishS(): number {
    return this.effectiveFinishS;
  }

  updateConfig(config: AutopilotConfig) {
    this.config = { ...config };
  }

  setPolicy(segments: SegmentTrim[], mlp: ResidualMlp) {
    this.segments = segments;
    this.mlp = mlp;
  }

  reset() {
    this.lastIndexHint = 0;
    this.lastSteerCmd = 0;
    this.prevCmdHistory = [0, 0, 0];
    this.wheelModelLagRad = 0;
    this.wheelSlowResidualRad = 0;
    this.lastStepMs = null;
    this.filteredBetaRad = null;
    this.filteredYawRate = null;
    this.shiftButtonMask = 0;
    this.shiftHoldUntilMs = 0;
    this.shiftCooldownUntilMs = 0;
    this.pendingUpshiftCheck = null;
    this.shiftFailStreak = 0;
    this.shiftNoEffectWarning = false;
    this.pendingDownshiftCheck = null;
    this.downshiftFailStreak = 0;
    this.downshiftDisabledForRun = false;
    this.prevCmdThrottle = 0;
    this.prevCmdBrake = 0;
    this.pendingLatencyProbe = null;
    this.steerSignTotal = 0;
    this.steerSignMismatch = 0;
    this.steeringSignWarning = false;
  }

  getLatencyStats(): { avgMs: number | null; jitterMs: number | null } {
    if (this.latencySamplesMs.length === 0) {
      return { avgMs: null, jitterMs: null };
    }
    const n = this.latencySamplesMs.length;
    let sum = 0;
    for (const v of this.latencySamplesMs) sum += v;
    const avg = sum / n;
    let varSum = 0;
    for (const v of this.latencySamplesMs) {
      const d = v - avg;
      varSum += d * d;
    }
    const jitter = Math.sqrt(varSum / n);
    return {
      avgMs: Number(avg.toFixed(1)),
      jitterMs: Number(jitter.toFixed(1)),
    };
  }

  private getTrimAtS(s: number): SegmentTrim {
    if (!this.segments || this.segments.length === 0) {
      return { speedScaleDelta: 0, brakeAdvanceM: 0, lateralOffsetM: 0 };
    }
    const idx = Math.max(
      0,
      Math.min(this.segments.length - 1, Math.floor(s / SEGMENT_LENGTH_M))
    );
    return this.segments[idx];
  }

  private computeDirtSteerU(
    frame: Gt7TelemetryFrame,
    s: number,
    effLateralError: number,
    headingError: number,
    betaRefNow: number,
    betaDirt: number,
    yawDirt: number
  ): number {
    const betaAhead = this.sampleArrayAtS(
      this.demoBetaRef,
      s + Math.max(8, frame.speedMps * 0.50),
      0
    );
    const eyPredDirt =
      effLateralError +
      Math.min(10.0, frame.speedMps * 0.24) * Math.sin(headingError);
    const kPsi = clamp(0.085 * frame.speedMps, 1.3, 3.0);
    let dBetaCmd = clamp(
      -0.110 * eyPredDirt - kPsi * headingError,
      -0.45,
      0.45
    );
    // Gentle centerline-only pre-transition softening so wide drift recovery
    // is never crippled when drifting toward the outside wall.
    if (
      Math.abs(betaAhead - betaRefNow) > 0.12 &&
      (betaAhead - betaRefNow) * betaRefNow < 0 &&
      dBetaCmd * betaRefNow > 0
    ) {
      const safeFactor = clamp(1.0 - (Math.abs(eyPredDirt) - 0.8) / 1.0, 0, 1);
      dBetaCmd *= 1.0 - 0.50 * safeFactor;
    }
    const betaCmd = clamp(betaRefNow + dBetaCmd, -0.50, 0.50);
    const betaErr = betaCmd - betaDirt;

    const sR0 = s + Math.max(2, frame.speedMps * 0.08);
    const sR1 = s + Math.max(4, frame.speedMps * 0.18);
    const rRef0 = sampleAtS(this.profile, sR0).yawRateRef;
    const rRef1 = sampleAtS(this.profile, sR1).yawRateRef;
    const drRef = clamp((rRef1 - rRef0) / 0.10, -2.5, 2.5);
    const rDes = clamp(rRef0 + clamp(3.0 * betaErr, -1.40, 1.40), -1.65, 1.65);
    const rErr = rDes - yawDirt;

    const aVertNow = this.sampleArrayAtS(this.roadVerticalAccel, s, 0);
    const airScale =
      aVertNow < -6.5
        ? clamp(1.0 + (aVertNow + 6.5) / 5.0, 0.35, 1.0)
        : 1.0;

    // Direct-yaw physics inversion of GT7 4WD dirt ODE:
    // dr/dt = -0.62*r + cU(v)*u - (0.65 + 1.35*thr)*beta
    const thrEst = clamp(frame.throttle, 0, 1);
    const cU = clamp(2.15 - 0.35 * (frame.speedMps / 30.0), 1.15, 2.40);
    const uEq =
      (0.62 * rDes + (0.65 + 1.35 * thrEst) * betaDirt + 0.35 * drRef) / cU;
    const directU =
      0.25 * clamp(-0.18 * eyPredDirt - 2.0 * headingError, -1.2, 1.2);
    return uEq + (airScale * (2.4 * rErr + 1.2 * betaErr + directU)) / cU;
  }

  private updateDiagnostics(
    frame: Gt7TelemetryFrame,
    cmdSteer: number,
    cmdThrottle: number,
    cmdBrake: number
  ) {
    const now = frame.receivedAtMs;

    // 1. Latency RTT probe
    if (this.pendingLatencyProbe) {
      const elapsed = now - this.pendingLatencyProbe.sentAtMs;
      const responded =
        this.pendingLatencyProbe.kind === "throttle"
          ? frame.throttle > 0.15
          : frame.brake > 0.15;
      if (responded && elapsed >= 5 && elapsed <= 450) {
        this.latencySamplesMs.push(elapsed);
        if (this.latencySamplesMs.length > 24) {
          this.latencySamplesMs.shift();
        }
        this.pendingLatencyProbe = null;
      } else if (elapsed > 450) {
        this.pendingLatencyProbe = null;
      }
    } else {
      if (this.prevCmdThrottle < 0.1 && cmdThrottle > 0.5 && frame.throttle < 0.08) {
        this.pendingLatencyProbe = { kind: "throttle", sentAtMs: now };
      } else if (this.prevCmdBrake < 0.1 && cmdBrake > 0.5 && frame.brake < 0.08) {
        this.pendingLatencyProbe = { kind: "brake", sentAtMs: now };
      }
    }
    this.prevCmdThrottle = cmdThrottle;
    this.prevCmdBrake = cmdBrake;

    // 2. Steering sign watchdog
    // GT7 world XZ is right-handed Y-up: +angVelY = LEFT turn, -angVelY = RIGHT turn.
    // DualSense stick leftX: -1 = LEFT turn, +1 = RIGHT turn.
    // Therefore healthy steering has sign(stickX) === -sign(angVelY).
    if (
      frame.speedMps > 10 &&
      Math.abs(cmdSteer) > 0.25 &&
      Math.abs(frame.angVelY) > 0.08
    ) {
      this.steerSignTotal += 1;
      if (Math.sign(cmdSteer) === Math.sign(frame.angVelY)) {
        this.steerSignMismatch += 1;
      }
      if (this.steerSignTotal >= 90) {
        this.steeringSignWarning =
          this.steerSignMismatch / this.steerSignTotal > 0.72;
      }
    }
  }

  step(frame: Gt7TelemetryFrame): ControllerStepResult {
    const dt = clamp(this.config.latencyCompMs, 0, 180) / 1000;

    // A. Kinematic forward prediction to compensate closed-loop latency
    const xPred = frame.posX + frame.velX * dt;
    const zPred = frame.posZ + frame.velZ * dt;
    const headingPred = wrapAngleRad(frame.headingRad + frame.angVelY * dt);

    // B. Frenet projection onto reference track
    const proj = projectToTrack(this.profile, xPred, zPred, this.lastIndexHint);
    this.lastIndexHint = proj.index;

    const trim = this.getTrimAtS(proj.s);
    const proLatM = this.sampleArrayAtS(this.proactiveLatOffsetM, proj.s, 0);
    const totalLatOffsetM = clamp(trim.lateralOffsetM + proLatM, -2.0, 2.0);
    const effLateralError = proj.lateralError - totalLatOffsetM;
    const headingError = wrapAngleRad(headingPred - proj.refHeadingRad);

    // Lookahead samples for curvature, steering servo, target speed, and MLP features
    const p5 = sampleAtS(this.profile, proj.s + 5);
    const p12 = sampleAtS(this.profile, proj.s + 12);
    const p25 = sampleAtS(this.profile, proj.s + 25);
    const p45 = sampleAtS(this.profile, proj.s + 45);
    const p70 = sampleAtS(this.profile, proj.s + 70);
    const sLead = proj.s + Math.max(3, frame.speedMps * (dt + 0.04));
    const pLead = sampleAtS(this.profile, sLead);
    const rawSPedal = proj.s + Math.max(2, frame.speedMps * dt);
    const sPedal =
      proj.s < this.effectiveFinishS
        ? Math.min(rawSPedal, Math.max(0, this.effectiveFinishS - 1.5))
        : rawSPedal;
    const pPedal = sampleAtS(this.profile, sPedal);

    // C. Build Residual MLP feature vector (20 normalized floats)
    const f = this.features;
    f[0] = clamp(effLateralError / 5.0, -2, 2);
    f[1] = clamp(headingError / 0.7, -2, 2);
    f[2] = clamp((frame.speedMps - proj.vRef) / 15.0, -2, 2);
    f[3] = clamp(frame.speedMps / 75.0, 0, 2);
    f[4] = clamp(frame.angVelY / 2.0, -2, 2);
    f[5] = clamp((frame.angVelY - proj.yawRateRef) / 1.5, -2, 2);
    f[6] = clamp(frame.wheelSlipFront / 0.3, -2, 2);
    f[7] = clamp(frame.wheelSlipRear / 0.3, -2, 2);
    f[8] = clamp(proj.curvature * 25.0, -2, 2);
    f[9] = clamp(p5.curvature * 25.0, -2, 2);
    f[10] = clamp(p12.curvature * 25.0, -2, 2);
    f[11] = clamp(p25.curvature * 25.0, -2, 2);
    f[12] = clamp(p45.curvature * 25.0, -2, 2);
    f[13] = clamp((p12.vRef - frame.speedMps) / 20.0, -2, 2);
    f[14] = clamp((p25.vRef - frame.speedMps) / 20.0, -2, 2);
    f[15] = clamp((p45.vRef - frame.speedMps) / 20.0, -2, 2);
    f[16] = clamp((p70.vRef - frame.speedMps) / 20.0, -2, 2);
    f[17] = this.prevCmdHistory[0];
    f[18] = this.prevCmdHistory[1];
    f[19] = this.prevCmdHistory[2];

    const [rawDeltaSteer, rawDeltaPedal] = this.config.enableOptimizer
      ? this.mlp.forward(f)
      : [0, 0];
    const deltaSteerMlp = rawDeltaSteer * MLP_MAX_DELTA_STEER;
    const deltaPedalMlp = rawDeltaPedal * MLP_MAX_DELTA_PEDAL;

    // D. Lateral Control in GT7 right-handed Y-up XZ plane (+ = LEFT, - = RIGHT).
    // +lateralError = car is LEFT of line -> steer RIGHT (< 0).
    // +headingError = car faces LEFT of tangent -> steer RIGHT (< 0).
    // +curvature = curve bends LEFT -> feedforward steers LEFT (> 0).
    // DualSense stick leftX is inverted relative to +LEFT (negative leftX = LEFT).
    const lookaheadCurv =
      0.20 * proj.curvature + 0.45 * p5.curvature + 0.35 * p12.curvature;
    const latLookaheadM = Math.min(18.0, frame.speedMps * 0.22);
    const eyPred = effLateralError + latLookaheadM * Math.sin(headingError);
    const headingTerm = -3.1 * headingError;
    const extraCrossTrack =
      Math.abs(eyPred) > 0.6
        ? clamp(0.14 * (Math.abs(eyPred) - 0.6), 0, 0.45) * Math.sign(eyPred)
        : 0;
    const crossTrackTerm =
      -Math.atan2(4.8 * eyPred, Math.max(frame.speedMps, 6.0)) -
      clamp(0.16 * eyPred + extraCrossTrack, -1.05, 1.05);
    const desiredYawRate =
      proj.yawRateRef + clamp(-1.8 * headingError, -0.60, 0.60);
    const yawErr = frame.angVelY - desiredYawRate;
    const yawDampTerm = -0.38 * yawErr;

    // Active oversteer stability: genuine oversteer spins faster than both
    // desiredYawRate and demo yawRateRef in the same direction (never triggers
    // on yaw≈0 understeer, opposite-sign lag, or clean corner-exit return).
    const leadYawSameDir =
      frame.angVelY * pLead.yawRateRef > 0 ? Math.abs(pLead.yawRateRef) : 0;
    const p5YawSameDir =
      frame.angVelY * p5.yawRateRef > 0 ? Math.abs(p5.yawRateRef) : 0;
    const yawBaseline = Math.max(
      Math.abs(desiredYawRate),
      Math.abs(proj.yawRateRef),
      leadYawSameDir,
      p5YawSameDir
    );
    const fa = this.formulaAeroFactor;
    const yawOsMargin = 0.16 + 0.22 * fa;
    const absSlipHint =
      frame.bodySlipRad !== undefined && frame.bodySlipRad * frame.angVelY > 0
        ? Math.abs(frame.bodySlipRad)
        : 0;
    const formulaSlipOk =
      fa < 0.05 ||
      frame.bodySlipRad === undefined ||
      absSlipHint > 0.055 ||
      Math.abs(frame.angVelY) > yawBaseline + 0.55;
    const isOversteering =
      frame.speedMps > 8.0 &&
      Math.abs(frame.angVelY) > 0.28 &&
      frame.angVelY * yawErr > 0 &&
      formulaSlipOk &&
      Math.abs(frame.angVelY) > yawBaseline + yawOsMargin;
    const oversteerExcess = isOversteering
      ? Math.abs(frame.angVelY) - yawBaseline - yawOsMargin
      : 0;
    const oversteerSign = isOversteering ? Math.sign(frame.angVelY) : 0;
    const yawOversteerTerm =
      -oversteerSign * clamp(oversteerExcess * 2.4, 0, 1.45);

    const absBodySlip =
      frame.bodySlipRad !== undefined &&
      frame.bodySlipRad * frame.angVelY > 0
        ? Math.abs(frame.bodySlipRad)
        : 0;
    // Genuine tarmac/wet RWD power-oversteer: matching chassis slip + active rear wheelspin.
    // Zero overlap with clean trail-braking rotation (where wheelSlipRear <= 0.02).
    const isPowerOversteer =
      frame.speedMps > 8.0 &&
      absBodySlip > 0.095 &&
      frame.wheelSlipRear > 0.07;

    // Self-verifying quaternion body-slip countersteer: only assists when slip sign agrees with angVelY
    const bodySlipTerm =
      frame.speedMps > 8.0 &&
      frame.bodySlipRad !== undefined &&
      frame.bodySlipRad * frame.angVelY > 0 &&
      ((isOversteering && absBodySlip > 0.13) ||
        absBodySlip > 0.18 ||
        isPowerOversteer)
        ? -Math.sign(frame.bodySlipRad) *
          clamp(
            (absBodySlip - (isPowerOversteer ? 0.095 : 0.13)) *
              (isPowerOversteer ? 2.4 : 2.0),
            0,
            1.0
          )
        : 0;

    const effOversteerExcess = Math.max(
      oversteerExcess,
      isPowerOversteer ? (absBodySlip - 0.095) * 2.0 : 0
    );
    const stabilityBlend =
      effOversteerExcess > 0
        ? clamp(1.0 - effOversteerExcess * 2.2, 0.15, 1.0)
        : 1.0;

    // Mild high-speed DualSense steering boost (DualSense damps stick at high speed)
    const speedAuthority = 1.0 + clamp((frame.speedMps - 22) / 85, 0, 0.30);

    let targetWheelRad: number | undefined;
    let steerDesired: number;
    let antiCurbActive = false;

    // Yaw-gated blend between raw Demo steerRef and physics-sanitized steerRef.
    // Smoothly fades back to raw Demo steering whenever the car already has excess
    // yaw into the turn or is oversteering, preserving countersteer response.
    const rawLeadSteer = pLead.steerRef;
    const sanLeadSteer = this.sampleSanitizedSteerAtS(sLead);
    const sanDir = Math.sign(sanLeadSteer);
    const excessCornerYaw =
      sanDir !== 0
        ? sanDir * frame.angVelY - Math.max(0, sanDir * proj.yawRateRef)
        : 0;
    const cornerBodySlip =
      sanDir !== 0 && frame.bodySlipRad !== undefined
        ? sanDir * frame.bodySlipRad
        : 0;
    const slipSanFade = clamp(1.0 - (cornerBodySlip - 0.10) / 0.10, 0, 1);
    const sanFade =
      effOversteerExcess > 0
        ? 0
        : Math.min(
            clamp(1.0 - (excessCornerYaw - 0.08) / 0.14, 0, 1),
            slipSanFade
          );
    const effectiveLeadSteer =
      rawLeadSteer + (sanLeadSteer - rawLeadSteer) * sanFade;

    let stepDt = 1 / 60;
    if (this.lastStepMs === null) {
      if (frame.wheelRotation !== undefined) {
        this.wheelModelLagRad = frame.wheelRotation;
        this.wheelSlowResidualRad = 0;
      }
    } else {
      stepDt = clamp(
        (frame.receivedAtMs - this.lastStepMs) / 1000,
        0.005,
        0.05
      );
    }
    this.lastStepMs = frame.receivedAtMs;

    const lf = this.looseSurfaceFactor;
    const isLooseControl = lf >= 0.35;
    let betaRefNow = 0;
    let betaDirt = 0;
    let yawDirt = frame.angVelY;
    let wRefDirt = pLead.steerRef;
    if (lf >= 0.01) {
      const sBeta = proj.s + Math.max(2, frame.speedMps * 0.15);
      betaRefNow = this.sampleArrayAtS(this.demoBetaRef, sBeta, 0);
      const rawBeta = frame.bodySlipRad ?? betaRefNow;
      const alphaDirt = 1 - Math.exp(-stepDt / 0.030);
      if (this.filteredBetaRad === null) {
        this.filteredBetaRad = rawBeta;
        this.filteredYawRate = frame.angVelY;
      } else {
        this.filteredBetaRad +=
          (rawBeta - this.filteredBetaRad) * alphaDirt;
        this.filteredYawRate =
          (this.filteredYawRate ?? frame.angVelY) +
          (frame.angVelY - (this.filteredYawRate ?? frame.angVelY)) * alphaDirt;
      }
      betaDirt = this.filteredBetaRad;
      yawDirt = this.filteredYawRate ?? frame.angVelY;
      const sLeadDirt = proj.s + Math.max(3, frame.speedMps * (dt + 0.12));
      wRefDirt = this.sampleSanitizedSteerAtS(sLeadDirt);
    }

    if (this.profile.hasSteeringField && frame.wheelRotation !== undefined) {
      // Speed-aware anti-curb-cut guard: keep proven 0.55m threshold at <=180 km/h,
      // widen smoothly to 1.00m at >=270 km/h and taper off when already drifting
      // outward (unless deeply inside >=1.15m) so high-speed turn-in is never cut.
      let guardedLeadSteer = effectiveLeadSteer;
      const proInsideBonusM =
        proLatM * effectiveLeadSteer > 0
          ? Math.min(0.45, Math.abs(proLatM) * 0.5)
          : 0;
      const curbDeadzoneM =
        0.55 +
        clamp((frame.speedMps - 50.0) / 25.0, 0, 1) * 0.45 +
        proInsideBonusM;
      const leadDir = Math.sign(effectiveLeadSteer);
      const leadMag = Math.abs(effectiveLeadSteer);
      const inwardRateMps =
        leadDir * frame.speedMps * Math.sin(headingError);
      const inwardFloorMps =
        -0.45 - clamp((Math.abs(effLateralError) - 0.85) * 0.55, 0, 0.70);
      const curbThreat = clamp((inwardRateMps - inwardFloorMps) / 0.50, 0, 1);

      const prevAppliedU = this.config.invertSteering
        ? this.prevCmdHistory[2]
        : -this.prevCmdHistory[2];

      // Compute tarmac Smith Predictor state only when tarmac blend is active.
      const rackWBlend = clamp((frame.speedMps - 24.0) / 10.0, 0, 1);
      const effRackScale = 1.0 + (this.rackCapScale - 1.0) * rackWBlend;
      const baseWMax = Math.min(
        3.14,
        estimateDualSenseMaxWheelRad(frame.speedMps) * effRackScale
      );
      const binW =
        this.demoMaxWheelByBin[clamp(Math.floor(frame.speedMps / 10), 0, 9)];
      const formulaWMax = Math.max(
        baseWMax * (1.0 + 0.55 * clamp((frame.speedMps - 22.0) / 18.0, 0, 1)),
        binW * 1.02
      );
      const wModelMaxTarmac =
        fa > 0.01 ? baseWMax + (formulaWMax - baseWMax) * fa : baseWMax;
      const wModelInputTarmac =
        wModelMaxTarmac *
        Math.sign(prevAppliedU) *
        Math.pow(Math.abs(prevAppliedU), 1.15);
      const tauModelTarmac = clamp(
        0.72 - 0.32 * Math.abs(prevAppliedU),
        0.35,
        0.80
      );

      let wSlowResidual = clamp(this.wheelSlowResidualRad, -1.2, 1.2);
      if (lf < 0.99) {
        this.wheelModelLagRad +=
          (wModelInputTarmac - this.wheelModelLagRad) *
          (1 - Math.exp(-stepDt / tauModelTarmac));
        const rawResidual = frame.wheelRotation - this.wheelModelLagRad;
        this.wheelSlowResidualRad +=
          (rawResidual - this.wheelSlowResidualRad) *
          (1 - Math.exp(-stepDt / 0.35));
        wSlowResidual = clamp(this.wheelSlowResidualRad, -1.2, 1.2);
      }

      let uTarmac = 0;
      let targetWheelTarmac = 0;
      if (lf < 0.99) {
        // Full Smith Predictor below 194 km/h (54 m/s: covers low/mid chicanes plus
        // high-speed S-bends like Tokyo S-4 s=5505..5665m), blending to legacy by 223 km/h.
        // Extend cutoff on high-downforce Formula cars so 215-240 km/h sweepers stay damped.
        const smithWeight = clamp((62.0 + 38.0 * fa - frame.speedMps) / 8.0, 0, 1);

        const wRateLeadScale = clamp((60.0 - frame.speedMps) / 14.0, 0, 1);
        const wRateLead =
          frame.steeringAngularVelocity !== undefined && wRateLeadScale > 0
            ? clamp(
                frame.steeringAngularVelocity * 0.16 * wRateLeadScale,
                -0.95,
                0.95
              )
            : 0;
        const legacyEffectiveWheelRot = frame.wheelRotation + wRateLead;
        const smithEffectiveWheelRot = wModelInputTarmac + wSlowResidual;
        const effectiveWheelRot =
          legacyEffectiveWheelRot +
          (smithEffectiveWheelRot - legacyEffectiveWheelRot) * smithWeight;
        const wheelIntoTurn = leadDir * effectiveWheelRot;
        const wheelProgress = leadMag > 0.25 ? wheelIntoTurn / leadMag : 0;
        const curvAligned = clamp(
          (leadDir * proj.curvature - 0.001) / 0.003,
          0,
          1
        );
        const latInsideScale = clamp(
          (Math.abs(effLateralError) - 0.50) / 0.25,
          0,
          1
        );
        const wheelInTurnScale =
          curvAligned *
          latInsideScale *
          clamp((wheelProgress - 0.35) / 0.25, 0, 1) *
          clamp((wheelIntoTurn - 0.25) / 0.25, 0, 1);
        const effectiveCurbThreat = curbThreat * wheelInTurnScale;
        if (
          effectiveCurbThreat > 0 &&
          effLateralError * effectiveLeadSteer > 0 &&
          eyPred * effectiveLeadSteer > 0 &&
          Math.abs(eyPred) > curbDeadzoneM
        ) {
          const insideExcess = Math.abs(eyPred) - curbDeadzoneM;
          const minCurbScale =
            0.20 + clamp((Math.abs(proj.curvature) - 0.018) / 0.018, 0, 1) * 0.42;
          const rawScale = clamp(1.0 - insideExcess / 1.25, minCurbScale, 1.0);
          const insideScale = 1.0 - (1.0 - rawScale) * effectiveCurbThreat;
          guardedLeadSteer = effectiveLeadSteer * insideScale;
          antiCurbActive = true;
        }
        if (effOversteerExcess > 0.04) {
          guardedLeadSteer *= stabilityBlend;
        }

        // Closed-loop inner steering-wheel angle servo overcomes GT7 DualSense speed damping
        // without double-counting demo feedforward.
        const baseCorrection =
          headingTerm + crossTrackTerm * stabilityBlend + yawDampTerm;
        const countersteerCorrection = yawOversteerTerm + bodySlipTerm;
        const correction = baseCorrection + countersteerCorrection;
        const maxWheelDelta =
          clamp(1.30 - (frame.speedMps - 18) * 0.025, 0.85, 1.30) * effRackScale;
        const formulaSpeedDamp =
          fa > 0.01
            ? 1.0 - 0.35 * fa * clamp((frame.speedMps - 28.0) / 22.0, 0, 1)
            : 1.0;
        const rawBaseWheelCorr =
          1.40 * effRackScale * formulaSpeedDamp * baseCorrection;
        const isUnwindingLead = rawBaseWheelCorr * guardedLeadSteer < 0;
        const unwindAuthority =
          0.35 +
          clamp((Math.abs(eyPred) - 0.8) / 1.4, 0, 1) *
            Math.max(0, maxWheelDelta - 0.35);
        const effMaxWheelDelta = isUnwindingLead
          ? Math.max(maxWheelDelta, Math.abs(guardedLeadSteer) + unwindAuthority)
          : maxWheelDelta;
        const wheelCorrection =
          clamp(rawBaseWheelCorr, -effMaxWheelDelta, effMaxWheelDelta) +
          1.40 * countersteerCorrection;
        targetWheelTarmac = guardedLeadSteer + wheelCorrection;

        const uLegacy =
          clamp(guardedLeadSteer / 1.15, -1, 1) * 0.76 * speedAuthority +
          0.70 * correction +
          2.20 * (targetWheelTarmac - legacyEffectiveWheelRot);
        // Unbiased Implicit Smith Predictor: solves W_model(v)*u + wSlowResidual = targetWheelRad
        // directly with zero reversal lag and zero algebraic 60Hz chatter.
        const wSmithDesired = targetWheelTarmac - wSlowResidual;
        const uSmith =
          (wSmithDesired + 0.35 * formulaSpeedDamp * correction) /
          Math.max(0.55, wModelMaxTarmac);

        uTarmac = uLegacy + (uSmith - uLegacy) * smithWeight;
      }

      let uDirt = 0;
      let targetWheelDirt = 0;
      if (lf >= 0.01) {
        uDirt = this.computeDirtSteerU(
          frame,
          proj.s,
          effLateralError,
          headingError,
          betaRefNow,
          betaDirt,
          yawDirt
        );
        const wModelMaxDirt = clamp(
          1.80 / (0.4 + (0.6 * frame.speedMps) / 50.0),
          1.45,
          3.20
        );
        targetWheelDirt = clamp(uDirt * wModelMaxDirt, -4.0, 4.0);
        if (lf >= 0.99) {
          antiCurbActive = false;
        }
      }

      const uFinal =
        lf < 0.01
          ? uTarmac
          : lf >= 0.99
          ? uDirt
          : uTarmac + (uDirt - uTarmac) * lf;
      targetWheelRad =
        lf < 0.01
          ? targetWheelTarmac
          : lf >= 0.99
          ? targetWheelDirt
          : targetWheelTarmac + (targetWheelDirt - targetWheelTarmac) * lf;
      steerDesired = (uFinal + deltaSteerMlp) * this.config.steeringGain;
    } else if (isLooseControl) {
      const uDirt = this.computeDirtSteerU(
        frame,
        proj.s,
        effLateralError,
        headingError,
        betaRefNow,
        betaDirt,
        yawDirt
      );
      steerDesired = (uDirt + deltaSteerMlp) * this.config.steeringGain;
    } else {
      const ffSteer = lookaheadCurv * 44.0;
      steerDesired =
        (ffSteer * stabilityBlend +
          headingTerm +
          crossTrackTerm * stabilityBlend +
          yawDampTerm +
          yawOversteerTerm +
          bodySlipTerm +
          deltaSteerMlp) *
        this.config.steeringGain *
        speedAuthority;
    }

    // Map GT7 +LEFT -> DualSense leftX (-LEFT / +RIGHT)
    let stickX = -steerDesired;
    if (this.config.invertSteering) {
      stickX = -stickX;
    }

    stickX = clamp(stickX, -1, 1);
    // Slew-rate limiter to avoid DualSense oscillation
    const deltaSteer = clamp(
      stickX - this.lastSteerCmd,
      -MAX_STEER_SLEW_PER_FRAME,
      MAX_STEER_SLEW_PER_FRAME
    );
    const steerCmd = clamp(this.lastSteerCmd + deltaSteer, -1, 1);
    this.lastSteerCmd = steerCmd;
    this.prevCmdHistory = [steerCmd, this.prevCmdHistory[0], this.prevCmdHistory[1]];

    // E. Longitudinal Control: physics lookahead braking envelope + demo prior
    const proSpdNow = this.sampleArrayAtS(this.proactiveSpeedScale, proj.s, 1.0);
    const effSpeedScale = clamp(
      (this.config.speedScale + trim.speedScaleDelta) * proSpdNow,
      0.55,
      1.25
    );
    let vTarget = proj.vRef * effSpeedScale;
    const brakeRampLagM =
      frame.brake < 0.25 ? frame.speedMps * (dt + 0.055) : 0;

    for (let d = 5; d <= 110; d += 5) {
      if (proj.s < this.effectiveFinishS && proj.s + d > this.effectiveFinishS) {
        break;
      }
      const sampleS = Math.min(proj.s + d, this.effectiveFinishS);
      const sample = sampleAtS(this.profile, sampleS);
      const sampleTrim = this.getTrimAtS(sampleS);
      const sampleProSpd = this.sampleArrayAtS(
        this.proactiveSpeedScale,
        sampleS,
        1.0
      );
      const sampleScale = clamp(
        (this.config.speedScale + sampleTrim.speedScaleDelta) * sampleProSpd,
        0.55,
        1.25
      );
      const vAhead = sample.vRef * sampleScale;
      const effectiveDist = Math.max(0, d - trim.brakeAdvanceM - brakeRampLagM);
      const vMidBrk = 0.5 * (frame.speedMps + vAhead);
      const effBrkDecel =
        fa > 0.01
          ? clamp(
              18.0 +
                (this.maxBrakeDecelMps2 - 18.0) *
                  clamp((vMidBrk - 28.0) / 22.0, 0, 1),
              15.2,
              this.maxBrakeDecelMps2
            )
          : this.maxBrakeDecelMps2;
      const vMaxAllowed = Math.sqrt(
        Math.max(0, vAhead * vAhead + 2 * effBrkDecel * effectiveDist)
      );
      if (vMaxAllowed < vTarget) {
        vTarget = vMaxAllowed;
      }
    }

    // Standing start launch ramp
    let throttleCmd = 0;
    let brakeCmd = 0;

    if (
      this.profile.isStandingStart &&
      proj.s < 14 &&
      frame.speedMps < 5.0 &&
      vTarget > 1.0
    ) {
      throttleCmd = 0.72 + 0.28 * clamp(frame.speedMps / 4.0, 0, 1);
      brakeCmd = 0;
    } else {
      const speedErr = vTarget - frame.speedMps;
      const sanThrPedal = this.sampleArrayAtS(
        this.sanitizedThrottleRef,
        sPedal,
        pPedal.throttleRef
      );
      const sanBrkPedal = this.sampleArrayAtS(
        this.sanitizedBrakeRef,
        sPedal,
        pPedal.brakeRef
      );
      const demoPrior = sanThrPedal - sanBrkPedal;
      const latGNow =
        (frame.speedMps * frame.speedMps * Math.abs(lookaheadCurv)) / 9.81;
      const formulaMidCornerPartial =
        fa > 0.01 &&
        !isLooseControl &&
        sanBrkPedal < 0.05 &&
        sanThrPedal > 0.15 &&
        sanThrPedal < 0.88 &&
        latGNow > 2.2 &&
        speedErr > 0;
      const pedalKp = isLooseControl
        ? 0.50
        : formulaMidCornerPartial
        ? 0.16
        : 0.48;
      let rawPedal = pedalKp * speedErr + 1.0 * demoPrior + deltaPedalMlp;
      if (formulaMidCornerPartial) {
        rawPedal = Math.min(rawPedal, sanThrPedal + 0.14);
      }

      if (isLooseControl && sanBrkPedal < 0.05 && speedErr > -1.4) {
        // Keep 4WD nose-axis thrust alive during controlled gravel drifts instead
        // of cutting throttle to near-zero, EXCEPT when entering a slower corner.
        const approachingSlower = p25.vRef < proj.vRef - 1.5;
        const inCornerDrift =
          Math.abs(betaDirt) > 0.14 || Math.abs(proj.curvature) > 0.008;
        const maxOverspeed = approachingSlower ? -0.7 : -1.4;
        const minDriftThr =
          sanThrPedal > 0.35 && inCornerDrift && speedErr > maxOverspeed
            ? 0.38
            : 0.0;
        throttleCmd = clamp(rawPedal, minDriftThr, 1);
        brakeCmd = 0;
      } else if (rawPedal >= 0.02) {
        throttleCmd = clamp(rawPedal, 0, 1);
        brakeCmd = 0;
      } else if (rawPedal <= -0.05) {
        throttleCmd = 0;
        brakeCmd = clamp(-rawPedal, 0, 1);
      } else {
        // Gentle coasting zone
        throttleCmd = 0;
        brakeCmd = 0;
      }

      if (!isLooseControl) {
        const flatStraight =
          sanThrPedal >= 0.95 &&
          sanBrkPedal < 0.02 &&
          Math.abs(lookaheadCurv) < 0.0030 &&
          proSpdNow >= 0.995 &&
          this.config.speedScale >= 0.98 &&
          trim.speedScaleDelta > -0.04 &&
          vTarget >= proj.vRef * effSpeedScale - 0.5 &&
          Math.abs(effLateralError) < 1.2 &&
          Math.abs(stickX) < 0.65;
        if (
          flatStraight ||
          (sanThrPedal >= 0.92 &&
            sanBrkPedal < 0.05 &&
            (effSpeedScale >= 0.98 ||
              (Math.abs(lookaheadCurv) < 0.0035 &&
                proSpdNow >= 0.995 &&
                effSpeedScale >= 0.95)) &&
            speedErr >= -0.4 &&
            Math.abs(effLateralError) < 1.0 &&
            Math.abs(stickX) < 0.85)
        ) {
          throttleCmd = 1.0;
          brakeCmd = 0;
        }
      }

      if (
        sanBrkPedal > (isLooseControl ? 0.15 : 0.2) &&
        frame.speedMps >= vTarget - 0.8
      ) {
        throttleCmd = 0;
        brakeCmd = Math.max(
          brakeCmd,
          clamp(sanBrkPedal * (isLooseControl ? 0.90 : 0.88), 0, 1)
        );
      }
    }

    // Corner understeer / wide-drift protection:
    // In GT7 XZ plane, +curv/+steerRef = LEFT turn (outside = -ey, nose-out = -ep),
    // -curv/-steerRef = RIGHT turn (outside = +ey, nose-out = +ep).
    const turnSign = isLooseControl
      ? Math.abs(proj.curvature) > 0.0018
        ? Math.sign(proj.curvature)
        : Math.abs(wRefDirt) > 0.25
        ? Math.sign(wRefDirt)
        : 0
      : Math.abs(lookaheadCurv) > 0.0018
      ? Math.sign(lookaheadCurv)
      : Math.abs(effectiveLeadSteer) > 0.15
      ? Math.sign(effectiveLeadSteer)
      : 0;

    let wideLiftActive = false;
    let saveBrakeActive = false;
    let softTcsActive = false;
    let oversteerFeatherActive = false;
    let softAbsActive = false;

    if (isLooseControl) {
      // Dirt spinout feather: only intervenes beyond sweet-spot rally drift angle.
      const slipSpinExcess = Math.max(
        0,
        Math.abs(betaDirt) - Math.max(0.50, Math.abs(betaRefNow) + 0.24)
      );
      if (slipSpinExcess > 0.02 && throttleCmd > 0.35) {
        const floor = Math.abs(betaDirt) > 0.62 ? 0.30 : 0.55;
        const maxSlipThr = clamp(1.0 - slipSpinExcess * 2.5, floor, 1.0);
        if (throttleCmd > maxSlipThr) {
          throttleCmd = maxSlipThr;
          oversteerFeatherActive = true;
        }
      }

      // Dirt wide-drift guard: preserves 4WD pull up to 50% throttle unless severely wide.
      if (turnSign !== 0 && frame.speedMps > 12.0) {
        const outErr = -turnSign * effLateralError;
        const outRate = -turnSign * frame.speedMps * Math.sin(headingError);
        const outPred = outErr + 0.35 * outRate;
        if (outPred > 2.8 && outErr > 1.8) {
          const sev = clamp((outPred - 2.8) / 2.4, 0, 1);
          const maxWideThr = clamp(1.0 - sev * 0.50, 0.50, 1.0);
          if (throttleCmd > maxWideThr) {
            throttleCmd = maxWideThr;
            wideLiftActive = true;
          }
          if (
            outPred > 4.2 &&
            outErr > 2.8 &&
            outRate > 0.45 &&
            frame.speedMps > proj.vRef * 0.85
          ) {
            throttleCmd = 0;
            brakeCmd = Math.max(
              brakeCmd,
              clamp((outPred - 4.2) * 0.28, 0, 0.55)
            );
            saveBrakeActive = true;
          }
        }
      }

      // Gravel TCS: allow healthy 10-24% dirt wheelspin before gently feathering.
      const effTcsThresh = clamp(
        this.config.tcsSlipThreshold + 0.17 * lf,
        0.09,
        0.28
      );
      if (
        frame.speedMps > 3.0 &&
        throttleCmd > 0.1 &&
        frame.wheelSlipRear > effTcsThresh
      ) {
        throttleCmd *= clamp(
          1.0 - (frame.wheelSlipRear - effTcsThresh) * 2.8,
          0.30,
          1.0
        );
        softTcsActive = true;
      }
    } else {
      if (turnSign !== 0 && frame.speedMps > 12.0) {
        const inProactiveZone = proLatM * turnSign > 0;
        const wallLatErr = inProactiveZone
          ? proj.lateralError - trim.lateralOffsetM
          : effLateralError;
        const wallOutwardErrM = -turnSign * wallLatErr;
        // Banking-unbiased instantaneous velocity heading error (eliminates ~0.43deg
        // false outward bias caused by body-frame angVelY < v*curv on banked turns).
        const trueVelEp = wrapAngleRad(
          frame.headingRad -
            (proj.refHeadingRad - proj.curvature * frame.speedMps * dt)
        );
        const velOutwardRateMps =
          -turnSign * frame.speedMps * Math.sin(trueVelEp);
        const outwardErrM = wallOutwardErrM;
        const outwardRateMps = inProactiveZone
          ? velOutwardRateMps
          : -turnSign * frame.speedMps * Math.sin(headingError);
        const outwardPredM = outwardErrM + 0.35 * outwardRateMps;
        const steerSaturated = Math.abs(stickX) >= 0.88;

        const wheelDeficitRad =
          targetWheelRad !== undefined && frame.wheelRotation !== undefined
            ? Math.sign(targetWheelRad) * (targetWheelRad - frame.wheelRotation)
            : 0;
        const isCornerExitOpening =
          Math.abs(p45.curvature) < Math.abs(proj.curvature) * 0.885 ||
          Math.abs(p25.steerRef) < Math.abs(pLead.steerRef) * 0.82;
        const isUltraHighSpeed = frame.speedMps >= 65.0;

        // Universal DualSense Rotation-Before-Throttle Guard (mid-corner 137..234 km/h):
        // When steering is hard-capped mid-corner (not yet opening onto exit straight),
        // smoothly modulate throttle down (ZERO brake) to keep front-axle weight transfer
        // until rotation aligns with the exit tangent, then unleash full throttle.
        if (
          frame.speedMps > 38.0 &&
          !isUltraHighSpeed &&
          (proLatM * turnSign > 0.25 || fa > 0.5) &&
          !isCornerExitOpening &&
          steerSaturated &&
          wheelDeficitRad > 0.28 &&
          throttleCmd > 0.15 &&
          brakeCmd < 0.05
        ) {
          if (velOutwardRateMps > -0.90) {
            const rotSev = clamp((velOutwardRateMps + 0.90) / 0.95, 0, 1);
            const rotMaxThr = clamp(1.0 - rotSev, 0.0, 1.0);
            if (throttleCmd > rotMaxThr) {
              wideLiftActive = true;
            }
            throttleCmd = Math.min(throttleCmd, rotMaxThr);
          }
        }

        // High-speed DualSense steering-ceiling guard (>137 km/h):
        if (
          frame.speedMps > 38.0 &&
          steerSaturated &&
          wheelDeficitRad > 0.22 &&
          velOutwardRateMps > 0.25
        ) {
          const predHorizon = isUltraHighSpeed ? 0.50 : 0.45;
          const ceilPredM = wallOutwardErrM + predHorizon * velOutwardRateMps;
          const fastOutwardDiverge =
            !isUltraHighSpeed &&
            velOutwardRateMps > 1.35 &&
            wallOutwardErrM > 0.30;
          const liftPredThresh = isUltraHighSpeed
            ? 0.72
            : isCornerExitOpening && !fastOutwardDiverge
            ? 1.85
            : 1.05;
          const liftErrMin = isUltraHighSpeed
            ? 0.05
            : isCornerExitOpening && !fastOutwardDiverge
            ? 0.90
            : 0.25;
          const brakePredThresh = isUltraHighSpeed
            ? 1.35
            : isCornerExitOpening
            ? 2.85
            : 1.75;
          const brakeErrMin = isUltraHighSpeed
            ? 0.45
            : isCornerExitOpening
            ? 2.00
            : 0.85;
          if (ceilPredM > liftPredThresh && wallOutwardErrM > liftErrMin) {
            const ceilSev = clamp((ceilPredM - liftPredThresh) / 1.15, 0, 1);
            const minThrFloor =
              isCornerExitOpening &&
              !fastOutwardDiverge &&
              wallOutwardErrM < 1.90
                ? 0.45
                : 0.0;
            const ceilMaxThrottle = clamp(1.0 - ceilSev, minThrFloor, 1.0);
            if (throttleCmd > ceilMaxThrottle) {
              wideLiftActive = true;
            }
            throttleCmd = Math.min(throttleCmd, ceilMaxThrottle);
            if (
              oversteerExcess <= 0.10 &&
              ceilPredM > brakePredThresh &&
              wallOutwardErrM > brakeErrMin &&
              velOutwardRateMps > 0.45
            ) {
              const ceilBrake = clamp(
                (ceilPredM - brakePredThresh) * (fa > 0.5 ? 0.35 : 0.25),
                0,
                fa > 0.5 ? 0.55 : 0.35
              );
              throttleCmd = 0;
              brakeCmd = Math.max(brakeCmd, ceilBrake);
              saveBrakeActive = true;
            }
          }
        }

        const stdLiftThresh =
          isCornerExitOpening && inProactiveZone ? 1.95 : 1.35;
        const stdBrkPredThresh =
          isCornerExitOpening && inProactiveZone ? 2.95 : 2.35;
        const stdBrkErrThresh =
          isCornerExitOpening && inProactiveZone ? 2.30 : 1.85;
        if (
          outwardPredM > stdLiftThresh &&
          (steerSaturated || outwardErrM > stdLiftThresh + 0.20)
        ) {
          const wideSeverity = clamp((outwardPredM - stdLiftThresh) / 1.8, 0, 1);
          const satBoost = steerSaturated ? 1.15 : 0.75;
          const liftFactor = clamp(wideSeverity * satBoost, 0, 1);
          const minFloor =
            outwardErrM > stdBrkErrThresh + 0.35 && outwardRateMps > 0.45
              ? 0.0
              : inProactiveZone
              ? 0.30
              : 0.25;
          const maxThrottle = clamp(1.0 - liftFactor * 0.85, minFloor, 1.0);
          if (throttleCmd > maxThrottle) {
            wideLiftActive = true;
          }
          throttleCmd = Math.min(throttleCmd, maxThrottle);

          if (
            oversteerExcess <= 0.10 &&
            outwardPredM > stdBrkPredThresh &&
            steerSaturated &&
            outwardErrM > stdBrkErrThresh &&
            outwardRateMps > 0.35
          ) {
            const saveBrake = clamp(
              (outwardPredM - stdBrkPredThresh) * 0.28 +
                Math.max(0, outwardRateMps) * 0.08,
              0,
              0.55
            );
            throttleCmd = 0;
            brakeCmd = Math.max(brakeCmd, saveBrake);
            saveBrakeActive = true;
          }
        }
      } else if (
        frame.speedMps > 15.0 &&
        Math.abs(effLateralError) > 1.8 &&
        effLateralError * headingError > 0
      ) {
        // Off-line drift guard on low-curvature exits
        const excess = clamp((Math.abs(effLateralError) - 1.8) / 2.0, 0, 1);
        const minFloor = oversteerExcess > 0.10 ? 0.2 : 0.1;
        const maxThrottle = clamp(1.0 - excess * 0.85, minFloor, 1.0);
        if (throttleCmd > maxThrottle) {
          wideLiftActive = true;
        }
        throttleCmd = Math.min(throttleCmd, maxThrottle);
      }

      // Dry-friendly two-stage soft wheel-slip TCS: preserves dry corner-exit traction
      // at 0.07-0.09 slip while still cutting wet wheelspin (>0.13) decisively.
      const formulaTcsTighten =
        fa > 0.01 && Math.abs(lookaheadCurv) > 0.008 ? 0.025 * fa : 0;
      const hairpinTighten =
        Math.abs(lookaheadCurv) > 0.015 || isOversteering
          ? Math.min(
              0.015,
              Math.abs(lookaheadCurv) * 0.5 + (isOversteering ? 0.01 : 0)
            )
          : 0;
      const straightRelax =
        !isOversteering && Math.abs(frame.bodySlipRad ?? 0) < 0.08
          ? clamp((0.006 - Math.abs(lookaheadCurv)) / 0.003, 0, 1) * 0.03
          : 0;
      const effTcsThresh = clamp(
        this.config.tcsSlipThreshold -
          hairpinTighten -
          formulaTcsTighten +
          straightRelax,
        fa > 0.01 ? 0.060 : 0.075,
        Math.min(0.125, this.config.tcsSlipThreshold + 0.03)
      );
      if (
        frame.speedMps > 3.0 &&
        throttleCmd > 0.1 &&
        frame.wheelSlipRear > effTcsThresh
      ) {
        const excess = frame.wheelSlipRear - effTcsThresh;
        const cut =
          excess <= 0.05
            ? excess * 2.4
            : 0.05 * 2.4 + (excess - 0.05) * 5.8;
        throttleCmd *= clamp(1.0 - cut, 0.08, 1.0);
        softTcsActive = true;
      }

      // Smooth oversteer throttle feathering (settles rear without lift-off snap).
      // Couples body slip with active rear wheelspin so high-power RWD cars catch
      // power-oversteer early (>4.9 deg + >7% rear slip) without touching clean
      // trail-braking or grip exits.
      const slipOversteerExcess =
        absBodySlip > 0.17 ? absBodySlip - 0.17 : 0;
      const powerOversteerSev =
        absBodySlip > 0.085 && frame.wheelSlipRear > 0.07
          ? (absBodySlip - 0.085) * 3.2 + (frame.wheelSlipRear - 0.07) * 4.5
          : 0;
      const effOvFeather = Math.max(
        oversteerExcess,
        slipOversteerExcess * 1.6,
        powerOversteerSev
      );
      if (effOvFeather > 0.12 && throttleCmd > 0.20) {
        const maxOvThrottle = clamp(1.0 - effOvFeather * 1.8, 0.18, 1.0);
        if (throttleCmd > maxOvThrottle) {
          oversteerFeatherActive = true;
        }
        throttleCmd = Math.min(throttleCmd, maxOvThrottle);
      }
    }

    // Soft wheel-lock ABS (respect GT7 built-in ABS peak slip up to 0.26)
    const effAbsThresh = Math.max(0.26, this.config.absSlipThreshold);
    if (
      frame.speedMps > 5.0 &&
      brakeCmd > 0.1 &&
      frame.wheelSlipFront < -effAbsThresh
    ) {
      const excess = -frame.wheelSlipFront - effAbsThresh;
      brakeCmd *= clamp(1.0 - excess * 2.5, 0.35, 1.0);
      softAbsActive = true;
    }

    let guardFlags = "";
    if (antiCurbActive) guardFlags += "C";
    if (isLooseControl ? oversteerFeatherActive : isOversteering || oversteerFeatherActive) {
      guardFlags += "O";
    }
    if (!isLooseControl && bodySlipTerm !== 0) guardFlags += "B";
    if (wideLiftActive) guardFlags += "W";
    if (saveBrakeActive) guardFlags += "S";
    if (softTcsActive) guardFlags += "T";
    if (softAbsActive) guardFlags += "A";

    // F. Automatic MT Shifting
    const now = frame.receivedAtMs;
    let shiftAction: "none" | "up" | "down" = "none";
    const upMask =
      this.config.shiftButtonLayout === "r1_l1"
        ? GT7_BUTTONS.R1
        : GT7_BUTTONS.CROSS;
    const downMask =
      this.config.shiftButtonLayout === "r1_l1"
        ? GT7_BUTTONS.L1
        : GT7_BUTTONS.BOX;

    if (this.pendingUpshiftCheck) {
      if (frame.currentGear > this.pendingUpshiftCheck.prevGear) {
        this.shiftFailStreak = 0;
        this.shiftNoEffectWarning = false;
        this.pendingUpshiftCheck = null;
      } else if (now >= this.pendingUpshiftCheck.deadlineMs) {
        this.shiftFailStreak += 1;
        this.pendingUpshiftCheck = null;
        if (this.shiftFailStreak >= 3) {
          this.shiftNoEffectWarning = true;
        }
      }
    }

    if (this.pendingDownshiftCheck) {
      if (frame.currentGear < this.pendingDownshiftCheck.prevGear) {
        this.downshiftFailStreak = 0;
        this.pendingDownshiftCheck = null;
      } else if (now >= this.pendingDownshiftCheck.deadlineMs) {
        this.downshiftFailStreak += 1;
        this.pendingDownshiftCheck = null;
        if (this.downshiftFailStreak >= 3) {
          this.downshiftDisabledForRun = true;
        }
      }
    }

    if (this.config.autoShift && frame.speedMps > 2.5) {
      if (now >= this.shiftHoldUntilMs) {
        this.shiftButtonMask = 0;
      }
      if (now >= this.shiftCooldownUntilMs && this.shiftButtonMask === 0) {
        const shiftRpm =
          frame.minAlertRpm > 2000
            ? frame.minAlertRpm * 0.98
            : this.profile.estimatedShiftRpm;
        const demoHoldsCurrentGear =
          this.demoHasGearShifts &&
          proj.gearRef >= 1 &&
          frame.currentGear === proj.gearRef &&
          !frame.flags.revLimiter;
        const demoShiftTargetRpm =
          this.profile.estimatedShiftRpm > 2000
            ? this.profile.estimatedShiftRpm
            : shiftRpm;
        const safeDemoShiftRpm =
          frame.maxAlertRpm > shiftRpm
            ? Math.min(
                frame.maxAlertRpm * 0.96,
                Math.max(shiftRpm, demoShiftTargetRpm * 0.96)
              )
            : Math.max(shiftRpm, demoShiftTargetRpm * 0.96);
        const rpmUpshiftThresh = demoHoldsCurrentGear
          ? frame.maxAlertRpm > shiftRpm
            ? Math.min(frame.maxAlertRpm * 0.96, shiftRpm * 1.07)
            : shiftRpm * 1.04
          : Math.max(shiftRpm, safeDemoShiftRpm);
        const needRpmUpshift = frame.rpm >= rpmUpshiftThresh && throttleCmd > 0.2;
        const needDemoUpshift =
          proj.gearRef > frame.currentGear &&
          frame.rpm >= safeDemoShiftRpm &&
          throttleCmd > 0.2;
        const needDemoDownshift =
          this.demoHasGearShifts &&
          frame.currentGear > 1 &&
          proj.gearRef >= 1 &&
          frame.currentGear > proj.gearRef &&
          frame.rpm < shiftRpm * 0.7;
        const needBogDownshift =
          frame.currentGear > 2 &&
          frame.rpm < shiftRpm * 0.52 &&
          throttleCmd > 0.45 &&
          frame.speedMps < proj.vRef * 0.8;
        if (
          frame.currentGear >= 1 &&
          frame.currentGear < 8 &&
          (needRpmUpshift || needDemoUpshift)
        ) {
          this.shiftButtonMask = upMask;
          this.shiftHoldUntilMs = now + SHIFT_HOLD_MS;
          this.shiftCooldownUntilMs = now + SHIFT_COOLDOWN_MS;
          this.pendingUpshiftCheck = {
            prevGear: frame.currentGear,
            deadlineMs: now + 500,
          };
          shiftAction = "up";
        } else if (
          !this.downshiftDisabledForRun &&
          (needDemoDownshift || needBogDownshift)
        ) {
          this.shiftButtonMask = downMask;
          this.shiftHoldUntilMs = now + SHIFT_HOLD_MS;
          this.shiftCooldownUntilMs = now + SHIFT_COOLDOWN_MS;
          this.pendingDownshiftCheck = {
            prevGear: frame.currentGear,
            deadlineMs: now + 500,
          };
          shiftAction = "down";
        }
      }
    } else {
      this.shiftButtonMask = 0;
    }

    // G. Update online latency & sign diagnostics
    this.updateDiagnostics(frame, steerCmd, throttleCmd, brakeCmd);
    const latStats = this.getLatencyStats();

    const output: Gt7ControllerOutput = {
      buttons: this.shiftButtonMask,
      l2State: Math.round(clamp(brakeCmd, 0, 1) * 255),
      r2State: Math.round(clamp(throttleCmd, 0, 1) * 255),
      leftX: Math.round(clamp(steerCmd, -1, 1) * 32767),
      leftY: 0,
      rightX: 0,
      rightY: 0,
    };

    return {
      output,
      debug: {
        s: proj.s,
        lateralErrorM: effLateralError,
        rawLateralErrorM: proj.lateralError,
        headingErrorRad: headingError,
        curvature: proj.curvature,
        vRefMps: proj.vRef,
        vTargetMps: vTarget,
        steerCmd,
        throttleCmd,
        brakeCmd,
        deltaSteerMlp,
        deltaPedalMlp,
        wheelRotation: frame.wheelRotation,
        targetWheelRad,
        wheelRate: frame.steeringAngularVelocity,
        yawRate: frame.angVelY,
        bodySlipDeg:
          frame.bodySlipRad !== undefined
            ? (frame.bodySlipRad * 180) / Math.PI
            : undefined,
        guardFlags,
        shiftAction,
        shiftNoEffectWarning: this.shiftNoEffectWarning,
        measuredLatencyMs: latStats.avgMs,
        latencyJitterMs: latStats.jitterMs,
        steeringSignWarning: this.steeringSignWarning,
      },
    };
  }
}
