import dgram from "node:dgram";
import { performance } from "node:perf_hooks";
import { decryptGt7Packet } from "./salsa20";
import { formatFlagsHex, parseGt7TelemetryBuffer } from "./telemetryParser";
import type { Gt7DiagnosticLogger } from "./logger";
import {
  GT7_TELEMETRY_PORT_LOCAL,
  GT7_TELEMETRY_PORT_PS5,
  type Gt7HeartbeatMode,
  type Gt7PacketFormat,
  type Gt7TelemetryFrame,
} from "./types";

export interface Gt7UdpClientCallbacks {
  onFrame: (frame: Gt7TelemetryFrame) => void;
  onError?: (message: string) => void;
}

const HEARTBEAT_INTERVAL_MS = 1000;
const FALLBACK_TIMEOUT_MS = 3500;
const STALE_TIMEOUT_MS = 2500;

export class Gt7UdpClient {
  private readonly logger: Gt7DiagnosticLogger;
  private readonly callbacks: Gt7UdpClientCallbacks;
  private socket: dgram.Socket | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;

  private ps5Host = "";
  private requestedHeartbeat: Gt7HeartbeatMode = "B";
  private activeHeartbeat: Gt7HeartbeatMode = "B";
  private fallbackAttempted = false;
  private startedAtMs = 0;

  private lastXorKey: number | undefined;
  private lastPacketAtMs = 0;
  private lastPacketFormat: Gt7PacketFormat = "unknown";
  private totalPackets = 0;
  private decryptFailCount = 0;
  private loggedFrameCount = 0;
  private loggedFailCount = 0;
  private packetTimestamps: number[] = [];
  private lastObservedFlagsRaw: number | null = null;

  constructor(logger: Gt7DiagnosticLogger, callbacks: Gt7UdpClientCallbacks) {
    this.logger = logger;
    this.callbacks = callbacks;
  }

  start(ps5Host: string, heartbeatMode: Gt7HeartbeatMode = "B") {
    this.stop();

    const trimmedHost = String(ps5Host || "").trim();
    if (!trimmedHost) {
      const msg = "PS5 IP address is required to start GT7 UDP telemetry.";
      this.logger.error("udp", msg);
      this.callbacks.onError?.(msg);
      return false;
    }

    this.ps5Host = trimmedHost;
    this.requestedHeartbeat = heartbeatMode;
    this.activeHeartbeat = heartbeatMode;
    this.fallbackAttempted = false;
    this.startedAtMs = performance.now();
    this.lastPacketAtMs = 0;
    this.lastPacketFormat = "unknown";
    this.totalPackets = 0;
    this.decryptFailCount = 0;
    this.loggedFrameCount = 0;
    this.loggedFailCount = 0;
    this.packetTimestamps = [];
    this.lastObservedFlagsRaw = null;
    this.lastXorKey = undefined;

    const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
    this.socket = socket;

    socket.on("error", (err: NodeJS.ErrnoException) => {
      let msg = `GT7 UDP socket error: ${err.message}`;
      if (err.code === "EADDRINUSE") {
        msg = `Local UDP port ${GT7_TELEMETRY_PORT_LOCAL} is already in use. Close any other GT7 telemetry dashboard/coach app first.`;
      }
      this.logger.error("udp", msg, { code: err.code });
      this.callbacks.onError?.(msg);
      this.stop();
    });

    socket.on("message", (msg: Buffer, rinfo) => {
      this.handleDatagram(msg, rinfo.address, rinfo.port);
    });

    socket.bind(GT7_TELEMETRY_PORT_LOCAL, "0.0.0.0", () => {
      this.logger.info("udp", "Telemetry socket bound", {
        localPort: GT7_TELEMETRY_PORT_LOCAL,
        ps5Host: this.ps5Host,
        ps5Port: GT7_TELEMETRY_PORT_PS5,
        heartbeatMode: this.activeHeartbeat,
      });
      this.sendHeartbeat();
    });

    this.heartbeatTimer = setInterval(() => {
      const now = performance.now();
      if (
        this.totalPackets === 0 &&
        !this.fallbackAttempted &&
        this.activeHeartbeat !== "A" &&
        now - this.startedAtMs >= FALLBACK_TIMEOUT_MS
      ) {
        this.fallbackAttempted = true;
        const previous = this.activeHeartbeat;
        this.activeHeartbeat = "A";
        this.logger.warn(
          "udp",
          `No packets received on heartbeat '${previous}' after ${FALLBACK_TIMEOUT_MS}ms; auto-falling back to 'A'`,
          { ps5Host: this.ps5Host }
        );
      }
      this.sendHeartbeat();
    }, HEARTBEAT_INTERVAL_MS);

    return true;
  }

  stop() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.socket) {
      try {
        this.socket.close();
      } catch {
        // ignore
      }
      this.socket = null;
    }
  }

  private sendHeartbeat() {
    if (!this.socket || !this.ps5Host) {
      return;
    }
    const payload = Buffer.from(this.activeHeartbeat, "ascii");
    this.socket.send(
      payload,
      GT7_TELEMETRY_PORT_PS5,
      this.ps5Host,
      (err) => {
        if (err) {
          this.logger.warn("udp", "Failed to send heartbeat", {
            ps5Host: this.ps5Host,
            heartbeat: this.activeHeartbeat,
            error: err.message,
          });
        }
      }
    );
  }

  private handleDatagram(raw: Buffer, fromAddress: string, fromPort: number) {
    const now = performance.now();
    const decrypted = decryptGt7Packet(raw, this.lastXorKey);
    if (!decrypted) {
      this.decryptFailCount += 1;
      if (this.loggedFailCount < 5) {
        this.loggedFailCount += 1;
        this.logger.warn("udp", "Failed to decrypt GT7 packet", {
          length: raw.length,
          fromAddress,
          fromPort,
          headHex: raw.subarray(0, 16).toString("hex"),
        });
      }
      return;
    }

    if (this.lastXorKey !== decrypted.xorKey) {
      this.logger.info("udp", "Resolved GT7 packet decryption parameters", {
        packetLength: raw.length,
        packetFormat: decrypted.packetFormat,
        xorKeyHex: decrypted.xorKeyHex,
        requestedHeartbeat: this.requestedHeartbeat,
        activeHeartbeat: this.activeHeartbeat,
      });
    }
    this.lastXorKey = decrypted.xorKey;
    this.lastPacketFormat = decrypted.packetFormat;

    const frame = parseGt7TelemetryBuffer(decrypted.decrypted, {
      receivedAtMs: now,
      packetFormat: decrypted.packetFormat,
      xorKeyHex: decrypted.xorKeyHex,
    });
    if (!frame) {
      return;
    }

    this.totalPackets += 1;
    this.lastPacketAtMs = now;
    this.packetTimestamps.push(now);
    const cutoff = now - 1000;
    while (this.packetTimestamps.length > 0 && this.packetTimestamps[0] < cutoff) {
      this.packetTimestamps.shift();
    }

    if (this.loggedFrameCount < 3) {
      this.loggedFrameCount += 1;
      this.logger.info("udp", `Sample decrypted frame #${this.loggedFrameCount}`, {
        length: frame.packetLength,
        format: frame.packetFormat,
        xorKey: frame.xorKeyHex,
        packageId: frame.packageId,
        carCode: frame.carCode,
        pos: [
          Number(frame.posX.toFixed(2)),
          Number(frame.posY.toFixed(2)),
          Number(frame.posZ.toFixed(2)),
        ],
        speedKmh: Number((frame.speedMps * 3.6).toFixed(1)),
        rpm: Number(frame.rpm.toFixed(0)),
        minAlertRpm: frame.minAlertRpm,
        maxAlertRpm: frame.maxAlertRpm,
        gear: frame.currentGear,
        flags: formatFlagsHex(frame.flags.raw),
        flagsDecoded: frame.flags,
        hasWheelRotation: frame.wheelRotation !== undefined,
        wheelRotation:
          frame.wheelRotation !== undefined
            ? Number(frame.wheelRotation.toFixed(4))
            : undefined,
        angVelY: Number(frame.angVelY.toFixed(4)),
        wheelRadius: frame.wheelRadius.map((r) => Number(r.toFixed(3))),
      });
    }

    if (this.lastObservedFlagsRaw !== frame.flags.raw) {
      const prevHex =
        this.lastObservedFlagsRaw === null
          ? "none"
          : formatFlagsHex(this.lastObservedFlagsRaw);
      this.lastObservedFlagsRaw = frame.flags.raw;
      this.logger.info("flags", `Flags changed ${prevHex} -> ${formatFlagsHex(frame.flags.raw)}`, {
        inRace: frame.flags.inRace,
        paused: frame.flags.paused,
        loading: frame.flags.loading,
        inGear: frame.flags.inGear,
        revLimiter: frame.flags.revLimiter,
        speedKmh: Number((frame.speedMps * 3.6).toFixed(1)),
        lapCount: frame.lapCount,
        lastLapTimeMs: frame.lastLapTimeMs,
      });
    }

    this.callbacks.onFrame(frame);
  }

  getStats() {
    const now = performance.now();
    const connected =
      this.socket !== null &&
      this.lastPacketAtMs > 0 &&
      now - this.lastPacketAtMs <= STALE_TIMEOUT_MS;
    const cutoff = now - 1000;
    while (this.packetTimestamps.length > 0 && this.packetTimestamps[0] < cutoff) {
      this.packetTimestamps.shift();
    }
    return {
      isRunning: this.socket !== null,
      connected,
      packetHz: connected ? this.packetTimestamps.length : 0,
      packetFormat: this.lastPacketFormat,
      activeHeartbeat: this.activeHeartbeat,
      ps5Host: this.ps5Host,
      totalPackets: this.totalPackets,
      decryptFailCount: this.decryptFailCount,
    };
  }
}
