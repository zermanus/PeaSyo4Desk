import type {
  Gt7FlagsDecoded,
  Gt7PacketFormat,
  Gt7TelemetryFrame,
} from "./types";
import { GT7_MAGIC } from "./salsa20";

export const decodeGt7Flags = (raw: number): Gt7FlagsDecoded => {
  return {
    raw,
    inRace: (raw & (1 << 0)) !== 0,
    paused: (raw & (1 << 1)) !== 0,
    loading: (raw & (1 << 2)) !== 0,
    inGear: (raw & (1 << 3)) !== 0,
    hasTurbo: (raw & (1 << 4)) !== 0,
    revLimiter: (raw & (1 << 5)) !== 0,
    handbrake: (raw & (1 << 6)) !== 0,
    lightsOn: (raw & (1 << 7)) !== 0,
    asmActive: (raw & (1 << 10)) !== 0,
    tcsActive: (raw & (1 << 11)) !== 0,
  };
};

export const formatFlagsHex = (raw: number): string => {
  return `0x${(raw & 0xffff).toString(16).toUpperCase().padStart(4, "0")}`;
};

const safeFloat = (value: number, fallback = 0): number => {
  return Number.isFinite(value) ? value : fallback;
};

/**
 * Computes heading angle in the GT7 left-handed XZ plane (X right, Z forward, Y up)
 * where 0 = +Z, +PI/2 = +X (right).
 */
const headingFromQuaternionXZ = (
  qx: number,
  qy: number,
  qz: number,
  qw: number
): number => {
  // Forward basis vector (0, 0, 1) rotated by quaternion (x, y, z, w)
  const fx = 2 * (qx * qz + qw * qy);
  const fz = 1 - 2 * (qx * qx + qy * qy);
  if (!Number.isFinite(fx) || !Number.isFinite(fz) || (fx === 0 && fz === 0)) {
    return 0;
  }
  return Math.atan2(fx, fz);
};

/**
 * Computes chassis body sideslip angle (rad) by rotating world velocity into the
 * car's local frame using the unit orientation quaternion (x, y, z, w).
 * Axis-invariant for both -Z and +Z local forward conventions.
 * Positive = nose pointing LEFT of velocity vector (same sign as angVelY > 0).
 */
export const computeBodySlipRad = (
  velX: number,
  velY: number,
  velZ: number,
  rotX: number,
  rotY: number,
  rotZ: number,
  rotW: number,
  planarSpeedMps: number
): number | undefined => {
  if (planarSpeedMps <= 4.0) {
    return undefined;
  }
  const qNorm = Math.hypot(rotX, rotY, rotZ, rotW);
  if (!Number.isFinite(qNorm) || Math.abs(qNorm - 1.0) > 0.08) {
    return undefined;
  }
  const qx = rotX / qNorm;
  const qy = rotY / qNorm;
  const qz = rotZ / qNorm;
  const qw = rotW / qNorm;

  // Rotate world velocity into local frame via conjugate quaternion p = (-qx, -qy, -qz, qw)
  const px = -qx;
  const py = -qy;
  const pz = -qz;
  const pw = qw;
  const tx = 2 * (py * velZ - pz * velY);
  const ty = 2 * (pz * velX - px * velZ);
  const tz = 2 * (px * velY - py * velX);
  const vLocalX = velX + pw * tx + (py * tz - pz * ty);
  const vLocalZ = velZ + pw * tz + (px * ty - py * tx);

  const fwdSign = vLocalZ < 0 ? -1 : 1;
  const vFwd = fwdSign * vLocalZ;
  const vRight = -fwdSign * vLocalX;
  if (vFwd < 2.0) {
    return undefined;
  }
  const slipRad = Math.atan2(vRight, vFwd);
  return Number.isFinite(slipRad) && Math.abs(slipRad) < 1.2 ? slipRad : undefined;
};

export const parseGt7TelemetryBuffer = (
  decrypted: Buffer,
  options: {
    receivedAtMs: number;
    packetFormat: Gt7PacketFormat;
    xorKeyHex: string;
  }
): Gt7TelemetryFrame | null => {
  if (!decrypted || decrypted.length < 296) {
    return null;
  }

  const magic = decrypted.readUInt32LE(0x00);
  if (magic !== GT7_MAGIC) {
    return null;
  }

  const posX = safeFloat(decrypted.readFloatLE(0x04));
  const posY = safeFloat(decrypted.readFloatLE(0x08));
  const posZ = safeFloat(decrypted.readFloatLE(0x0c));

  const velX = safeFloat(decrypted.readFloatLE(0x10));
  const velY = safeFloat(decrypted.readFloatLE(0x14));
  const velZ = safeFloat(decrypted.readFloatLE(0x18));

  const rotX = safeFloat(decrypted.readFloatLE(0x1c));
  const rotY = safeFloat(decrypted.readFloatLE(0x20));
  const rotZ = safeFloat(decrypted.readFloatLE(0x24));
  const rotW = safeFloat(decrypted.readFloatLE(0x28), 1);

  const angVelX = safeFloat(decrypted.readFloatLE(0x2c));
  const angVelY = safeFloat(decrypted.readFloatLE(0x30));
  const angVelZ = safeFloat(decrypted.readFloatLE(0x34));

  const bodyHeight = safeFloat(decrypted.readFloatLE(0x38));
  const rpm = safeFloat(decrypted.readFloatLE(0x3c));
  const speedMps = safeFloat(decrypted.readFloatLE(0x4c));

  const packageId = decrypted.readInt32LE(0x70);
  const lapCount = decrypted.readInt16LE(0x74);
  const totalLaps = decrypted.readInt16LE(0x76);
  const bestLapTimeMs = decrypted.readInt32LE(0x78);
  const lastLapTimeMs = decrypted.readInt32LE(0x7c);
  const timeOfDayMs = decrypted.readInt32LE(0x80);

  const minAlertRpm = decrypted.readUInt16LE(0x88);
  const maxAlertRpm = decrypted.readUInt16LE(0x8a);
  const flagsRaw = decrypted.readUInt16LE(0x8e);
  const flags = decodeGt7Flags(flagsRaw);

  const gearByte = decrypted.readUInt8(0x90);
  const currentGear = gearByte & 0x0f;
  const suggestedGear = (gearByte >> 4) & 0x0f;

  const throttleRaw = decrypted.readUInt8(0x91);
  const brakeRaw = decrypted.readUInt8(0x92);
  const throttle = throttleRaw / 255;
  const brake = brakeRaw / 255;

  const wheelRps: [number, number, number, number] = [
    safeFloat(decrypted.readFloatLE(0xa4)),
    safeFloat(decrypted.readFloatLE(0xa8)),
    safeFloat(decrypted.readFloatLE(0xac)),
    safeFloat(decrypted.readFloatLE(0xb0)),
  ];
  const wheelRadius: [number, number, number, number] = [
    safeFloat(decrypted.readFloatLE(0xb4)),
    safeFloat(decrypted.readFloatLE(0xb8)),
    safeFloat(decrypted.readFloatLE(0xbc)),
    safeFloat(decrypted.readFloatLE(0xc0)),
  ];
  const wheelSpeedMps: [number, number, number, number] = [
    Math.abs(wheelRps[0] * wheelRadius[0]),
    Math.abs(wheelRps[1] * wheelRadius[1]),
    Math.abs(wheelRps[2] * wheelRadius[2]),
    Math.abs(wheelRps[3] * wheelRadius[3]),
  ];

  const denom = Math.max(speedMps, 2.0);
  const frontAvg = (wheelSpeedMps[0] + wheelSpeedMps[1]) * 0.5;
  const rearAvg = (wheelSpeedMps[2] + wheelSpeedMps[3]) * 0.5;
  const wheelSlipFront = (frontAvg - speedMps) / denom;
  const wheelSlipRear = (rearAvg - speedMps) / denom;

  const carCode = decrypted.readInt32LE(0x124);

  const planarSpeedMps = Math.hypot(velX, velZ);
  const headingRad =
    planarSpeedMps > 1.5
      ? Math.atan2(velX, velZ)
      : headingFromQuaternionXZ(rotX, rotY, rotZ, rotW);
  const bodySlipRad = computeBodySlipRad(
    velX,
    velY,
    velZ,
    rotX,
    rotY,
    rotZ,
    rotW,
    planarSpeedMps
  );

  const frame: Gt7TelemetryFrame = {
    receivedAtMs: options.receivedAtMs,
    packetLength: decrypted.length,
    packetFormat: options.packetFormat,
    xorKeyHex: options.xorKeyHex,
    packageId,
    carCode,
    posX,
    posY,
    posZ,
    velX,
    velY,
    velZ,
    rotX,
    rotY,
    rotZ,
    rotW,
    angVelX,
    angVelY,
    angVelZ,
    bodyHeight,
    rpm,
    minAlertRpm,
    maxAlertRpm,
    speedMps,
    lapCount,
    totalLaps,
    bestLapTimeMs,
    lastLapTimeMs,
    timeOfDayMs,
    currentGear,
    suggestedGear,
    throttle,
    brake,
    throttleRaw,
    brakeRaw,
    wheelRps,
    wheelRadius,
    wheelSpeedMps,
    wheelSlipFront,
    wheelSlipRear,
    flags,
    planarSpeedMps,
    headingRad,
    bodySlipRad,
  };

  if (decrypted.length >= 316) {
    const wheelRotation = decrypted.readFloatLE(0x128);
    const steeringAngularVelocity = decrypted.readFloatLE(0x12c);
    const sway = decrypted.readFloatLE(0x130);
    const heave = decrypted.readFloatLE(0x134);
    const surge = decrypted.readFloatLE(0x138);
    if (Number.isFinite(wheelRotation)) frame.wheelRotation = wheelRotation;
    if (Number.isFinite(steeringAngularVelocity)) {
      frame.steeringAngularVelocity = steeringAngularVelocity;
    }
    if (Number.isFinite(sway)) frame.sway = sway;
    if (Number.isFinite(heave)) frame.heave = heave;
    if (Number.isFinite(surge)) frame.surge = surge;
  }

  return frame;
};
