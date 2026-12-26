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
  yawRate: number;
  bodySlipDeg?: number;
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

export class Gt7HybridController {
  private readonly profile: TrackProfile;
  private config: AutopilotConfig;
  private segments: SegmentTrim[];
  private mlp: ResidualMlp;

  private lastIndexHint = 0;
  private lastSteerCmd = 0;
  private prevCmdHistory: number[] = [0, 0, 0];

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
    let minGear = Infinity;
    let maxGear = -Infinity;
    for (const pt of profile.points) {
      if (pt.gearRef >= 1 && pt.gearRef <= 8) {
        if (pt.gearRef < minGear) minGear = pt.gearRef;
        if (pt.gearRef > maxGear) maxGear = pt.gearRef;
      }
    }
    this.demoHasGearShifts = maxGear > minGear;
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
    const effLateralError = proj.lateralError - trim.lateralOffsetM;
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
    const latLookaheadM = Math.min(10.0, frame.speedMps * 0.22);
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

    // Active oversteer stability: genuine oversteer spins faster than desiredYawRate
    // in the same direction (never triggers on understeer where |angVelY| < |desiredYawRate|).
    const isOversteering =
      frame.speedMps > 8.0 &&
      frame.angVelY * yawErr > 0 &&
      Math.abs(yawErr) > 0.16;
    const oversteerExcess = isOversteering ? Math.abs(yawErr) - 0.16 : 0;
    const oversteerSign = isOversteering ? Math.sign(frame.angVelY) : 0;
    const yawOversteerTerm =
      -oversteerSign * clamp(oversteerExcess * 2.4, 0, 1.45);

    // Self-verifying quaternion body-slip countersteer: only assists when slip sign agrees with angVelY
    const bodySlipTerm =
      frame.speedMps > 8.0 &&
      frame.bodySlipRad !== undefined &&
      frame.bodySlipRad * frame.angVelY > 0 &&
      Math.abs(frame.bodySlipRad) > 0.08
        ? -Math.sign(frame.bodySlipRad) *
          clamp((Math.abs(frame.bodySlipRad) - 0.08) * 1.8, 0, 0.90)
        : 0;

    const stabilityBlend =
      oversteerExcess > 0
        ? clamp(1.0 - oversteerExcess * 2.2, 0.15, 1.0)
        : 1.0;

    // Mild high-speed DualSense steering boost (DualSense damps stick at high speed)
    const speedAuthority = 1.0 + clamp((frame.speedMps - 22) / 85, 0, 0.30);

    let targetWheelRad: number | undefined;
    let steerDesired: number;

    if (this.profile.hasSteeringField && frame.wheelRotation !== undefined) {
      // Anti-curb-cut guard: if car is already >0.55m to the INSIDE of the upcoming turn
      // and predicted to stay inside, attenuate demo steering feedforward so we don't keep
      // cutting over the inside curb or hitting inside walls without chopping apexes when drifting out.
      let guardedLeadSteer = pLead.steerRef;
      if (
        effLateralError * pLead.steerRef > 0 &&
        eyPred * pLead.steerRef > 0 &&
        Math.abs(eyPred) > 0.55
      ) {
        const insideExcess = Math.abs(eyPred) - 0.55;
        const insideScale = clamp(1.0 - insideExcess / 1.25, 0.20, 1.0);
        guardedLeadSteer = pLead.steerRef * insideScale;
      }
      if (oversteerExcess > 0.04) {
        guardedLeadSteer *= stabilityBlend;
      }

      // Closed-loop inner steering-wheel angle servo overcomes GT7 DualSense speed damping
      // without double-counting demo feedforward.
      const correction =
        headingTerm +
        crossTrackTerm * stabilityBlend +
        yawDampTerm +
        yawOversteerTerm +
        bodySlipTerm;
      let wheelCorrection = 1.40 * correction;
      if (oversteerExcess === 0 && bodySlipTerm === 0) {
        const maxWheelDelta = clamp(
          1.25 - (frame.speedMps - 18) * 0.04,
          0.55,
          1.25
        );
        wheelCorrection = clamp(wheelCorrection, -maxWheelDelta, maxWheelDelta);
      }
      targetWheelRad = guardedLeadSteer + wheelCorrection;
      const wheelServoTerm = 2.20 * (targetWheelRad - frame.wheelRotation);
      const ffSteer =
        clamp(guardedLeadSteer / 1.15, -1, 1) * 0.76 * speedAuthority;
      steerDesired =
        (ffSteer + 0.70 * correction + wheelServoTerm + deltaSteerMlp) *
        this.config.steeringGain;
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
    const effSpeedScale = clamp(
      this.config.speedScale + trim.speedScaleDelta,
      0.55,
      1.25
    );
    let vTarget = proj.vRef * effSpeedScale;

    for (let d = 5; d <= 110; d += 5) {
      if (proj.s < this.effectiveFinishS && proj.s + d > this.effectiveFinishS) {
        break;
      }
      const sampleS = Math.min(proj.s + d, this.effectiveFinishS);
      const sample = sampleAtS(this.profile, sampleS);
      const sampleTrim = this.getTrimAtS(sampleS);
      const sampleScale = clamp(
        this.config.speedScale + sampleTrim.speedScaleDelta,
        0.55,
        1.25
      );
      const vAhead = sample.vRef * sampleScale;
      const effectiveDist = Math.max(0, d - trim.brakeAdvanceM);
      const vMaxAllowed = Math.sqrt(
        Math.max(0, vAhead * vAhead + 2 * MAX_BRAKE_DECEL_MPS2 * effectiveDist)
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
      const demoPrior = pPedal.throttleRef - pPedal.brakeRef;
      const rawPedal = 0.48 * speedErr + 1.0 * demoPrior + deltaPedalMlp;

      if (rawPedal >= 0.02) {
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

      if (
        pPedal.throttleRef >= 0.92 &&
        pPedal.brakeRef < 0.05 &&
        effSpeedScale >= 0.98 &&
        speedErr >= -0.4 &&
        Math.abs(effLateralError) < 1.0 &&
        Math.abs(stickX) < 0.85
      ) {
        throttleCmd = 1.0;
        brakeCmd = 0;
      }

      if (pPedal.brakeRef > 0.2 && frame.speedMps >= vTarget - 0.8) {
        throttleCmd = 0;
        brakeCmd = Math.max(brakeCmd, clamp(pPedal.brakeRef * 0.88, 0, 1));
      }
    }

    // Corner understeer / wide-drift protection:
    // In GT7 XZ plane, +curv/+steerRef = LEFT turn (outside = -ey, nose-out = -ep),
    // -curv/-steerRef = RIGHT turn (outside = +ey, nose-out = +ep).
    const turnSign =
      Math.abs(lookaheadCurv) > 0.0018
        ? Math.sign(lookaheadCurv)
        : Math.abs(pLead.steerRef) > 0.15
        ? Math.sign(pLead.steerRef)
        : 0;

    if (turnSign !== 0 && frame.speedMps > 12.0) {
      const outwardErrM = -turnSign * effLateralError;
      const outwardRateMps =
        -turnSign * frame.speedMps * Math.sin(headingError);
      const outwardPredM = outwardErrM + 0.35 * outwardRateMps;
      const steerSaturated = Math.abs(stickX) >= 0.88;

      if (outwardPredM > 1.35 && (steerSaturated || outwardErrM > 1.55)) {
        const wideSeverity = clamp((outwardPredM - 1.35) / 1.8, 0, 1);
        const satBoost = steerSaturated ? 1.15 : 0.75;
        const liftFactor = clamp(wideSeverity * satBoost, 0, 1);
        const minFloor =
          outwardErrM > 2.2 && outwardRateMps > 0.45 ? 0.0 : 0.25;
        const maxThrottle = clamp(1.0 - liftFactor * 0.85, minFloor, 1.0);
        throttleCmd = Math.min(throttleCmd, maxThrottle);

        if (
          oversteerExcess <= 0.10 &&
          outwardPredM > 2.35 &&
          steerSaturated &&
          outwardErrM > 1.85 &&
          outwardRateMps > 0.35
        ) {
          const saveBrake = clamp(
            (outwardPredM - 2.35) * 0.28 + Math.max(0, outwardRateMps) * 0.08,
            0,
            0.55
          );
          throttleCmd = 0;
          brakeCmd = Math.max(brakeCmd, saveBrake);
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
      throttleCmd = Math.min(throttleCmd, clamp(1.0 - excess * 0.85, minFloor, 1.0));
    }

    // Curvature-aware soft wheel-slip TCS (friction circle + wet wheelspin cut)
    const effTcsThresh = clamp(
      this.config.tcsSlipThreshold -
        Math.min(0.03, Math.abs(lookaheadCurv) * 2.0),
      0.05,
      this.config.tcsSlipThreshold
    );
    if (
      frame.speedMps > 3.0 &&
      throttleCmd > 0.1 &&
      frame.wheelSlipRear > effTcsThresh
    ) {
      const excess = frame.wheelSlipRear - effTcsThresh;
      throttleCmd *= clamp(1.0 - excess * 5.2, 0.08, 1.0);
    }

    // Smooth oversteer throttle feathering (settles rear without lift-off snap)
    if (oversteerExcess > 0.12 && throttleCmd > 0.25) {
      throttleCmd = Math.min(
        throttleCmd,
        clamp(1.0 - oversteerExcess * 1.8, 0.25, 1.0)
      );
    }

    // Soft wheel-lock ABS
    if (
      frame.speedMps > 5.0 &&
      brakeCmd > 0.1 &&
      frame.wheelSlipFront < -this.config.absSlipThreshold
    ) {
      const excess = -frame.wheelSlipFront - this.config.absSlipThreshold;
      brakeCmd *= clamp(1.0 - excess * 2.5, 0.35, 1.0);
    }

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
        const needRpmUpshift = frame.rpm >= shiftRpm && throttleCmd > 0.2;
        const needDemoUpshift =
          proj.gearRef > frame.currentGear &&
          frame.rpm >= shiftRpm * 0.88 &&
          throttleCmd > 0.2;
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
          this.demoHasGearShifts &&
          !this.downshiftDisabledForRun &&
          frame.currentGear > 1 &&
          proj.gearRef >= 1 &&
          frame.currentGear > proj.gearRef &&
          frame.rpm < shiftRpm * 0.7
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
        yawRate: frame.angVelY,
        bodySlipDeg:
          frame.bodySlipRad !== undefined
            ? (frame.bodySlipRad * 180) / Math.PI
            : undefined,
        shiftAction,
        shiftNoEffectWarning: this.shiftNoEffectWarning,
        measuredLatencyMs: latStats.avgMs,
        latencyJitterMs: latStats.jitterMs,
        steeringSignWarning: this.steeringSignWarning,
      },
    };
  }
}
