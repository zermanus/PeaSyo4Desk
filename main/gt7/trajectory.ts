import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type {
  Gt7PacketFormat,
  Gt7TelemetryFrame,
  TrackPoint,
  TrackProfile,
  TrackProfileSummary,
} from "./types";

export const DEFAULT_SAMPLE_STEP_M = 0.5;
const CURVATURE_WINDOW_M = 3.0;
const LOOP_TELEPORT_THRESHOLD_M = 25.0;
const LOOP_MIN_DISTANCE_M = 80.0;

interface RawDemoSample {
  tMs: number;
  x: number;
  y: number;
  z: number;
  speedMps: number;
  throttle: number;
  brake: number;
  steerRad: number;
  hasSteer: boolean;
  gear: number;
  rpm: number;
  minAlertRpm: number;
  maxAlertRpm: number;
  yawRate: number;
}

export interface TrackProjection {
  index: number;
  s: number;
  lateralError: number; // positive = car is to the RIGHT of reference line
  refX: number;
  refY: number;
  refZ: number;
  refTx: number;
  refTz: number;
  refHeadingRad: number;
  curvature: number;
  vRef: number;
  throttleRef: number;
  brakeRef: number;
  steerRef: number;
  gearRef: number;
  yawRateRef: number;
  distanceSq: number;
}

const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

const computePearson = (xs: number[], ys: number[]): number => {
  const n = Math.min(xs.length, ys.length);
  if (n < 10) return 0;

  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < n; i += 1) {
    sumX += xs[i];
    sumY += ys[i];
  }
  const meanX = sumX / n;
  const meanY = sumY / n;

  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = xs[i] - meanX;
    const dy = ys[i] - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  const den = Math.sqrt(denX * denY);
  if (den < 1e-8) return 0;
  return num / den;
};

export const sanitizeProfileId = (name: string): string => {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const stamp = Date.now().toString(36);
  return `${slug || "track"}-${stamp}`;
};

const recomputeTrackGeometry = (
  points: TrackPoint[],
  sampleStepM: number
): number => {
  // Unit tangents (tx, tz) via symmetric finite differences
  const tanWin = Math.max(1, Math.round(1.5 / sampleStepM));
  for (let i = 0; i < points.length; i += 1) {
    const i0 = Math.max(0, i - tanWin);
    const i1 = Math.min(points.length - 1, i + tanWin);
    const dx = points[i1].x - points[i0].x;
    const dz = points[i1].z - points[i0].z;
    const mag = Math.hypot(dx, dz);
    if (mag > 1e-6) {
      points[i].tx = dx / mag;
      points[i].tz = dz / mag;
    } else if (i > 0) {
      points[i].tx = points[i - 1].tx;
      points[i].tz = points[i - 1].tz;
    }
  }

  // Signed curvature in GT7 right-handed Y-up XZ plane
  const curvWin = Math.max(2, Math.round(CURVATURE_WINDOW_M / sampleStepM));
  for (let i = 0; i < points.length; i += 1) {
    const i0 = Math.max(0, i - curvWin);
    const i1 = Math.min(points.length - 1, i + curvWin);
    const ds = points[i1].s - points[i0].s;
    if (ds < 0.5) {
      points[i].curvature = 0;
      continue;
    }
    const dtx = (points[i1].tx - points[i0].tx) / ds;
    const dtz = (points[i1].tz - points[i0].tz) / ds;
    const curv = dtx * points[i].tz - dtz * points[i].tx;
    points[i].curvature = Math.max(-0.25, Math.min(0.25, curv));
  }

  // Steering sign correlation check against yaw rate
  const expectedYaw: number[] = [];
  const observedYaw: number[] = [];
  for (const pt of points) {
    if (pt.vRef > 5.0 && Math.abs(pt.curvature) > 0.002) {
      expectedYaw.push(pt.curvature * pt.vRef);
      observedYaw.push(pt.yawRateRef);
    }
  }
  return computePearson(expectedYaw, observedYaw);
};

export const repairLeadingTeleportProfile = (
  profile: TrackProfile
): { profile: TrackProfile; trimmedM: number } => {
  const pts = profile.points;
  if (!pts || pts.length < 80) {
    return { profile, trimmedM: 0 };
  }

  const maxLeadingS = profile.totalLengthM * 0.45;
  let lastFlatEndIdx = -1;
  let runStart = 0;

  for (let i = 1; i < pts.length; i += 1) {
    const prev = pts[i - 1];
    const curr = pts[i];
    const isFlat =
      Math.abs(curr.vRef - prev.vRef) < 1e-6 &&
      Math.abs(curr.steerRef - prev.steerRef) < 1e-6;
    if (!isFlat) {
      const runLen = i - runStart;
      if (runLen >= 40 && pts[runStart].s <= maxLeadingS) {
        lastFlatEndIdx = i - 1;
      }
      runStart = i;
    }
  }

  if (lastFlatEndIdx < 0) {
    return { profile, trimmedM: 0 };
  }

  const tailCount = pts.length - (lastFlatEndIdx + 1);
  if (tailCount < 40) {
    return { profile, trimmedM: 0 };
  }

  const offsetS = pts[lastFlatEndIdx + 1].s;
  const trimmedPts: TrackPoint[] = pts.slice(lastFlatEndIdx + 1).map((pt) => ({
    ...pt,
    s: pt.s - offsetS,
  }));
  const steeringSignCorrelation = recomputeTrackGeometry(
    trimmedPts,
    profile.sampleStepM
  );
  const newTotalLengthM = Number(
    trimmedPts[trimmedPts.length - 1].s.toFixed(2)
  );

  const repairedProfile: TrackProfile = {
    ...profile,
    updatedAt: new Date().toISOString(),
    totalLengthM: newTotalLengthM,
    pointCount: trimmedPts.length,
    isStandingStart: trimmedPts[0].vRef < 2.0,
    steeringSignCorrelation: Number(steeringSignCorrelation.toFixed(4)),
    startX: trimmedPts[0].x,
    startZ: trimmedPts[0].z,
    points: trimmedPts,
  };
  const activeDurationMs = computeActiveDemoDurationMs(repairedProfile);
  if (activeDurationMs > 0) {
    repairedProfile.demoDurationMs = activeDurationMs;
  }

  return {
    profile: repairedProfile,
    trimmedM: Number(offsetS.toFixed(1)),
  };
};

export class DemoRecorder {
  private name = "GT7 Demo";
  private samples: RawDemoSample[] = [];
  private lastPackageId: number | null = null;
  private lastPosX = 0;
  private lastPosZ = 0;
  private totalDistanceM = 0;
  private motionStarted = false;
  private startTimeMs = 0;
  private isStandingStart = true;
  private carCode = 0;
  private packetFormat: Gt7PacketFormat = "unknown";
  private hasSteeringField = false;
  private autoLoopDetected = false;
  private lastFlagsRaw: number | null = null;
  private lastLapCount: number | null = null;
  private sawResetTransition = false;
  private flagsHistory: Array<{ tMs: number; raw: number }> = [];

  start(name: string) {
    this.name = String(name || "GT7 Demo").trim() || "GT7 Demo";
    this.samples = [];
    this.lastPackageId = null;
    this.lastPosX = 0;
    this.lastPosZ = 0;
    this.totalDistanceM = 0;
    this.motionStarted = false;
    this.startTimeMs = 0;
    this.isStandingStart = true;
    this.carCode = 0;
    this.packetFormat = "unknown";
    this.hasSteeringField = false;
    this.autoLoopDetected = false;
    this.lastFlagsRaw = null;
    this.lastLapCount = null;
    this.sawResetTransition = false;
    this.flagsHistory = [];
  }

  pushFrame(frame: Gt7TelemetryFrame): {
    accepted: boolean;
    flagsChanged?: { prev: number | null; next: number };
    motionJustStarted?: boolean;
    restartedAfterTeleport?: boolean;
    teleportDistM?: number;
    loopDetectedNow?: boolean;
  } {
    if (this.autoLoopDetected) {
      return { accepted: false };
    }

    if (this.lastPackageId !== null && frame.packageId === this.lastPackageId) {
      return { accepted: false };
    }
    this.lastPackageId = frame.packageId;

    let flagsChanged: { prev: number | null; next: number } | undefined;
    if (this.lastFlagsRaw !== frame.flags.raw) {
      flagsChanged = { prev: this.lastFlagsRaw, next: frame.flags.raw };
      this.lastFlagsRaw = frame.flags.raw;
      this.flagsHistory.push({
        tMs: this.motionStarted ? frame.receivedAtMs - this.startTimeMs : 0,
        raw: frame.flags.raw,
      });
    }

    if (frame.carCode > 0 && this.carCode === 0) {
      this.carCode = frame.carCode;
    }
    if (frame.packetFormat !== "unknown") {
      this.packetFormat = frame.packetFormat;
    }

    // Skip non-driving transition/loading frames (e.g., menu -> demo lapCount=-1 reset)
    if (frame.flags.loading || frame.lapCount < 0) {
      if (this.motionStarted) {
        this.sawResetTransition = true;
      }
      this.lastLapCount = frame.lapCount;
      return { accepted: false, flagsChanged };
    }

    let motionJustStarted = false;
    let restartedAfterTeleport = false;
    let teleportDistM: number | undefined;
    if (!this.motionStarted) {
      const moving = frame.speedMps > 0.4 || frame.throttle > 0.05;
      if (!moving) {
        this.lastLapCount = frame.lapCount;
        return { accepted: false, flagsChanged };
      }
      this.motionStarted = true;
      this.startTimeMs = frame.receivedAtMs;
      this.isStandingStart = frame.speedMps < 2.0;
      this.lastPosX = frame.posX;
      this.lastPosZ = frame.posZ;
      this.lastLapCount = frame.lapCount;
      motionJustStarted = true;
    } else {
      const stepDist = Math.hypot(
        frame.posX - this.lastPosX,
        frame.posZ - this.lastPosZ
      );
      const menuToDemoStart =
        this.lastLapCount !== null &&
        this.lastLapCount <= 0 &&
        frame.lapCount >= 1;

      if (
        stepDist > LOOP_TELEPORT_THRESHOLD_M ||
        this.sawResetTransition ||
        menuToDemoStart
      ) {
        if (this.totalDistanceM < LOOP_MIN_DISTANCE_M || menuToDemoStart) {
          this.samples = [];
          this.totalDistanceM = 0;
          this.startTimeMs = frame.receivedAtMs;
          this.isStandingStart = frame.speedMps < 2.0;
          this.lastPosX = frame.posX;
          this.lastPosZ = frame.posZ;
          this.sawResetTransition = false;
          this.lastLapCount = frame.lapCount;
          restartedAfterTeleport = true;
          teleportDistM = Number(stepDist.toFixed(1));
        } else {
          this.autoLoopDetected = true;
          this.lastLapCount = frame.lapCount;
          return { accepted: false, flagsChanged, loopDetectedNow: true };
        }
      } else {
        this.totalDistanceM += stepDist;
        this.lastPosX = frame.posX;
        this.lastPosZ = frame.posZ;
        this.lastLapCount = frame.lapCount;
      }
    }

    const hasSteer = frame.wheelRotation !== undefined;
    if (hasSteer) {
      this.hasSteeringField = true;
    }

    this.samples.push({
      tMs: frame.receivedAtMs - this.startTimeMs,
      x: frame.posX,
      y: frame.posY,
      z: frame.posZ,
      speedMps: frame.speedMps,
      throttle: frame.throttle,
      brake: frame.brake,
      steerRad: hasSteer ? (frame.wheelRotation as number) : 0,
      hasSteer,
      gear: frame.currentGear,
      rpm: frame.rpm,
      minAlertRpm: frame.minAlertRpm,
      maxAlertRpm: frame.maxAlertRpm,
      yawRate: frame.angVelY,
    });

    return {
      accepted: true,
      flagsChanged,
      motionJustStarted,
      restartedAfterTeleport,
      teleportDistM,
    };
  }

  getProgress() {
    const durationSec =
      this.samples.length > 0
        ? this.samples[this.samples.length - 1].tMs / 1000
        : 0;
    return {
      motionStarted: this.motionStarted,
      pointCount: this.samples.length,
      distanceM: this.totalDistanceM,
      durationSec,
      carCode: this.carCode,
      hasSteeringField: this.hasSteeringField,
      autoLoopDetected: this.autoLoopDetected,
      flagsHistory: this.flagsHistory,
    };
  }

  compile(
    id?: string,
    sampleStepM = DEFAULT_SAMPLE_STEP_M
  ): TrackProfile | null {
    if (this.samples.length < 20 || this.totalDistanceM < 20) {
      return null;
    }

    // 0. Defense-in-depth: split raw samples on teleport jumps and keep the longest contiguous segment
    const segments: RawDemoSample[][] = [];
    let segStart = 0;
    for (let i = 1; i < this.samples.length; i += 1) {
      const prev = this.samples[i - 1];
      const curr = this.samples[i];
      if (Math.hypot(curr.x - prev.x, curr.z - prev.z) > LOOP_TELEPORT_THRESHOLD_M) {
        segments.push(this.samples.slice(segStart, i));
        segStart = i;
      }
    }
    segments.push(this.samples.slice(segStart));

    let cleanSamples = segments[0];
    let bestSegLen = -1;
    for (const seg of segments) {
      let segLen = 0;
      for (let i = 1; i < seg.length; i += 1) {
        segLen += Math.hypot(seg[i].x - seg[i - 1].x, seg[i].z - seg[i - 1].z);
      }
      if (segLen >= bestSegLen) {
        bestSegLen = segLen;
        cleanSamples = seg;
      }
    }
    if (cleanSamples.length < 20 || bestSegLen < 20) {
      return null;
    }
    const baseTMs = cleanSamples[0].tMs;
    const isStandingStart = cleanSamples[0].speedMps < 2.0;

    // 1. Light moving-average smoothing (window = 3) on XZ to reduce replay jitter
    const smoothedX = new Array<number>(cleanSamples.length);
    const smoothedZ = new Array<number>(cleanSamples.length);
    for (let i = 0; i < cleanSamples.length; i += 1) {
      const i0 = Math.max(0, i - 1);
      const i1 = Math.min(cleanSamples.length - 1, i + 1);
      let sx = 0;
      let sz = 0;
      let cnt = 0;
      for (let j = i0; j <= i1; j += 1) {
        sx += cleanSamples[j].x;
        sz += cleanSamples[j].z;
        cnt += 1;
      }
      smoothedX[i] = sx / cnt;
      smoothedZ[i] = sz / cnt;
    }

    // 2. Build cumulative arc length strictly increasing
    const rawS = new Array<number>(cleanSamples.length);
    rawS[0] = 0;
    for (let i = 1; i < cleanSamples.length; i += 1) {
      const d = Math.hypot(
        smoothedX[i] - smoothedX[i - 1],
        smoothedZ[i] - smoothedZ[i - 1]
      );
      rawS[i] = rawS[i - 1] + d;
    }

    const totalLen = rawS[rawS.length - 1];
    if (totalLen < 20) {
      return null;
    }

    // 3. Uniform arc-length resampling
    const numPoints = Math.max(2, Math.floor(totalLen / sampleStepM) + 1);
    const points: TrackPoint[] = [];
    let cursor = 0;

    for (let k = 0; k < numPoints; k += 1) {
      const targetS = Math.min(totalLen, k * sampleStepM);
      while (cursor < rawS.length - 2 && rawS[cursor + 1] < targetS) {
        cursor += 1;
      }
      const s0 = rawS[cursor];
      const s1 = rawS[cursor + 1];
      const span = s1 - s0;
      const t = span > 1e-6 ? Math.max(0, Math.min(1, (targetS - s0) / span)) : 0;

      const a = cleanSamples[cursor];
      const b = cleanSamples[cursor + 1];
      points.push({
        s: targetS,
        x: lerp(smoothedX[cursor], smoothedX[cursor + 1], t),
        y: lerp(a.y, b.y, t),
        z: lerp(smoothedZ[cursor], smoothedZ[cursor + 1], t),
        tx: 0,
        tz: 1,
        curvature: 0,
        vRef: lerp(a.speedMps, b.speedMps, t),
        throttleRef: lerp(a.throttle, b.throttle, t),
        brakeRef: lerp(a.brake, b.brake, t),
        steerRef: lerp(a.steerRad, b.steerRad, t),
        gearRef: t < 0.5 ? a.gear : b.gear,
        yawRateRef: lerp(a.yawRate, b.yawRate, t),
      });
    }

    // 4-6. Tangents, signed curvature, and steering sign correlation
    const steeringSignCorrelation = recomputeTrackGeometry(points, sampleStepM);

    // 7. Shift RPM estimate
    const alertRpms = cleanSamples
      .map((s) => s.minAlertRpm)
      .filter((r) => r > 1500 && r < 25000);
    let maxRpm = 0;
    for (const s of cleanSamples) {
      if (s.rpm > maxRpm && s.rpm < 25000) {
        maxRpm = s.rpm;
      }
    }
    let estimatedShiftRpm = 6800;
    if (alertRpms.length > 0) {
      alertRpms.sort((a, b) => a - b);
      estimatedShiftRpm = Math.round(alertRpms[Math.floor(alertRpms.length * 0.5)] * 0.98);
    } else if (maxRpm > 2000) {
      estimatedShiftRpm = Math.round(maxRpm * 0.94);
    }

    const nowIso = new Date().toISOString();
    const profileId = id || sanitizeProfileId(this.name);
    const demoDurationMs = cleanSamples[cleanSamples.length - 1].tMs - baseTMs;

    const compiled: TrackProfile = {
      id: profileId,
      name: this.name,
      createdAt: nowIso,
      updatedAt: nowIso,
      carCode: this.carCode,
      totalLengthM: Number(totalLen.toFixed(2)),
      demoDurationMs: Math.round(demoDurationMs),
      sampleStepM,
      pointCount: points.length,
      isStandingStart,
      estimatedShiftRpm,
      packetFormat: this.packetFormat,
      hasSteeringField: this.hasSteeringField,
      steeringSignCorrelation: Number(steeringSignCorrelation.toFixed(4)),
      startX: points[0].x,
      startZ: points[0].z,
      points,
    };
    const activeDurationMs = computeActiveDemoDurationMs(compiled);
    compiled.demoDurationMs =
      activeDurationMs > 0 ? activeDurationMs : Math.round(demoDurationMs);
    return compiled;
  }
}

export const sampleAtS = (profile: TrackProfile, targetS: number): TrackPoint => {
  const pts = profile.points;
  if (pts.length === 0) {
    throw new Error("TrackProfile has no points.");
  }
  if (targetS <= 0) return pts[0];
  if (targetS >= profile.totalLengthM) return pts[pts.length - 1];

  const approxIdx = targetS / profile.sampleStepM;
  const i0 = Math.max(0, Math.min(pts.length - 2, Math.floor(approxIdx)));
  const i1 = i0 + 1;
  const a = pts[i0];
  const b = pts[i1];
  const span = b.s - a.s;
  const t = span > 1e-6 ? Math.max(0, Math.min(1, (targetS - a.s) / span)) : 0;

  const tx = lerp(a.tx, b.tx, t);
  const tz = lerp(a.tz, b.tz, t);
  const tMag = Math.hypot(tx, tz) || 1;

  return {
    s: lerp(a.s, b.s, t),
    x: lerp(a.x, b.x, t),
    y: lerp(a.y, b.y, t),
    z: lerp(a.z, b.z, t),
    tx: tx / tMag,
    tz: tz / tMag,
    curvature: lerp(a.curvature, b.curvature, t),
    vRef: lerp(a.vRef, b.vRef, t),
    throttleRef: lerp(a.throttleRef, b.throttleRef, t),
    brakeRef: lerp(a.brakeRef, b.brakeRef, t),
    steerRef: lerp(a.steerRef, b.steerRef, t),
    gearRef: t < 0.5 ? a.gearRef : b.gearRef,
    yawRateRef: lerp(a.yawRateRef, b.yawRateRef, t),
  };
};

/**
 * Detects the true start-gate arc length on rolling-start license demos where
 * GT7 spawns ~0.75-1.0s before "GO!" while the rolling-start AI still owns steering.
 */
export const detectEffectiveStartS = (profile: TrackProfile): number => {
  const pts = profile.points;
  const totalLen = profile.totalLengthM;
  if (
    profile.isStandingStart ||
    !profile.hasSteeringField ||
    !pts ||
    pts.length < 60 ||
    totalLen < 100
  ) {
    return 0;
  }

  const step = Math.max(2, Math.round(2.0 / Math.max(0.1, profile.sampleStepM)));
  const maxIdx = pts.length - step - 1;
  if (maxIdx <= step) {
    return 0;
  }

  const baselineD2: number[] = [];
  for (let i = step; i <= maxIdx; i += 1) {
    const s = pts[i].s;
    if (s > 10.0) break;
    if (s >= 2.0) {
      const d2 = Math.abs(
        pts[i + step].steerRef - 2 * pts[i].steerRef + pts[i - step].steerRef
      );
      baselineD2.push(d2);
    }
  }

  let baseline = 0;
  if (baselineD2.length > 0) {
    baselineD2.sort((a, b) => a - b);
    baseline = baselineD2[Math.floor(baselineD2.length * 0.5)];
  }
  const threshold = Math.max(0.015, baseline * 3.5);
  const maxStartS = Math.min(60.0, totalLen * 0.15);

  for (let i = step; i <= maxIdx; i += 1) {
    const s = pts[i].s;
    if (s < 12.0) continue;
    if (s > maxStartS) break;
    const d2 = Math.abs(
      pts[i + step].steerRef - 2 * pts[i].steerRef + pts[i - step].steerRef
    );
    if (d2 >= threshold) {
      return s;
    }
  }

  return 0;
};

/**
 * Integrates demo travel time between effective start gate and effective finish line
 * so displayed demo duration matches GT7's actual timed window.
 */
export const computeActiveDemoDurationMs = (profile: TrackProfile): number => {
  const pts = profile.points;
  if (!pts || pts.length < 2) {
    return profile.demoDurationMs;
  }
  const startS = detectEffectiveStartS(profile);
  const finishS = detectEffectiveFinishS(profile);
  if (finishS <= startS + 10) {
    return profile.demoDurationMs;
  }

  let totalSec = 0;
  for (let i = 1; i < pts.length; i += 1) {
    const s0 = pts[i - 1].s;
    const s1 = pts[i].s;
    if (s1 <= startS) continue;
    if (s0 >= finishS) break;

    const segStart = Math.max(s0, startS);
    const segEnd = Math.min(s1, finishS);
    const ds = segEnd - segStart;
    if (ds <= 0) continue;

    const span = s1 - s0;
    const t0 = span > 1e-6 ? (segStart - s0) / span : 0;
    const t1 = span > 1e-6 ? (segEnd - s0) / span : 1;
    const v0 = lerp(pts[i - 1].vRef, pts[i].vRef, t0);
    const v1 = lerp(pts[i - 1].vRef, pts[i].vRef, t1);
    const vAvg = Math.max(0.5, 0.5 * (v0 + v1));
    totalSec += ds / vAvg;
  }

  return Math.round(totalSec * 1000);
};

/**
 * Detects the true finish-line arc length when a recorded demo includes
 * post-finish AI coasting/braking tail (e.g. IB-3 coasting from 1450m to 1568m).
 */
export const detectEffectiveFinishS = (profile: TrackProfile): number => {
  const pts = profile.points;
  const totalLen = profile.totalLengthM;
  if (!pts || pts.length < 30 || totalLen < 100) {
    return totalLen;
  }

  const minAllowedS = totalLen * 0.78;
  let idx = pts.length - 1;
  while (idx > 1 && pts[idx].s >= minAllowedS) {
    const pt = pts[idx];
    const prev = pts[idx - 1];
    if (pt.throttleRef < 0.20 && pt.vRef <= prev.vRef + 0.35) {
      idx -= 1;
    } else {
      break;
    }
  }

  const boundaryS = pts[idx].s;
  const tailLen = totalLen - boundaryS;
  let preBoundaryMaxThrottle = 0;
  for (let j = Math.max(0, idx - 6); j <= idx; j += 1) {
    if (pts[j].throttleRef > preBoundaryMaxThrottle) {
      preBoundaryMaxThrottle = pts[j].throttleRef;
    }
  }
  if (tailLen >= 15 && preBoundaryMaxThrottle >= 0.2) {
    return boundaryS;
  }

  return totalLen;
};

const searchNearestIndex = (
  pts: TrackPoint[],
  x: number,
  z: number,
  startIdx: number,
  endIdx: number
): { index: number; distSq: number } => {
  let bestIdx = startIdx;
  let bestDistSq = Infinity;
  for (let i = startIdx; i <= endIdx; i += 1) {
    const dx = x - pts[i].x;
    const dz = z - pts[i].z;
    const dSq = dx * dx + dz * dz;
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      bestIdx = i;
    }
  }
  return { index: bestIdx, distSq: bestDistSq };
};

export const projectToTrack = (
  profile: TrackProfile,
  x: number,
  z: number,
  hintIndex = 0
): TrackProjection => {
  const pts = profile.points;
  const maxIdx = pts.length - 1;
  const clampedHint = Math.max(0, Math.min(maxIdx, hintIndex));

  const winStart = Math.max(0, clampedHint - 15);
  const winEnd = Math.min(maxIdx, clampedHint + 45);
  let nearest = searchNearestIndex(pts, x, z, winStart, winEnd);

  if (nearest.distSq > 25 * 25) {
    nearest = searchNearestIndex(pts, x, z, 0, maxIdx);
  }

  // Refine fractional position along adjacent segment
  const idx = nearest.index;
  let segStart = Math.max(0, Math.min(maxIdx - 1, idx));
  if (idx > 0 && idx < maxIdx) {
    const pPrev = pts[idx - 1];
    const pCurr = pts[idx];
    const vx = pCurr.x - pPrev.x;
    const vz = pCurr.z - pPrev.z;
    const dx = x - pCurr.x;
    const dz = z - pCurr.z;
    if (dx * vx + dz * vz < 0) {
      segStart = idx - 1;
    }
  } else if (idx === maxIdx && maxIdx > 0) {
    segStart = maxIdx - 1;
  }

  const a = pts[segStart];
  const b = pts[segStart + 1];
  const abx = b.x - a.x;
  const abz = b.z - a.z;
  const abLenSq = abx * abx + abz * abz;
  const t =
    abLenSq > 1e-8
      ? Math.max(0, Math.min(1, ((x - a.x) * abx + (z - a.z) * abz) / abLenSq))
      : 0;

  const refX = lerp(a.x, b.x, t);
  const refY = lerp(a.y, b.y, t);
  const refZ = lerp(a.z, b.z, t);
  const txRaw = lerp(a.tx, b.tx, t);
  const tzRaw = lerp(a.tz, b.tz, t);
  const tMag = Math.hypot(txRaw, tzRaw) || 1;
  const refTx = txRaw / tMag;
  const refTz = tzRaw / tMag;

  // Right normal in GT7 left-handed XZ plane: n = (tz, -tx)
  const rightNx = refTz;
  const rightNz = -refTx;
  const lateralError = (x - refX) * rightNx + (z - refZ) * rightNz;

  return {
    index: segStart,
    s: lerp(a.s, b.s, t),
    lateralError,
    refX,
    refY,
    refZ,
    refTx,
    refTz,
    refHeadingRad: Math.atan2(refTx, refTz),
    curvature: lerp(a.curvature, b.curvature, t),
    vRef: lerp(a.vRef, b.vRef, t),
    throttleRef: lerp(a.throttleRef, b.throttleRef, t),
    brakeRef: lerp(a.brakeRef, b.brakeRef, t),
    steerRef: lerp(a.steerRef, b.steerRef, t),
    gearRef: t < 0.5 ? a.gearRef : b.gearRef,
    yawRateRef: lerp(a.yawRateRef, b.yawRateRef, t),
    distanceSq: (x - refX) * (x - refX) + (z - refZ) * (z - refZ),
  };
};

// -------- Profile Persistence Helpers --------

const ensureDir = (dir: string) => {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
};

export const saveTrackProfile = (profilesDir: string, profile: TrackProfile): string => {
  ensureDir(profilesDir);
  const filePath = path.join(profilesDir, `${profile.id}.json`);
  writeFileSync(filePath, JSON.stringify(profile), "utf8");
  return filePath;
};

export const loadTrackProfile = (
  profilesDir: string,
  id: string
): TrackProfile | null => {
  const filePath = path.join(profilesDir, `${id}.json`);
  if (!existsSync(filePath)) {
    return null;
  }
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as TrackProfile;
    if (!parsed || !Array.isArray(parsed.points) || parsed.points.length < 2) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
};

export const listTrackProfiles = (
  profilesDir: string,
  bestTimesByProfile?: Record<string, number | null>
): TrackProfileSummary[] => {
  if (!existsSync(profilesDir)) {
    return [];
  }
  const files = readdirSync(profilesDir).filter((f) => f.endsWith(".json"));
  const summaries: TrackProfileSummary[] = [];
  for (const file of files) {
    try {
      const raw = readFileSync(path.join(profilesDir, file), "utf8");
      const profile = JSON.parse(raw) as TrackProfile;
      if (!profile || !profile.id) continue;
      const activeMs = computeActiveDemoDurationMs(profile);
      summaries.push({
        id: profile.id,
        name: profile.name,
        createdAt: profile.createdAt,
        updatedAt: profile.updatedAt,
        carCode: profile.carCode,
        totalLengthM: profile.totalLengthM,
        demoDurationMs: activeMs > 0 ? activeMs : profile.demoDurationMs,
        pointCount: profile.pointCount || (profile.points?.length ?? 0),
        isStandingStart: profile.isStandingStart,
        packetFormat: profile.packetFormat,
        hasSteeringField: profile.hasSteeringField,
        steeringSignCorrelation: profile.steeringSignCorrelation,
        bestLapTimeSec: bestTimesByProfile?.[profile.id] ?? null,
      });
    } catch {
      // skip corrupt file
    }
  }
  return summaries.sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
};

export const deleteTrackProfile = (profilesDir: string, id: string): boolean => {
  const filePath = path.join(profilesDir, `${id}.json`);
  if (!existsSync(filePath)) {
    return false;
  }
  try {
    unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
};
