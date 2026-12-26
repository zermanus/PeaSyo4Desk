export type Gt7HeartbeatMode = "B" | "~" | "C" | "A";

export type Gt7PacketFormat = "A" | "B" | "~" | "C" | "unknown";

export type AutopilotMode = "idle" | "recording_demo" | "auto_gold";

export type StartEntryMode = "paused_on_retry" | "auto_pause_retry" | "wait_in_place";

export type DrivingPhase =
  | "disconnected"
  | "telemetry_only"
  | "recording_wait_motion"
  | "recording_active"
  | "sync_restart"
  | "waiting_reset"
  | "waiting_start"
  | "launching"
  | "driving"
  | "finished"
  | "failed"
  | "retrying"
  | "gold_achieved";

export interface Gt7FlagsDecoded {
  raw: number;
  inRace: boolean;
  paused: boolean;
  loading: boolean;
  inGear: boolean;
  hasTurbo: boolean;
  revLimiter: boolean;
  handbrake: boolean;
  lightsOn: boolean;
  asmActive: boolean;
  tcsActive: boolean;
}

export interface Gt7TelemetryFrame {
  receivedAtMs: number;
  packetLength: number;
  packetFormat: Gt7PacketFormat;
  xorKeyHex: string;
  packageId: number;
  carCode: number;

  posX: number;
  posY: number;
  posZ: number;
  velX: number;
  velY: number;
  velZ: number;
  rotX: number;
  rotY: number;
  rotZ: number;
  rotW: number;
  angVelX: number;
  angVelY: number;
  angVelZ: number;

  bodyHeight: number;
  rpm: number;
  minAlertRpm: number;
  maxAlertRpm: number;
  speedMps: number;

  lapCount: number;
  totalLaps: number;
  bestLapTimeMs: number;
  lastLapTimeMs: number;
  timeOfDayMs: number;

  currentGear: number;
  suggestedGear: number;

  throttle: number; // 0..1
  brake: number; // 0..1
  throttleRaw: number; // 0..255
  brakeRaw: number; // 0..255

  wheelRps: [number, number, number, number];
  wheelRadius: [number, number, number, number];
  wheelSpeedMps: [number, number, number, number];
  wheelSlipFront: number;
  wheelSlipRear: number;

  flags: Gt7FlagsDecoded;

  // Optional Packet B / ~ / C extended fields
  wheelRotation?: number; // rad (0x128)
  steeringAngularVelocity?: number; // rad/s (0x12C)
  sway?: number; // lateral accel (0x130)
  heave?: number; // vertical accel (0x134)
  surge?: number; // longitudinal accel (0x138)

  // Derived kinematics (GT7 left-handed XZ plane: X right, Z forward, Y up)
  planarSpeedMps: number;
  headingRad: number; // atan2(vx, vz)
  bodySlipRad?: number; // chassis sideslip angle (+ = nose left of velocity vector)
}

export interface TrackPoint {
  s: number;
  x: number;
  y: number;
  z: number;
  tx: number;
  tz: number;
  curvature: number; // positive = turning right in XZ plane
  vRef: number;
  throttleRef: number;
  brakeRef: number;
  steerRef: number; // raw wheelRotation rad if available, else 0
  gearRef: number;
  yawRateRef: number;
}

export interface TrackProfile {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  carCode: number;
  totalLengthM: number;
  demoDurationMs: number;
  sampleStepM: number;
  pointCount: number;
  isStandingStart: boolean;
  estimatedShiftRpm: number;
  packetFormat: Gt7PacketFormat;
  hasSteeringField: boolean;
  steeringSignCorrelation: number; // Pearson r between curvature*vRef and angVelY
  startX: number;
  startZ: number;
  points: TrackPoint[];
}

export interface TrackProfileSummary {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  carCode: number;
  totalLengthM: number;
  demoDurationMs: number;
  pointCount: number;
  isStandingStart: boolean;
  packetFormat: Gt7PacketFormat;
  hasSteeringField: boolean;
  steeringSignCorrelation: number;
  bestLapTimeSec?: number | null;
}

export interface SegmentTrim {
  speedScaleDelta: number; // [-0.20, +0.12]
  brakeAdvanceM: number; // [-8, +25]
  lateralOffsetM: number; // [-2.0, +2.0]
}

export interface ResidualMlpWeights {
  inputSize: number;
  hidden1: number;
  hidden2: number;
  outputSize: number;
  w1: number[];
  b1: number[];
  w2: number[];
  b2: number[];
  w3: number[];
  b3: number[];
}

export type AttemptOutcome =
  | "GOLD"
  | "COMPLETED"
  | "FAILED_OFFTRACK"
  | "FAILED_STUCK"
  | "FAILED_GAME_FLAG"
  | "ABORTED_HUMAN"
  | "ABORTED_USER";

export interface AttemptSummary {
  attempt: number;
  timestamp: string;
  outcome: AttemptOutcome;
  lapTimeSec: number | null;
  goldTargetSec: number;
  maxProgressM: number;
  progressRatio: number;
  maxAbsLateralErrorM: number;
  rmsLateralErrorM: number;
  rmsSpeedErrorMps: number;
  reward: number;
  improvedBest: boolean;
  failSegmentIndex: number | null;
  note: string;
}

export interface OptimizerCheckpoint {
  profileId: string;
  generation: number;
  bestReward: number;
  bestLapTimeSec: number | null;
  sigma: number;
  bestSegments: SegmentTrim[];
  bestMlp: ResidualMlpWeights;
  history: AttemptSummary[];
}

export interface AutopilotConfig {
  configVersion: number;
  ps5Host: string;
  heartbeatMode: Gt7HeartbeatMode;
  goldTargetSec: number;
  steeringGain: number;
  speedScale: number;
  latencyCompMs: number;
  invertSteering: boolean;
  autoShift: boolean;
  shiftButtonLayout: "r1_l1" | "cross_square";
  autoRetry: boolean;
  startEntryMode: StartEntryMode;
  pauseRetryDpadRightCount: number;
  finishRetryDpadOffset: number;
  retryPreset: "auto" | "cross_retry" | "options_retry";
  enableOptimizer: boolean;
  maxOffTrackM: number;
  tcsSlipThreshold: number;
  absSlipThreshold: number;
}

export interface Gt7ControllerOutput {
  buttons: number;
  l2State: number; // 0..255
  r2State: number; // 0..255
  leftX: number; // -32768..32767
  leftY: number;
  rightX: number;
  rightY: number;
}

export interface AutopilotStatusSnapshot {
  mode: AutopilotMode;
  phase: DrivingPhase;
  telemetryConnected: boolean;
  packetHz: number;
  packetFormat: Gt7PacketFormat;
  heartbeatMode: Gt7HeartbeatMode;
  ps5Host: string;
  activeProfileId: string | null;
  activeProfileName: string | null;
  carCode: number;
  speedKmh: number;
  rpm: number;
  gear: number;
  progressM: number;
  totalLengthM: number;
  lateralErrorM: number;
  headingErrorDeg: number;
  vRefKmh: number;
  cmdSteer: number;
  cmdThrottle: number;
  cmdBrake: number;
  measuredLatencyMs: number | null;
  latencyJitterMs: number | null;
  attemptCount: number;
  bestLapTimeSec: number | null;
  lastLapTimeSec: number | null;
  goldTargetSec: number;
  recordingPoints: number;
  recordingDistanceM: number;
  recordingDurationSec: number;
  recordingAutoLoopDetected: boolean;
  flagsHex: string;
  steeringSignWarning: boolean;
  humanOverrideTriggered: boolean;
  lastError: string | null;
  optimizerGeneration: number;
  config: AutopilotConfig;
  logFilePath: string;
  recentLogs: string[];
}

export const DEFAULT_AUTOPILOT_CONFIG: AutopilotConfig = {
  configVersion: 3,
  ps5Host: "",
  heartbeatMode: "B",
  goldTargetSec: 30.0,
  steeringGain: 1.0,
  speedScale: 1.0,
  latencyCompMs: 45,
  invertSteering: false,
  autoShift: true,
  shiftButtonLayout: "cross_square",
  autoRetry: true,
  startEntryMode: "paused_on_retry",
  pauseRetryDpadRightCount: 1,
  finishRetryDpadOffset: 0,
  retryPreset: "auto",
  enableOptimizer: true,
  maxOffTrackM: 8.5,
  tcsSlipThreshold: 0.09,
  absSlipThreshold: 0.16,
};

export const GT7_MAGIC_G7S0 = 0x47375330;
export const GT7_TELEMETRY_PORT_PS5 = 33739;
export const GT7_TELEMETRY_PORT_LOCAL = 33740;
