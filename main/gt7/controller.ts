import { projectToTrack, sampleAtS } from "./trajectory";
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
  steerCmd: number; // -1..1 (+ = right)
  throttleCmd: number; // 0..1
  brakeCmd: number; // 0..1
  deltaSteerMlp: number;
  deltaPedalMlp: number;
  shiftAction: "none" | "up" | "down";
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

const MAX_STEER_SLEW_PER_FRAME = 0.24;
const MAX_BRAKE_DECEL_MPS2 = 11.5;
const SHIFT_HOLD_MS = 45;
const SHIFT_COOLDOWN_MS = 190;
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
  private shiftButtonMask = 0;
  private shiftHoldUntilMs = 0;
  private shiftCooldownUntilMs = 0;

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
    if (
      frame.speedMps > 10 &&
      Math.abs(cmdSteer) > 0.25 &&
      Math.abs(frame.angVelY) > 0.08
    ) {
      this.steerSignTotal += 1;
      if (Math.sign(cmdSteer) !== Math.sign(frame.angVelY)) {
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

    // Lookahead samples for curvature, target speed, and MLP features
    const p5 = sampleAtS(this.profile, proj.s + 5);
    const p12 = sampleAtS(this.profile, proj.s + 12);
    const p25 = sampleAtS(this.profile, proj.s + 25);
    const p45 = sampleAtS(this.profile, proj.s + 45);
    const p70 = sampleAtS(this.profile, proj.s + 70);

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

    // D. Lateral Control (GT7 XZ right-handed turn convention: +steer = RIGHT)
    // When car is RIGHT of line (effLateralError > 0), steer LEFT (< 0).
    // When headingError > 0 (angled RIGHT of tangent), steer LEFT (< 0).
    // When curvature > 0 (curve bends RIGHT), feedforward steers RIGHT (> 0).
    const lookaheadCurv =
      0.25 * proj.curvature + 0.45 * p5.curvature + 0.30 * p12.curvature;
    const curvFeedforward = lookaheadCurv * 28.0;
    const demoSteerFf = this.profile.hasSteeringField
      ? clamp((0.5 * proj.steerRef + 0.5 * p5.steerRef) / 3.0, -1, 1)
      : 0;
    const ffSteer = this.profile.hasSteeringField
      ? 0.65 * curvFeedforward + 0.35 * demoSteerFf
      : curvFeedforward;

    const kHeading = 2.15;
    const kCross = 2.85;
    const kYawDamp = 0.25;

    const headingTerm = -kHeading * headingError;
    const crossTrackTerm = -Math.atan2(
      kCross * effLateralError,
      Math.max(frame.speedMps, 4.5)
    );
    const yawDampTerm = -kYawDamp * (frame.angVelY - proj.yawRateRef);

    // Mild high-speed DualSense steering boost (DualSense damps stick at high speed)
    const speedAuthority = 1.0 + clamp((frame.speedMps - 20) / 80, 0, 0.35);

    let steerCmd =
      (ffSteer + headingTerm + crossTrackTerm + yawDampTerm + deltaSteerMlp) *
      this.config.steeringGain *
      speedAuthority;

    if (this.config.invertSteering) {
      steerCmd = -steerCmd;
    }

    steerCmd = clamp(steerCmd, -1, 1);
    // Slew-rate limiter to avoid DualSense oscillation
    const deltaSteer = clamp(
      steerCmd - this.lastSteerCmd,
      -MAX_STEER_SLEW_PER_FRAME,
      MAX_STEER_SLEW_PER_FRAME
    );
    steerCmd = clamp(this.lastSteerCmd + deltaSteer, -1, 1);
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
      const sample = sampleAtS(this.profile, proj.s + d);
      const sampleTrim = this.getTrimAtS(proj.s + d);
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
      const demoPrior = proj.throttleRef - proj.brakeRef;
      const rawPedal = 0.34 * speedErr + 0.35 * demoPrior + deltaPedalMlp;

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
    }

    // Soft wheel-slip TCS
    if (
      frame.speedMps > 3.0 &&
      throttleCmd > 0.1 &&
      frame.wheelSlipRear > this.config.tcsSlipThreshold
    ) {
      const excess = frame.wheelSlipRear - this.config.tcsSlipThreshold;
      throttleCmd *= clamp(1.0 - excess * 3.5, 0.2, 1.0);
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

    if (this.config.autoShift && frame.speedMps > 2.5) {
      if (now >= this.shiftHoldUntilMs) {
        this.shiftButtonMask = 0;
      }
      if (now >= this.shiftCooldownUntilMs && this.shiftButtonMask === 0) {
        const shiftRpm =
          frame.minAlertRpm > 2000
            ? frame.minAlertRpm * 0.98
            : this.profile.estimatedShiftRpm;
        if (
          frame.currentGear >= 1 &&
          frame.currentGear < 8 &&
          frame.rpm >= shiftRpm &&
          throttleCmd > 0.2
        ) {
          this.shiftButtonMask = upMask;
          this.shiftHoldUntilMs = now + SHIFT_HOLD_MS;
          this.shiftCooldownUntilMs = now + SHIFT_COOLDOWN_MS;
          shiftAction = "up";
        } else if (
          frame.currentGear > 1 &&
          proj.gearRef >= 1 &&
          frame.currentGear > proj.gearRef &&
          frame.rpm < shiftRpm * 0.7
        ) {
          this.shiftButtonMask = downMask;
          this.shiftHoldUntilMs = now + SHIFT_HOLD_MS;
          this.shiftCooldownUntilMs = now + SHIFT_COOLDOWN_MS;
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
        shiftAction,
        measuredLatencyMs: latStats.avgMs,
        latencyJitterMs: latStats.jitterMs,
        steeringSignWarning: this.steeringSignWarning,
      },
    };
  }
}
