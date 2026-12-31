import { app as ElectronApp } from "electron";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type Application from "../application";
import { StreamSessionManager } from "../stream/serviceManager";
import {
  GT7_BUTTONS,
  Gt7HybridController,
  neutralControllerOutput,
} from "./controller";
import { Gt7DiagnosticLogger } from "./logger";
import {
  loadOptimizerCheckpoint,
  OnlineGoldOptimizer,
  saveOptimizerCheckpoint,
  SEGMENT_LENGTH_M,
} from "./residualMlp";
import { formatFlagsHex } from "./telemetryParser";
import {
  deleteTrackProfile,
  DemoRecorder,
  listTrackProfiles,
  loadTrackProfile,
  repairLeadingTeleportProfile,
  sampleAtS,
  saveTrackProfile,
} from "./trajectory";
import { Gt7UdpClient } from "./udpClient";
import {
  DEFAULT_AUTOPILOT_CONFIG,
  type AttemptOutcome,
  type AutopilotConfig,
  type AutopilotMode,
  type AutopilotStatusSnapshot,
  type DrivingPhase,
  type Gt7ControllerOutput,
  type Gt7TelemetryFrame,
  type TrackProfile,
  type TrackProfileSummary,
} from "./types";

const STATUS_PUSH_INTERVAL_MS = 100;
const TRACE_LOG_INTERVAL_MS = 100;
const OFFTRACK_SUSTAIN_MS = 600;
const STUCK_SUSTAIN_MS = 3500;
const RETRY_SETTLE_DELAY_MS = 1800;
const RESET_WATCHDOG_MS = 22000;
const COUNTDOWN_DIAG_WINDOW_MS = 5000;
const COUNTDOWN_DIAG_INTERVAL_MS = 200;
const THROTTLE_CUT_NEUTRAL_MS = 150;
const THROTTLE_CUT_SUSTAIN_MS = 450;
const AI_BRAKE_OVERRIDE_SUSTAIN_MS = 450;
const AI_THR_HIGH_OVERRIDE_SUSTAIN_MS = 900;
const AI_THR_LOW_OVERRIDE_SUSTAIN_MS = 1100;
const AI_STEER_IGNORED_SUSTAIN_MS = 1100;
const CMD_WINDOW_MS = 350;
const RECENT_DRIVE_TRACE_MAX_FRAMES = 420;
const FINISH_CUT_SUSTAIN_MS = 180;
const REACTIVE_RETRY_TICK_MS = 350;
const REACTIVE_RETRY_MAX_PULSES = 8;

export class Gt7AutopilotService {
  private static instance: Gt7AutopilotService | null = null;

  private readonly application: Application;
  private readonly baseDir: string;
  private readonly profilesDir: string;
  private readonly modelsDir: string;
  private readonly configFilePath: string;
  private readonly logger: Gt7DiagnosticLogger;
  private readonly udpClient: Gt7UdpClient;
  private readonly demoRecorder = new DemoRecorder();

  private config: AutopilotConfig = { ...DEFAULT_AUTOPILOT_CONFIG };
  private mode: AutopilotMode = "idle";
  private phase: DrivingPhase = "disconnected";

  private activeProfile: TrackProfile | null = null;
  private optimizer: OnlineGoldOptimizer | null = null;
  private controller: Gt7HybridController | null = null;

  private lastFrame: Gt7TelemetryFrame | null = null;
  private lastError: string | null = null;
  private humanOverrideTriggered = false;

  // Live run telemetry & state machine
  private attemptStartMs = 0;
  private attemptTimerStarted = false;
  private prevLastLapTimeMs = 0;
  private maxProgressM = 0;
  private maxAbsLateralErrorM = 0;
  private sumSqLatErr = 0;
  private sumSqSpeedErr = 0;
  private sampleCountRun = 0;
  private lastProgressM = 0;
  private lastLateralErrorM = 0;
  private lastHeadingErrorDeg = 0;
  private lastCurvature = 0;
  private lastVRefKmh = 0;
  private lastCmdSteer = 0;
  private lastCmdThrottle = 0;
  private lastCmdBrake = 0;
  private offTrackSinceMs: number | null = null;
  private stuckSinceMs: number | null = null;
  private throttleCutSinceMs: number | null = null;
  private autoDriveTakeoverSinceMs: number | null = null;
  private aiBrakeOverrideSinceMs: number | null = null;
  private aiThrHighOverrideSinceMs: number | null = null;
  private aiThrLowOverrideSinceMs: number | null = null;
  private aiSteerIgnoredSinceMs: number | null = null;
  private autoDriveTakeoverReason: string | null = null;
  private lastShiftEventMs = 0;
  private lastObservedGear: number | null = null;
  private recentCmdWindow: Array<{
    receivedAtMs: number;
    throttleCmd: number;
    brakeCmd: number;
    steerCmd: number;
  }> = [];
  private preCutProgressM: number | null = null;
  private preCutLateralErrorM: number | null = null;
  private preCutCurvature: number | null = null;
  private finishCutSinceMs: number | null = null;
  private troubleStartProgressM: number | null = null;
  private troubleRecoveredSinceM: number | null = null;
  private troublePeakLatM: number | null = null;
  private troubleCurvature: number | null = null;
  private recentDriveTrace: Array<{
    receivedAtMs: number;
    s: number;
    vMps: number;
    ey: number;
    rawEy: number;
    epDeg: number;
    curv: number;
    brakeCmd: number;
    brakeRaw: number;
  }> = [];
  private lastTraceLogAtMs = 0;
  private lastStatusPushAtMs = 0;
  private retryTimers: NodeJS.Timeout[] = [];
  private reactiveRetryInterval: NodeJS.Timeout | null = null;
  private reactiveRetryStartedAtMs = 0;
  private reactiveRetryLastPulseAtMs = 0;
  private reactiveRetryEnteredMenuAtMs: number | null = null;
  private reactiveRetryPulseCount = 0;
  private reactiveRetryOutcome: AttemptOutcome = "COMPLETED";
  private resetWatchdogTimer: NodeJS.Timeout | null = null;
  private resetRequestedAtMs = 0;
  private resetSawLoading = false;
  private prevResetPosX: number | null = null;
  private prevResetPosZ: number | null = null;
  private shiftNoEffectLogged = false;
  private countdownDiagUntilMs = 0;
  private lastCountdownDiagAtMs = 0;
  private statusInterval: NodeJS.Timeout | null = null;

  private lastLapTimeSec: number | null = null;
  private bestLapTimeSec: number | null = null;
  private steeringSignWarning = false;
  private measuredLatencyMs: number | null = null;
  private latencyJitterMs: number | null = null;

  static getInstance(application: Application): Gt7AutopilotService {
    if (!Gt7AutopilotService.instance) {
      Gt7AutopilotService.instance = new Gt7AutopilotService(application);
    }
    return Gt7AutopilotService.instance;
  }

  static shutdownExisting() {
    if (Gt7AutopilotService.instance) {
      Gt7AutopilotService.instance.dispose();
      Gt7AutopilotService.instance = null;
    }
  }

  private constructor(application: Application) {
    this.application = application;
    this.baseDir = path.join(ElectronApp.getPath("userData"), "gt7-autopilot");
    this.profilesDir = path.join(this.baseDir, "profiles");
    this.modelsDir = path.join(this.baseDir, "models");
    this.configFilePath = path.join(this.baseDir, "config.json");

    for (const dir of [this.baseDir, this.profilesDir, this.modelsDir]) {
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
    }

    this.logger = new Gt7DiagnosticLogger(this.baseDir);
    this.loadConfig();

    this.udpClient = new Gt7UdpClient(this.logger, {
      onFrame: (frame) => this.handleTelemetryFrame(frame),
      onError: (msg) => {
        this.lastError = msg;
        this.pushStatus(true);
      },
    });

    StreamSessionManager.setAutopilotHumanOverrideHandler(() => {
      this.handleHumanOverride();
    });

    this.statusInterval = setInterval(() => {
      this.pushStatus(false);
    }, STATUS_PUSH_INTERVAL_MS);

    this.logger.info("service", "GT7 Autopilot service ready", {
      baseDir: this.baseDir,
      profilesDir: this.profilesDir,
      modelsDir: this.modelsDir,
    });
  }

  private loadConfig() {
    try {
      if (existsSync(this.configFilePath)) {
        const saved = JSON.parse(readFileSync(this.configFilePath, "utf8"));
        this.config = { ...DEFAULT_AUTOPILOT_CONFIG, ...saved };
        if (!saved.configVersion || Number(saved.configVersion) < 3) {
          this.config.configVersion = 3;
          this.config.invertSteering = false;
          this.config.shiftButtonLayout = "cross_square";
          this.config.tcsSlipThreshold = 0.09;
          this.saveConfig();
          this.logger.info("config", "Migrated config -> v3 (steering sign, cross_square MT, tcsSlipThreshold=0.09)", {
            invertSteering: this.config.invertSteering,
            shiftButtonLayout: this.config.shiftButtonLayout,
            tcsSlipThreshold: this.config.tcsSlipThreshold,
          });
        }
      }
    } catch {
      // use defaults
    }
  }

  private saveConfig() {
    try {
      writeFileSync(
        this.configFilePath,
        JSON.stringify(this.config, null, 2),
        "utf8"
      );
    } catch {
      // ignore
    }
  }

  private clearRetryTimers() {
    for (const timer of this.retryTimers) {
      clearTimeout(timer);
    }
    this.retryTimers = [];
    if (this.reactiveRetryInterval) {
      clearInterval(this.reactiveRetryInterval);
      this.reactiveRetryInterval = null;
    }
    if (this.resetWatchdogTimer) {
      clearTimeout(this.resetWatchdogTimer);
      this.resetWatchdogTimer = null;
    }
  }

  private startResetWatchdog() {
    if (this.resetWatchdogTimer) {
      clearTimeout(this.resetWatchdogTimer);
      this.resetWatchdogTimer = null;
    }
    this.resetWatchdogTimer = setTimeout(() => {
      this.resetWatchdogTimer = null;
      if (this.mode !== "auto_gold" || this.phase !== "waiting_reset") {
        return;
      }
      const latestFlags = this.lastFrame ? formatFlagsHex(this.lastFrame.flags.raw) : "none";
      const msg = `Reset watchdog timeout (${RESET_WATCHDOG_MS}ms): GT7 did not return to start line after Retry (flags=${latestFlags}). Check menu cursor / retry preset.`;
      this.lastError = msg;
      this.logger.error("watchdog", msg, {
        flags: this.lastFrame?.flags ?? null,
        pos: this.lastFrame
          ? [Number(this.lastFrame.posX.toFixed(2)), Number(this.lastFrame.posZ.toFixed(2))]
          : null,
        speedKmh: this.lastFrame ? Number((this.lastFrame.speedMps * 3.6).toFixed(1)) : null,
      });
      this.stopAutoGold("ABORTED_USER");
    }, RESET_WATCHDOG_MS);
  }

  private logCountdownDiag(frame: Gt7TelemetryFrame, distFromStartM: number, stage: string) {
    const now = frame.receivedAtMs;
    if (now - this.lastCountdownDiagAtMs < COUNTDOWN_DIAG_INTERVAL_MS) {
      return;
    }
    this.lastCountdownDiagAtMs = now;
    this.logger.info("countdown-diag", stage, {
      flags: formatFlagsHex(frame.flags.raw),
      inRace: frame.flags.inRace,
      paused: frame.flags.paused,
      loading: frame.flags.loading,
      inGear: frame.flags.inGear,
      speedKmh: Number((frame.speedMps * 3.6).toFixed(1)),
      rpm: Math.round(frame.rpm),
      throttleRaw: frame.throttleRaw,
      brakeRaw: frame.brakeRaw,
      distFromStartM: Number(distFromStartM.toFixed(2)),
    });
  }

  private releaseController() {
    StreamSessionManager.setAutopilotControllerState(null);
  }

  private sendController(output: Gt7ControllerOutput) {
    StreamSessionManager.setAutopilotControllerState(output);
  }

  private resolvePs5Host(overrideHost?: string): string {
    const candidate =
      String(overrideHost || "").trim() ||
      this.config.ps5Host.trim() ||
      StreamSessionManager.getCurrentStreamHost().trim();
    return candidate;
  }

  connectTelemetry(params?: { ps5Host?: string; heartbeatMode?: AutopilotConfig["heartbeatMode"] }) {
    this.lastError = null;
    if (params?.heartbeatMode) {
      this.config.heartbeatMode = params.heartbeatMode;
    }
    const host = this.resolvePs5Host(params?.ps5Host);
    if (!host) {
      this.lastError = "PS5 IP address is empty. Start streaming or enter PS5 IP.";
      this.pushStatus(true);
      return { ok: false, error: this.lastError };
    }
    this.config.ps5Host = host;
    this.saveConfig();

    const started = this.udpClient.start(host, this.config.heartbeatMode);
    if (started && this.mode === "idle") {
      this.phase = "telemetry_only";
    }
    this.pushStatus(true);
    return { ok: started, ps5Host: host, error: this.lastError };
  }

  disconnectTelemetry() {
    this.stopAutoGold("ABORTED_USER");
    if (this.mode === "recording_demo") {
      this.mode = "idle";
    }
    this.udpClient.stop();
    this.phase = "disconnected";
    this.pushStatus(true);
    return { ok: true };
  }

  updateConfig(partial: Partial<AutopilotConfig>) {
    this.config = { ...this.config, ...partial };
    this.saveConfig();
    if (this.controller) {
      this.controller.updateConfig(this.config);
    }
    this.logger.info("config", "Updated autopilot config", partial);
    this.pushStatus(true);
    return this.config;
  }

  startDemoRecording(params: { name: string; ps5Host?: string; heartbeatMode?: AutopilotConfig["heartbeatMode"] }) {
    this.lastError = null;
    this.humanOverrideTriggered = false;
    this.clearRetryTimers();
    this.releaseController();

    const host = this.resolvePs5Host(params?.ps5Host);
    if (!this.udpClient.getStats().isRunning) {
      if (!host) {
        this.lastError = "PS5 IP address is required before recording demo.";
        this.pushStatus(true);
        return { ok: false, error: this.lastError };
      }
      this.config.ps5Host = host;
      if (params?.heartbeatMode) {
        this.config.heartbeatMode = params.heartbeatMode;
      }
      this.saveConfig();
      this.udpClient.start(host, this.config.heartbeatMode);
    }

    this.demoRecorder.start(params?.name || "GT7 Demo");
    this.mode = "recording_demo";
    this.phase = "recording_wait_motion";
    this.logger.info("demo", "Started demo replay recording", {
      name: params?.name || "GT7 Demo",
      ps5Host: host,
      heartbeat: this.config.heartbeatMode,
    });
    this.pushStatus(true);
    return { ok: true };
  }

  stopDemoRecording(save = true): {
    ok: boolean;
    profile?: TrackProfileSummary | null;
    error?: string;
  } {
    if (this.mode !== "recording_demo") {
      return { ok: false, error: "Not currently recording a demo." };
    }

    this.mode = "idle";
    this.phase = this.udpClient.getStats().connected
      ? "telemetry_only"
      : "disconnected";

    if (!save) {
      this.logger.info("demo", "Demo recording discarded by user");
      this.pushStatus(true);
      return { ok: true, profile: null };
    }

    const compiled = this.demoRecorder.compile();
    if (!compiled) {
      const progress = this.demoRecorder.getProgress();
      const err = `Demo too short (${progress.pointCount} frames, ${progress.distanceM.toFixed(1)}m). Play the full Gold demo first.`;
      this.lastError = err;
      this.logger.warn("demo", err, progress);
      this.pushStatus(true);
      return { ok: false, error: err };
    }

    saveTrackProfile(this.profilesDir, compiled);
    this.setActiveProfile(compiled);

    this.logger.info("demo", "Saved compiled GT7 TrackProfile", {
      id: compiled.id,
      name: compiled.name,
      carCode: compiled.carCode,
      totalLengthM: compiled.totalLengthM,
      demoDurationSec: Number((compiled.demoDurationMs / 1000).toFixed(2)),
      pointCount: compiled.pointCount,
      isStandingStart: compiled.isStandingStart,
      estimatedShiftRpm: compiled.estimatedShiftRpm,
      packetFormat: compiled.packetFormat,
      hasSteeringField: compiled.hasSteeringField,
      steeringSignCorrelation: compiled.steeringSignCorrelation,
    });

    if (compiled.steeringSignCorrelation < -0.3) {
      this.logger.warn(
        "demo",
        "Negative steering/yaw correlation detected! Check coordinate sign or enable invertSteering if needed.",
        { steeringSignCorrelation: compiled.steeringSignCorrelation }
      );
    }

    this.pushStatus(true);
    return {
      ok: true,
      profile: {
        id: compiled.id,
        name: compiled.name,
        createdAt: compiled.createdAt,
        updatedAt: compiled.updatedAt,
        carCode: compiled.carCode,
        totalLengthM: compiled.totalLengthM,
        demoDurationMs: compiled.demoDurationMs,
        pointCount: compiled.pointCount,
        isStandingStart: compiled.isStandingStart,
        packetFormat: compiled.packetFormat,
        hasSteeringField: compiled.hasSteeringField,
        steeringSignCorrelation: compiled.steeringSignCorrelation,
        bestLapTimeSec: this.bestLapTimeSec,
      },
    };
  }

  private setActiveProfile(profile: TrackProfile) {
    const repaired = repairLeadingTeleportProfile(profile);
    if (repaired.trimmedM > 0) {
      profile = repaired.profile;
      saveTrackProfile(this.profilesDir, profile);
      this.logger.warn(
        "profile",
        "Detected and auto-repaired leading pre-demo teleport segment in TrackProfile",
        {
          id: profile.id,
          trimmedM: repaired.trimmedM,
          newTotalLengthM: profile.totalLengthM,
          newStartPos: [
            Number(profile.startX.toFixed(2)),
            Number(profile.startZ.toFixed(2)),
          ],
        }
      );
      this.optimizer = new OnlineGoldOptimizer(profile.id, profile.totalLengthM);
      saveOptimizerCheckpoint(this.modelsDir, this.optimizer);
      this.activeProfile = profile;
      this.bestLapTimeSec = this.optimizer.bestLapTimeSec;
      const candidate = this.optimizer.getActiveCandidate();
      this.controller = new Gt7HybridController(
        profile,
        this.config,
        candidate.segments,
        candidate.mlp
      );
      return;
    }

    this.activeProfile = profile;
    const savedCheckpoint = loadOptimizerCheckpoint(this.modelsDir, profile.id);
    if (savedCheckpoint) {
      const hasPoisonedV1 =
        Array.isArray(savedCheckpoint.history) &&
        savedCheckpoint.history.some((h) => h.maxAbsLateralErrorM > 15) &&
        (savedCheckpoint.bestSegments?.[0]?.speedScaleDelta ?? 0) < 0;
      const hasPoisonedUnfinishedMlp =
        savedCheckpoint.bestLapTimeSec === null &&
        Boolean(savedCheckpoint.bestMlp) &&
        ((savedCheckpoint.bestMlp.w3?.some((v) => Math.abs(v) > 1e-6) ?? false) ||
          (savedCheckpoint.bestMlp.b3?.some((v) => Math.abs(v) > 1e-6) ?? false));
      if (hasPoisonedV1 || hasPoisonedUnfinishedMlp) {
        this.optimizer = new OnlineGoldOptimizer(profile.id, profile.totalLengthM);
        saveOptimizerCheckpoint(this.modelsDir, this.optimizer);
        this.logger.warn(
          "optimizer",
          hasPoisonedV1
            ? "Detected poisoned pre-v2 segment trims (maxAbsLateralErrorM > 15 & seg[0] slowdown) — auto-reset optimizer to clean baseline"
            : "Detected poisoned unfinished-run MLP weights (bestLapTimeSec=null with non-zero w3/b3) — auto-reset optimizer to clean baseline",
          { profileId: profile.id }
        );
      } else {
        this.optimizer = OnlineGoldOptimizer.fromCheckpoint(
          savedCheckpoint,
          profile.totalLengthM
        );
      }
    } else {
      this.optimizer = new OnlineGoldOptimizer(profile.id, profile.totalLengthM);
    }
    this.bestLapTimeSec = this.optimizer.bestLapTimeSec;
    const candidate = this.optimizer.getActiveCandidate();
    this.controller = new Gt7HybridController(
      profile,
      this.config,
      candidate.segments,
      candidate.mlp
    );
  }

  selectProfile(profileId: string) {
    const profile = loadTrackProfile(this.profilesDir, profileId);
    if (!profile) {
      return { ok: false, error: `TrackProfile not found: ${profileId}` };
    }
    this.setActiveProfile(profile);
    this.logger.info("profile", "Selected active TrackProfile", {
      id: profile.id,
      name: profile.name,
      totalLengthM: profile.totalLengthM,
      carCode: profile.carCode,
    });
    this.pushStatus(true);
    return { ok: true, profileId: profile.id };
  }

  listProfiles(): TrackProfileSummary[] {
    const bestTimes: Record<string, number | null> = {};
    const raw = listTrackProfiles(this.profilesDir);
    for (const item of raw) {
      const ckpt = loadOptimizerCheckpoint(this.modelsDir, item.id);
      bestTimes[item.id] = ckpt?.bestLapTimeSec ?? null;
    }
    return listTrackProfiles(this.profilesDir, bestTimes);
  }

  deleteProfile(profileId: string) {
    const ok = deleteTrackProfile(this.profilesDir, profileId);
    if (this.activeProfile?.id === profileId) {
      this.activeProfile = null;
      this.optimizer = null;
      this.controller = null;
      this.bestLapTimeSec = null;
    }
    this.pushStatus(true);
    return { ok };
  }

  resetOptimizer(profileId?: string) {
    const targetId = profileId || this.activeProfile?.id;
    if (!targetId) {
      return { ok: false, error: "No profile selected." };
    }
    const profile =
      this.activeProfile?.id === targetId
        ? this.activeProfile
        : loadTrackProfile(this.profilesDir, targetId);
    if (!profile) {
      return { ok: false, error: "Profile not found." };
    }
    this.optimizer = new OnlineGoldOptimizer(profile.id, profile.totalLengthM);
    this.bestLapTimeSec = null;
    saveOptimizerCheckpoint(this.modelsDir, this.optimizer);
    if (this.controller) {
      const candidate = this.optimizer.getActiveCandidate();
      this.controller.setPolicy(candidate.segments, candidate.mlp);
    }
    this.logger.info("optimizer", "Reset optimizer checkpoint to zero baseline", {
      profileId: profile.id,
    });
    this.pushStatus(true);
    return { ok: true };
  }

  startAutoGold(params?: {
    profileId?: string;
    goldTargetSec?: number;
    ps5Host?: string;
  }) {
    this.lastError = null;
    this.humanOverrideTriggered = false;
    this.clearRetryTimers();

    if (params?.goldTargetSec !== undefined && Number.isFinite(params.goldTargetSec)) {
      this.config.goldTargetSec = Math.max(1, Number(params.goldTargetSec));
      this.saveConfig();
    }

    if (params?.profileId && params.profileId !== this.activeProfile?.id) {
      const loaded = loadTrackProfile(this.profilesDir, params.profileId);
      if (!loaded) {
        this.lastError = `TrackProfile not found: ${params.profileId}`;
        this.pushStatus(true);
        return { ok: false, error: this.lastError };
      }
      this.setActiveProfile(loaded);
    }

    if (!this.activeProfile || !this.optimizer || !this.controller) {
      this.lastError = "Please record or select a demo TrackProfile first.";
      this.pushStatus(true);
      return { ok: false, error: this.lastError };
    }

    const host = this.resolvePs5Host(params?.ps5Host);
    if (!this.udpClient.getStats().isRunning) {
      if (!host) {
        this.lastError = "PS5 IP address is required.";
        this.pushStatus(true);
        return { ok: false, error: this.lastError };
      }
      this.config.ps5Host = host;
      this.saveConfig();
      this.udpClient.start(host, this.config.heartbeatMode);
    }

    this.controller.updateConfig(this.config);
    const candidate = this.optimizer.getActiveCandidate();
    this.controller.setPolicy(candidate.segments, candidate.mlp);
    this.resetRunMetrics();
    this.mode = "auto_gold";

    const entryMode = this.config.startEntryMode || "paused_on_retry";
    this.logger.info("auto-gold", "Started Auto-Gold mode", {
      profileId: this.activeProfile.id,
      profileName: this.activeProfile.name,
      goldTargetSec: this.config.goldTargetSec,
      startEntryMode: entryMode,
      attemptNext: this.optimizer.history.length + 1,
      generation: this.optimizer.generation,
      config: this.config,
    });

    if (entryMode === "paused_on_retry") {
      this.phase = "sync_restart";
      this.pushStatus(true);
      this.sendRetrySequence("paused_on_retry", 250);
    } else if (entryMode === "auto_pause_retry") {
      this.phase = "sync_restart";
      this.pushStatus(true);
      this.sendRetrySequence("options_retry", 250);
    } else {
      this.phase = "waiting_start";
      this.pushStatus(true);
    }
    return { ok: true };
  }

  stopAutoGold(reason: AttemptOutcome = "ABORTED_USER") {
    if (this.mode !== "auto_gold") {
      this.releaseController();
      return { ok: true };
    }
    this.clearRetryTimers();
    this.releaseController();

    if (
      this.phase === "driving" ||
      this.phase === "launching"
    ) {
      this.finalizeAttempt(reason, null, "Stopped while driving");
    }

    this.mode = "idle";
    this.phase = this.udpClient.getStats().connected
      ? "telemetry_only"
      : "disconnected";
    this.logger.info("auto-gold", `Auto-Gold stopped (${reason})`);
    this.pushStatus(true);
    return { ok: true };
  }

  private handleHumanOverride() {
    if (this.mode !== "auto_gold") {
      return;
    }
    this.humanOverrideTriggered = true;
    this.logger.warn(
      "safety",
      "Human controller input detected — immediately released autopilot control!"
    );
    this.stopAutoGold("ABORTED_HUMAN");
  }

  private resetRunMetrics() {
    this.controller?.reset();
    this.attemptStartMs = 0;
    this.attemptTimerStarted = false;
    this.prevLastLapTimeMs = this.lastFrame?.lastLapTimeMs ?? 0;
    this.maxProgressM = 0;
    this.maxAbsLateralErrorM = 0;
    this.sumSqLatErr = 0;
    this.sumSqSpeedErr = 0;
    this.sampleCountRun = 0;
    this.lastProgressM = 0;
    this.lastLateralErrorM = 0;
    this.lastHeadingErrorDeg = 0;
    this.lastCurvature = 0;
    this.lastVRefKmh = 0;
    this.lastCmdSteer = 0;
    this.lastCmdThrottle = 0;
    this.lastCmdBrake = 0;
    this.offTrackSinceMs = null;
    this.stuckSinceMs = null;
    this.throttleCutSinceMs = null;
    this.autoDriveTakeoverSinceMs = null;
    this.aiBrakeOverrideSinceMs = null;
    this.aiThrHighOverrideSinceMs = null;
    this.aiThrLowOverrideSinceMs = null;
    this.aiSteerIgnoredSinceMs = null;
    this.autoDriveTakeoverReason = null;
    this.lastShiftEventMs = 0;
    this.lastObservedGear = null;
    this.recentCmdWindow = [];
    this.preCutProgressM = null;
    this.preCutLateralErrorM = null;
    this.preCutCurvature = null;
    this.finishCutSinceMs = null;
    this.troubleStartProgressM = null;
    this.troubleRecoveredSinceM = null;
    this.troublePeakLatM = null;
    this.troubleCurvature = null;
    this.recentDriveTrace = [];
    this.shiftNoEffectLogged = false;
  }

  private handleTelemetryFrame(frame: Gt7TelemetryFrame) {
    this.lastFrame = frame;

    if (this.mode === "recording_demo") {
      const res = this.demoRecorder.pushFrame(frame);
      if (res.motionJustStarted) {
        this.phase = "recording_active";
        this.logger.info("demo", "Demo motion detected — recording started", {
          startPos: [
            Number(frame.posX.toFixed(2)),
            Number(frame.posZ.toFixed(2)),
          ],
          initialSpeedKmh: Number((frame.speedMps * 3.6).toFixed(1)),
          flags: formatFlagsHex(frame.flags.raw),
        });
      }
      if (res.restartedAfterTeleport) {
        this.logger.info(
          "demo",
          "Detected pre-demo teleport/transition — restarted recording cleanly at true start line",
          {
            jumpDistM: res.teleportDistM,
            startPos: [
              Number(frame.posX.toFixed(2)),
              Number(frame.posZ.toFixed(2)),
            ],
            speedKmh: Number((frame.speedMps * 3.6).toFixed(1)),
          }
        );
      }
      if (res.loopDetectedNow) {
        const progress = this.demoRecorder.getProgress();
        this.logger.info(
          "demo",
          "Auto-detected loop/teleport jump — pausing sample collection so you can save",
          { distanceM: Number(progress.distanceM.toFixed(1)), points: progress.pointCount }
        );
      }
      return;
    }

    if (this.mode !== "auto_gold" || !this.activeProfile || !this.controller) {
      return;
    }

    if (this.phase === "retrying" && this.reactiveRetryInterval !== null) {
      const reloadDetected =
        frame.flags.inRace &&
        (frame.flags.loading ||
          (this.reactiveRetryPulseCount > 0 && frame.lapCount === 0));
      if (reloadDetected) {
        this.logger.info(
          "retry",
          "Observed inRace reload at 60Hz telemetry — entering waiting_reset immediately",
          {
            flagsHex: formatFlagsHex(frame.flags.raw),
            loading: frame.flags.loading,
            lapCount: frame.lapCount,
            pulseCount: this.reactiveRetryPulseCount,
          }
        );
        this.enterWaitingResetFromReactiveRetry();
      }
      return;
    }

    const now = frame.receivedAtMs;
    const distFromStart = Math.hypot(
      frame.posX - this.activeProfile.startX,
      frame.posZ - this.activeProfile.startZ
    );

    if (this.phase === "waiting_reset") {
      this.logCountdownDiag(frame, distFromStart, "waiting_reset");
      const jumpDist =
        this.prevResetPosX !== null && this.prevResetPosZ !== null
          ? Math.hypot(
              frame.posX - this.prevResetPosX,
              frame.posZ - this.prevResetPosZ
            )
          : 0;
      this.prevResetPosX = frame.posX;
      this.prevResetPosZ = frame.posZ;

      // IMPORTANT: Only mark resetSawLoading when GT7 is actually inRace reloading
      // (0x000D loading=true or inRace && lapCount===0), NEVER while inRace=false (replay/menu).
      if (frame.flags.inRace && (frame.flags.loading || frame.lapCount === 0)) {
        if (!this.resetSawLoading) {
          this.resetSawLoading = true;
          this.logger.info("auto-gold", "Observed actual GT7 track reload transition", {
            loading: frame.flags.loading,
            lapCount: frame.lapCount,
            jumpDistM: Number(jumpDist.toFixed(1)),
            flags: formatFlagsHex(frame.flags.raw),
          });
        }
      }

      const startPt = this.activeProfile.points[0];
      const dxStart = frame.posX - startPt.x;
      const dzStart = frame.posZ - startPt.z;
      const sSigned = dxStart * startPt.tx + dzStart * startPt.tz;
      const latStart = Math.abs(dxStart * startPt.tz - dzStart * startPt.tx);

      const activeOnTrack =
        frame.flags.inRace && !frame.flags.paused && !frame.flags.loading;
      const readyAtLine = this.activeProfile.isStandingStart
        ? distFromStart < 25
        : sSigned >= -4.0 && sSigned <= 25.0 && latStart < 12.0;

      if (this.resetSawLoading && activeOnTrack && readyAtLine) {
        if (this.resetWatchdogTimer) {
          clearTimeout(this.resetWatchdogTimer);
          this.resetWatchdogTimer = null;
        }
        this.resetRunMetrics();
        this.countdownDiagUntilMs = now + COUNTDOWN_DIAG_WINDOW_MS;
        this.lastCountdownDiagAtMs = 0;
        this.phase = "launching";
        this.logger.info(
          "auto-gold",
          "Deterministic reset confirmed via telemetry — launching",
          {
            isStandingStart: this.activeProfile.isStandingStart,
            distFromStartM: Number(distFromStart.toFixed(2)),
            sSignedM: Number(sSigned.toFixed(2)),
            latStartM: Number(latStart.toFixed(2)),
            flags: formatFlagsHex(frame.flags.raw),
            speedKmh: Number((frame.speedMps * 3.6).toFixed(1)),
          }
        );
        this.pushStatus(true);
      } else if (
        this.resetSawLoading &&
        activeOnTrack &&
        !this.activeProfile.isStandingStart &&
        startPt.throttleRef > 0.8 &&
        frame.speedMps > 5.0 &&
        sSigned > -120.0 &&
        sSigned < -4.0 &&
        latStart < 15.0
      ) {
        const preLaunch = neutralControllerOutput();
        preLaunch.r2State = 255;
        this.sendController(preLaunch);
      }
      return;
    }

    if (this.phase === "waiting_start") {
      const readyToLaunch =
        frame.flags.inRace &&
        !frame.flags.paused &&
        !frame.flags.loading &&
        distFromStart < 45;
      if (readyToLaunch) {
        this.resetRunMetrics();
        this.countdownDiagUntilMs = now + COUNTDOWN_DIAG_WINDOW_MS;
        this.lastCountdownDiagAtMs = 0;
        this.phase = "launching";
        this.logger.info("auto-gold", "Start zone & active race flags detected — launching", {
          distFromStartM: Number(distFromStart.toFixed(2)),
          flags: formatFlagsHex(frame.flags.raw),
        });
      }
      return;
    }

    if (this.phase !== "launching" && this.phase !== "driving") {
      return;
    }

    if (now <= this.countdownDiagUntilMs) {
      this.logCountdownDiag(frame, distFromStart, this.phase);
    }

    // Run 60Hz hybrid controller
    const stepResult = this.controller.step(frame);
    const { output, debug } = stepResult;

    const totalLen = this.activeProfile.totalLengthM;
    const effFinishS = this.controller.getEffectiveFinishS();
    const prevProgressRatio = totalLen > 0 ? this.maxProgressM / totalLen : 0;
    const beforeFinishZone =
      prevProgressRatio < 0.85 ||
      (effFinishS > 300 &&
        this.maxProgressM < effFinishS - 120 &&
        debug.s < effFinishS - 120);

    // Detect GT7 pedal cut early so we neutralize leftX BEFORE the Fail Menu pops up
    const midRunInputCut =
      this.maxProgressM > 20 &&
      beforeFinishZone &&
      this.phase === "driving" &&
      frame.throttleRaw < 15 &&
      frame.brakeRaw < 15 &&
      (this.lastCmdThrottle > 0.6 ||
        (this.throttleCutSinceMs !== null && this.lastCmdBrake < 0.15));

    if (midRunInputCut) {
      if (this.throttleCutSinceMs === null) {
        this.throttleCutSinceMs = now;
        this.preCutProgressM = debug.s;
        this.preCutLateralErrorM = debug.lateralErrorM;
        this.preCutCurvature = debug.curvature;
      }
      if (now - this.throttleCutSinceMs >= THROTTLE_CUT_NEUTRAL_MS) {
        output.leftX = 0;
        output.r2State = 0;
        output.l2State = 0;
      }
    } else {
      this.throttleCutSinceMs = null;
      if (this.autoDriveTakeoverSinceMs === null) {
        this.preCutProgressM = null;
        this.preCutLateralErrorM = null;
        this.preCutCurvature = null;
      }
    }

    if (
      !frame.flags.inGear ||
      debug.shiftAction !== "none" ||
      (this.lastObservedGear !== null &&
        frame.currentGear !== this.lastObservedGear)
    ) {
      this.lastShiftEventMs = now;
    }
    this.lastObservedGear = frame.currentGear;

    const canDetectTakeover =
      this.maxProgressM > 20 &&
      beforeFinishZone &&
      this.phase === "driving" &&
      this.recentCmdWindow.length >= 6;
    if (canDetectTakeover) {
      let cmdThrMin = Infinity;
      let cmdThrMax = -Infinity;
      let cmdBrkMax = -Infinity;
      let cmdSteerMin = Infinity;
      let cmdSteerMax = -Infinity;
      for (const c of this.recentCmdWindow) {
        if (c.throttleCmd < cmdThrMin) cmdThrMin = c.throttleCmd;
        if (c.throttleCmd > cmdThrMax) cmdThrMax = c.throttleCmd;
        if (c.brakeCmd > cmdBrkMax) cmdBrkMax = c.brakeCmd;
        if (c.steerCmd < cmdSteerMin) cmdSteerMin = c.steerCmd;
        if (c.steerCmd > cmdSteerMax) cmdSteerMax = c.steerCmd;
      }

      const gearStable =
        frame.flags.inGear && now - this.lastShiftEventMs > 450;

      // B1: Uncommanded AI brake while commanding throttle
      const aiBrakeOverride =
        cmdBrkMax < 0.04 && cmdThrMin > 0.35 && frame.brakeRaw >= 50;
      this.aiBrakeOverrideSinceMs = aiBrakeOverride
        ? (this.aiBrakeOverrideSinceMs ?? now)
        : null;

      // B2a: Uncommanded AI throttle floor while we lifted / feathered
      const aiThrHighOverride =
        gearStable &&
        cmdBrkMax < 0.04 &&
        frame.brakeRaw < 15 &&
        cmdThrMax <= 0.72 &&
        frame.throttleRaw - cmdThrMax * 255 >= 60;
      this.aiThrHighOverrideSinceMs = aiThrHighOverride
        ? (this.aiThrHighOverrideSinceMs ?? now)
        : null;

      // B2b: Uncommanded AI throttle cap (incl. GT7 80 km/h speed-cap takeover)
      const aiThrLowOverride =
        gearStable &&
        cmdBrkMax < 0.04 &&
        frame.brakeRaw < 15 &&
        !frame.flags.revLimiter &&
        !frame.flags.tcsActive &&
        cmdThrMin >= 0.70 &&
        frame.throttleRaw < 210 &&
        cmdThrMin * 255 - frame.throttleRaw >= 50 &&
        (debug.vTargetMps - frame.speedMps > 2.8 ||
          (frame.speedMps >= 19.5 &&
            frame.speedMps <= 23.2 &&
            debug.vTargetMps - frame.speedMps > 1.1));
      this.aiThrLowOverrideSinceMs = aiThrLowOverride
        ? (this.aiThrLowOverrideSinceMs ?? now)
        : null;

      // B3: Full steering lock held while wheel rotation remains ignored
      let aiSteerIgnored = false;
      if (
        this.activeProfile.hasSteeringField &&
        frame.wheelRotation !== undefined
      ) {
        const cmdDir =
          cmdSteerMin >= 0.85
            ? this.config.invertSteering
              ? 1
              : -1
            : cmdSteerMax <= -0.85
            ? this.config.invertSteering
              ? -1
              : 1
            : 0;
        aiSteerIgnored =
          cmdDir !== 0 &&
          debug.targetWheelRad !== undefined &&
          cmdDir * debug.targetWheelRad > 1.5 &&
          cmdDir * frame.wheelRotation < 0.35 &&
          cmdDir * (frame.steeringAngularVelocity ?? 0) < 0.45 &&
          Math.abs(frame.bodySlipRad ?? 0) < 0.32;
      }
      this.aiSteerIgnoredSinceMs = aiSteerIgnored
        ? (this.aiSteerIgnoredSinceMs ?? now)
        : null;

      const activeSince = [
        this.aiBrakeOverrideSinceMs,
        this.aiThrHighOverrideSinceMs,
        this.aiThrLowOverrideSinceMs,
        this.aiSteerIgnoredSinceMs,
      ].filter((t): t is number => t !== null);

      if (activeSince.length > 0) {
        this.autoDriveTakeoverSinceMs = Math.min(...activeSince);
        if (this.preCutProgressM === null) {
          this.preCutProgressM = debug.s;
          this.preCutLateralErrorM = debug.lateralErrorM;
          this.preCutCurvature = debug.curvature;
        }
      } else {
        this.autoDriveTakeoverSinceMs = null;
        this.autoDriveTakeoverReason = null;
      }
    } else {
      this.aiBrakeOverrideSinceMs = null;
      this.aiThrHighOverrideSinceMs = null;
      this.aiThrLowOverrideSinceMs = null;
      this.aiSteerIgnoredSinceMs = null;
      this.autoDriveTakeoverSinceMs = null;
      this.autoDriveTakeoverReason = null;
    }

    this.sendController(output);
    this.recentCmdWindow.push({
      receivedAtMs: now,
      throttleCmd: debug.throttleCmd,
      brakeCmd: debug.brakeCmd,
      steerCmd: debug.steerCmd,
    });
    while (
      this.recentCmdWindow.length > 0 &&
      now - this.recentCmdWindow[0].receivedAtMs > CMD_WINDOW_MS
    ) {
      this.recentCmdWindow.shift();
    }

    this.lastProgressM = debug.s;
    this.lastLateralErrorM = debug.lateralErrorM;
    this.lastHeadingErrorDeg = (debug.headingErrorRad * 180) / Math.PI;
    this.lastCurvature = debug.curvature;
    this.lastVRefKmh = debug.vRefMps * 3.6;
    this.lastCmdSteer = debug.steerCmd;
    this.lastCmdThrottle = debug.throttleCmd;
    this.lastCmdBrake = debug.brakeCmd;
    this.measuredLatencyMs = debug.measuredLatencyMs;
    this.latencyJitterMs = debug.latencyJitterMs;
    if (debug.steeringSignWarning && !this.steeringSignWarning) {
      this.logger.warn(
        "diagnostics",
        "Steering sign watchdog alert: commanded stickX disagrees with measured yaw rate >72% of frames! Consider toggling Invert Steering."
      );
    }
    this.steeringSignWarning = debug.steeringSignWarning;

    if (debug.shiftNoEffectWarning && !this.shiftNoEffectLogged) {
      this.shiftNoEffectLogged = true;
      this.logger.warn(
        "diagnostics",
        "MT shift pulse did not change gear 3 times in a row — verify shiftButtonLayout (cross_square vs r1_l1) or MT mode in GT7."
      );
    }

    if (this.phase === "launching" && debug.s >= 0.5) {
      this.phase = "driving";
    }

    const effStartS = this.controller.getEffectiveStartS();
    const targetStartS = Math.max(0.5, effStartS);
    if (!this.attemptTimerStarted && debug.s >= targetStartS) {
      const overshootSec =
        frame.speedMps > 1.0
          ? Math.max(0, Math.min(0.15, (debug.s - targetStartS) / frame.speedMps))
          : 0;
      this.attemptTimerStarted = true;
      this.attemptStartMs = now - overshootSec * 1000;
      const sanStats = this.controller.getSanitizedSteerStats();
      this.logger.info("auto-gold", "Attempt timer started at effective start gate", {
        s: Number(debug.s.toFixed(2)),
        effStartS: Number(effStartS.toFixed(1)),
        effFinishS: Number(effFinishS.toFixed(1)),
        maxBrakeDecel: Number(this.controller.getMaxBrakeDecelMps2().toFixed(2)),
        sanSteerPts: sanStats.modifiedPoints,
        kYaw: Number(sanStats.fittedYawSteerGain.toFixed(2)),
        rackCapScale: Number(this.controller.getRackCapScale().toFixed(2)),
        ceilZones: this.controller.getProactiveCeilingZoneCount(),
        looseSurf: Number(this.controller.getLooseSurfaceFactor().toFixed(2)),
        formulaAero: Number(this.controller.getFormulaAeroFactor().toFixed(2)),
        speedKmh: Number((frame.speedMps * 3.6).toFixed(1)),
      });
    }

    if (debug.s > this.maxProgressM) {
      this.maxProgressM = debug.s;
    }
    const absLat = Math.abs(debug.lateralErrorM);
    if (absLat > this.maxAbsLateralErrorM) {
      this.maxAbsLateralErrorM = absLat;
    }
    if (this.phase === "driving") {
      this.sumSqLatErr += debug.lateralErrorM * debug.lateralErrorM;
      const spdErr = debug.vTargetMps - frame.speedMps;
      this.sumSqSpeedErr += spdErr * spdErr;
      this.sampleCountRun += 1;

      this.recentDriveTrace.push({
        receivedAtMs: now,
        s: debug.s,
        vMps: frame.speedMps,
        ey: debug.lateralErrorM,
        rawEy: debug.rawLateralErrorM ?? debug.lateralErrorM,
        epDeg: this.lastHeadingErrorDeg,
        curv: debug.curvature,
        brakeCmd: debug.brakeCmd,
        brakeRaw: frame.brakeRaw,
      });
      if (this.recentDriveTrace.length > RECENT_DRIVE_TRACE_MAX_FRAMES) {
        this.recentDriveTrace.shift();
      }

      const turnDir =
        Math.abs(debug.curvature) > 0.0018 ? Math.sign(debug.curvature) : 0;
      const outwardErrM = turnDir !== 0 ? -turnDir * debug.lateralErrorM : 0;
      const outwardRateMps =
        turnDir !== 0
          ? -turnDir * frame.speedMps * Math.sin(debug.headingErrorRad)
          : 0;
      const isSteerSatDrift =
        turnDir !== 0 &&
        Math.abs(debug.steerCmd) >= 0.95 &&
        outwardErrM > 0.25 &&
        outwardRateMps > 0.35;

      if (
        this.throttleCutSinceMs === null &&
        this.autoDriveTakeoverSinceMs === null &&
        (absLat > 1.4 || isSteerSatDrift)
      ) {
        if (this.troubleStartProgressM === null) {
          this.troubleStartProgressM = debug.s;
          this.troublePeakLatM = debug.lateralErrorM;
          this.troubleCurvature = debug.curvature;
        } else if (
          this.troublePeakLatM === null ||
          absLat > Math.abs(this.troublePeakLatM)
        ) {
          this.troublePeakLatM = debug.lateralErrorM;
          if (Math.abs(debug.curvature) > 0.0018) {
            this.troubleCurvature = debug.curvature;
          }
        }
        this.troubleRecoveredSinceM = null;
      } else if (
        absLat < 0.85 &&
        !isSteerSatDrift &&
        this.troubleStartProgressM !== null
      ) {
        if (this.troubleRecoveredSinceM === null) {
          this.troubleRecoveredSinceM = debug.s;
        } else if (debug.s - this.troubleRecoveredSinceM > 30) {
          this.troubleStartProgressM = null;
          this.troubleRecoveredSinceM = null;
          this.troublePeakLatM = null;
          this.troubleCurvature = null;
        }
      }
    }

    // 10Hz compact trace log
    if (now - this.lastTraceLogAtMs >= TRACE_LOG_INTERVAL_MS) {
      this.lastTraceLogAtMs = now;
      this.logger.trace("drive", {
        s: Number(debug.s.toFixed(1)),
        v: Number((frame.speedMps * 3.6).toFixed(1)),
        vRef: Number((debug.vRefMps * 3.6).toFixed(1)),
        vTgt: Number((debug.vTargetMps * 3.6).toFixed(1)),
        ey: Number(debug.lateralErrorM.toFixed(2)),
        ep: Number(this.lastHeadingErrorDeg.toFixed(1)),
        curv: Number(debug.curvature.toFixed(4)),
        wRot:
          debug.wheelRotation !== undefined
            ? Number(debug.wheelRotation.toFixed(3))
            : null,
        wTgt:
          debug.targetWheelRad !== undefined
            ? Number(debug.targetWheelRad.toFixed(3))
            : null,
        wRate:
          debug.wheelRate !== undefined
            ? Number(debug.wheelRate.toFixed(2))
            : null,
        yaw: Number(debug.yawRate.toFixed(3)),
        slipDeg:
          debug.bodySlipDeg !== undefined
            ? Number(debug.bodySlipDeg.toFixed(1))
            : null,
        g: frame.currentGear,
        rpm: Math.round(frame.rpm),
        slipR: Number(frame.wheelSlipRear.toFixed(3)),
        st: Number(debug.steerCmd.toFixed(3)),
        r2: output.r2State,
        l2: output.l2State,
        tRaw: frame.throttleRaw,
        bRaw: frame.brakeRaw,
        sh: debug.shiftAction,
        grd: debug.guardFlags,
        f: formatFlagsHex(frame.flags.raw),
      });
    }

    const progressRatio = totalLen > 0 ? this.maxProgressM / totalLen : 0;

    // Exact finish-line cut detection (handles demos that keep recording post-finish coasting)
    const finishPedalCut =
      debug.s >= effFinishS - 18 &&
      progressRatio >= 0.78 &&
      ((this.lastCmdThrottle > 0.3 && frame.throttleRaw < 10) ||
        (this.lastCmdBrake > 0.3 && frame.brakeRaw < 10));

    let crossedFinishByCut = false;
    let finishCutTimestampMs = now;
    if (finishPedalCut) {
      if (this.finishCutSinceMs === null) {
        this.finishCutSinceMs = now;
      }
      if (now - this.finishCutSinceMs >= FINISH_CUT_SUSTAIN_MS) {
        crossedFinishByCut = true;
        finishCutTimestampMs = this.finishCutSinceMs;
      }
    } else {
      this.finishCutSinceMs = null;
    }

    // Finish detection
    const lapTimeUpdated =
      frame.lastLapTimeMs > 0 && frame.lastLapTimeMs !== this.prevLastLapTimeMs;
    const crossedEffFinishLine =
      effFinishS < totalLen - 10 &&
      progressRatio >= 0.78 &&
      debug.s >= effFinishS + 2.0;
    if (!crossedFinishByCut && crossedEffFinishLine) {
      const overshootSec =
        frame.speedMps > 1.0
          ? Math.max(0, Math.min(0.5, (debug.s - effFinishS) / frame.speedMps))
          : 0;
      finishCutTimestampMs = now - overshootSec * 1000;
    }
    const crossedFinish =
      crossedFinishByCut ||
      crossedEffFinishLine ||
      (progressRatio >= 0.7 && debug.s >= totalLen - 12);

    if (crossedFinish || (lapTimeUpdated && progressRatio >= 0.6)) {
      const elapsedSec = this.attemptTimerStarted
        ? (finishCutTimestampMs - this.attemptStartMs) / 1000
        : null;
      const gt7LapSec =
        lapTimeUpdated && frame.lastLapTimeMs > 1000
          ? frame.lastLapTimeMs / 1000
          : null;
      const finalLapSec = gt7LapSec ?? elapsedSec;
      const isGold =
        finalLapSec !== null && finalLapSec <= this.config.goldTargetSec;
      this.finalizeAttempt(
        isGold ? "GOLD" : "COMPLETED",
        finalLapSec,
        gt7LapSec !== null
          ? "Lap completed (GT7 lap timer)"
          : crossedFinishByCut
          ? `Lap completed (finish pedal cut at s=${debug.s.toFixed(1)}m)`
          : crossedEffFinishLine
          ? `Lap completed (effective finish gate s=${effFinishS.toFixed(1)}m)`
          : "Lap completed (monotonic timer)"
      );
      return;
    }

    // Fail detection: sustained off-track
    if (absLat > this.config.maxOffTrackM && this.phase === "driving") {
      if (this.offTrackSinceMs === null) {
        this.offTrackSinceMs = now;
      } else if (now - this.offTrackSinceMs >= OFFTRACK_SUSTAIN_MS) {
        this.finalizeAttempt(
          "FAILED_OFFTRACK",
          null,
          `Off-track |e_y|=${absLat.toFixed(2)}m > ${this.config.maxOffTrackM}m`
        );
        return;
      }
    } else {
      this.offTrackSinceMs = null;
    }

    // Fail detection: stuck / stopped mid-track
    if (
      this.maxProgressM > 15 &&
      frame.speedMps < 1.2 &&
      this.phase === "driving"
    ) {
      if (this.stuckSinceMs === null) {
        this.stuckSinceMs = now;
      } else if (now - this.stuckSinceMs >= STUCK_SUSTAIN_MS) {
        this.finalizeAttempt(
          "FAILED_STUCK",
          null,
          `Stuck at s=${debug.s.toFixed(1)}m (speed < 1.2 m/s)`
        );
        return;
      }
    } else {
      this.stuckSinceMs = null;
    }

    // Fail detection: GT7 cuts player throttle on license fail while keeping inRace=true
    if (
      this.throttleCutSinceMs !== null &&
      now - this.throttleCutSinceMs >= THROTTLE_CUT_SUSTAIN_MS
    ) {
      this.finalizeAttempt(
        "FAILED_GAME_FLAG",
        null,
        `GT7 cut player throttle (likely off-track/license fail) at s=${debug.s.toFixed(1)}m`
      );
      return;
    }

    const takeoverReason =
      this.aiBrakeOverrideSinceMs !== null &&
      now - this.aiBrakeOverrideSinceMs >= AI_BRAKE_OVERRIDE_SUSTAIN_MS
        ? "ai_brake"
        : this.aiThrHighOverrideSinceMs !== null &&
          now - this.aiThrHighOverrideSinceMs >= AI_THR_HIGH_OVERRIDE_SUSTAIN_MS
        ? "ai_thr_high"
        : this.aiThrLowOverrideSinceMs !== null &&
          now - this.aiThrLowOverrideSinceMs >= AI_THR_LOW_OVERRIDE_SUSTAIN_MS
        ? "ai_thr_low"
        : this.aiSteerIgnoredSinceMs !== null &&
          now - this.aiSteerIgnoredSinceMs >= AI_STEER_IGNORED_SUSTAIN_MS
        ? "ai_steer_ignored"
        : null;
    if (takeoverReason !== null) {
      this.autoDriveTakeoverReason = takeoverReason;
      this.finalizeAttempt(
        "FAILED_GAME_FLAG",
        null,
        `GT7 auto-drive takeover [${takeoverReason}] (v=${(frame.speedMps * 3.6).toFixed(1)} vs vTgt=${(debug.vTargetMps * 3.6).toFixed(1)}, tRaw=${frame.throttleRaw}, bRaw=${frame.brakeRaw}) at s=${debug.s.toFixed(1)}m`
      );
      return;
    }

    // Fail detection: game paused / left race mid-run
    const beforeFinishFailZone =
      progressRatio < 0.85 ||
      (effFinishS > 300 &&
        this.maxProgressM < effFinishS - 120 &&
        debug.s < effFinishS - 120);
    if (
      this.maxProgressM > 15 &&
      beforeFinishFailZone &&
      (!frame.flags.inRace || frame.flags.paused)
    ) {
      this.finalizeAttempt(
        "FAILED_GAME_FLAG",
        null,
        `Race flag dropped/paused (${formatFlagsHex(frame.flags.raw)}) at s=${debug.s.toFixed(1)}m`
      );
    }
  }

  private finalizeAttempt(
    outcome: AttemptOutcome,
    lapTimeSec: number | null,
    note: string
  ) {
    this.releaseController();
    if (!this.activeProfile || !this.optimizer || !this.controller) {
      return;
    }

    const totalLen = this.activeProfile.totalLengthM;
    const progressRatio = totalLen > 0 ? Math.min(1, this.maxProgressM / totalLen) : 0;
    const rmsLat =
      this.sampleCountRun > 0
        ? Math.sqrt(this.sumSqLatErr / this.sampleCountRun)
        : 0;
    const rmsSpeed =
      this.sampleCountRun > 0
        ? Math.sqrt(this.sumSqSpeedErr / this.sampleCountRun)
        : 0;
    const isFailure =
      outcome === "FAILED_OFFTRACK" ||
      outcome === "FAILED_STUCK" ||
      outcome === "FAILED_GAME_FLAG";
    const refCrashS = this.preCutProgressM ?? this.lastProgressM;
    let wallBounce: {
      impactS: number;
      bounceDir: number;
      isOutsideWall: boolean;
      preEy: number;
      preCurv: number;
      dvKmh: number;
      depDeg: number;
      washoutS?: number;
    } | null = null;
    if (isFailure && this.recentDriveTrace.length >= 7) {
      const trace = this.recentDriveTrace;
      const refEndMs = trace[trace.length - 1].receivedAtMs;
      for (let i = 6; i < trace.length; i += 1) {
        const cur = trace[i];
        const prev = trace[i - 6];
        if (refEndMs - cur.receivedAtMs > 6500) continue;
        if (refCrashS - prev.s > 220) continue;
        const vDropMps = prev.vMps - cur.vMps;
        let depDeg = cur.epDeg - prev.epDeg;
        while (depDeg > 180) depDeg -= 360;
        while (depDeg < -180) depDeg += 360;
        // Uncommanded sudden speed drop + sharp heading bounce = concrete wall impact.
        // Note: do NOT require cur.brakeRaw < 20 because GT7's fail handler applies
        // auto-brake (bRaw=42..127) on the impact frame while our brakeCmd is 0.
        const uncommanded =
          prev.brakeCmd < 0.08 && cur.brakeCmd < 0.08 && prev.brakeRaw < 20;
        if (uncommanded && vDropMps >= 0.65 && Math.abs(depDeg) >= 1.6) {
          const bounceDir = Math.sign(depDeg); // +1 bounced LEFT off RIGHT wall -> nudge LEFT (+)
          const isOutsideWall =
            Math.abs(prev.curv) > 0.0012 ? bounceDir * prev.curv > 0 : false;
          const isSevereCrash = vDropMps >= 4.0 && Math.abs(depDeg) >= 4.0;
          if (wallBounce === null) {
            wallBounce = {
              impactS: prev.s,
              bounceDir,
              isOutsideWall,
              preEy: prev.ey,
              preCurv: prev.curv,
              dvKmh: Number(((cur.vMps - prev.vMps) * 3.6).toFixed(1)),
              depDeg: Number(depDeg.toFixed(1)),
            };
            if (isSevereCrash) break;
          } else {
            const prevSevere =
              Math.abs(wallBounce.dvKmh) >= 4.0 * 3.6 &&
              Math.abs(wallBounce.depDeg) >= 4.0;
            const prevIdxTime =
              prevSevere ? Infinity : refEndMs - cur.receivedAtMs;
            if (!prevSevere && isSevereCrash && prevIdxTime <= 6500) {
              wallBounce = {
                impactS: prev.s,
                bounceDir,
                isOutsideWall,
                preEy: prev.ey,
                preCurv: prev.curv,
                dvKmh: Number(((cur.vMps - prev.vMps) * 3.6).toFixed(1)),
                depDeg: Number(depDeg.toFixed(1)),
              };
              break;
            }
          }
        }
      }

      // S-bend washout reclassification: when a car washes wide off an earlier
      // opposite-sign corner and strikes the wall just past the inflection point,
      // attribute the crash back to the peak curvature of the washed-out corner.
      if (
        wallBounce !== null &&
        !wallBounce.isOutsideWall &&
        Math.abs(wallBounce.preEy) > 1.8 &&
        wallBounce.preEy * wallBounce.bounceDir < -1.5
      ) {
        let washout: { s: number; curv: number } | null = null;
        for (let k = trace.length - 1; k >= 0; k -= 1) {
          const entry = trace[k];
          const ds = wallBounce.impactS - entry.s;
          if (ds < 6) continue;
          if (ds > 70) break;
          if (
            entry.ey * wallBounce.bounceDir < -0.9 &&
            entry.curv * wallBounce.bounceDir > 0.0035
          ) {
            if (
              !washout ||
              entry.curv * wallBounce.bounceDir >
                washout.curv * wallBounce.bounceDir
            ) {
              washout = { s: entry.s, curv: entry.curv };
            }
          }
        }
        if (washout) {
          wallBounce.isOutsideWall = true;
          wallBounce.preCurv = washout.curv;
          wallBounce.washoutS = washout.s;
        }
      }
    }

    const troubleIsRecent =
      this.troubleStartProgressM !== null &&
      refCrashS - this.troubleStartProgressM <= 220;
    const crashProgressM = wallBounce
      ? wallBounce.washoutS ?? wallBounce.impactS
      : troubleIsRecent
      ? this.troubleStartProgressM!
      : Math.max(this.troubleStartProgressM ?? refCrashS, refCrashS - 110);
    const failSegIdx = isFailure
      ? this.optimizer.getSegmentIndex(crashProgressM)
      : null;

    let failLateralNudgeM = 0;
    let failIsOutsideWall = false;
    let failCrashCurv = 0;
    if (isFailure) {
      if (wallBounce) {
        failCrashCurv = wallBounce.preCurv;
        failIsOutsideWall = wallBounce.isOutsideWall;
        failLateralNudgeM =
          wallBounce.bounceDir * (wallBounce.isOutsideWall ? 0.40 : 0.35);
      } else {
        const crashLat =
          (troubleIsRecent ? this.troublePeakLatM : null) ??
          this.preCutLateralErrorM ??
          this.lastLateralErrorM;
        const crashCurv =
          (troubleIsRecent ? this.troubleCurvature : null) ??
          this.preCutCurvature ??
          this.lastCurvature;
        failCrashCurv = crashCurv;
        if (
          Math.abs(crashCurv) > 0.0025 &&
          Math.abs(crashLat) > 0.45 &&
          crashLat * crashCurv > 0
        ) {
          // Hit inside wall/curb: nudge outward away from inside wall
          failLateralNudgeM = -Math.sign(crashCurv) * 0.35;
        } else if (
          Math.abs(crashCurv) > 0.0010 &&
          Math.abs(crashLat) > 0.50 &&
          crashLat * crashCurv < 0
        ) {
          // Hit outside wall (including low-curvature corner exits like S-1 s=1197m):
          // nudge inward + slow entry
          failLateralNudgeM = Math.sign(crashCurv) * 0.40;
          failIsOutsideWall = true;
        }
      }
    }

    let insideCurbClip: { clipS: number; peakInsideRawEy: number } | null = null;
    if (
      isFailure &&
      failIsOutsideWall &&
      Math.abs(failCrashCurv) > 0.0025 &&
      this.recentDriveTrace.length >= 6
    ) {
      const turnDir = Math.sign(failCrashCurv);
      for (let k = this.recentDriveTrace.length - 1; k >= 0; k -= 1) {
        const entry = this.recentDriveTrace[k];
        const ds = crashProgressM - entry.s;
        if (ds < 5) continue;
        if (ds > 120) break;
        const insideRawEy = entry.rawEy * turnDir;
        if (insideRawEy > 0.85 && entry.curv * turnDir > 0.0035) {
          if (!insideCurbClip || insideRawEy > insideCurbClip.peakInsideRawEy) {
            insideCurbClip = {
              clipS: Number(entry.s.toFixed(1)),
              peakInsideRawEy: Number(insideRawEy.toFixed(2)),
            };
          }
        }
      }
      if (insideCurbClip) {
        // Outside washout was launched by clipping an inside apex curb:
        // nudge OUTWARD away from the curb instead of spiraling deeper onto it.
        failLateralNudgeM = -turnDir * 0.35;
        failIsOutsideWall = false;
      }
    }

    if (lapTimeSec !== null) {
      this.lastLapTimeSec = Number(lapTimeSec.toFixed(3));
    }

    const profileForMask = this.activeProfile;
    const isSegmentLatAllowed =
      Math.abs(failLateralNudgeM) > 0.05 && Math.abs(failCrashCurv) > 0.0012
        ? (segIdx: number): boolean => {
            const dir = Math.sign(failCrashCurv);
            let minSigned = Infinity;
            let maxSigned = -Infinity;
            for (const frac of [0.15, 0.5, 0.85]) {
              const s = segIdx * SEGMENT_LENGTH_M + frac * SEGMENT_LENGTH_M;
              if (s < 0 || s > profileForMask.totalLengthM) continue;
              const sc = sampleAtS(profileForMask, s).curvature * dir;
              if (sc < minSigned) minSigned = sc;
              if (sc > maxSigned) maxSigned = sc;
            }
            if (minSigned < -0.0035) return false;
            if (!failIsOutsideWall && maxSigned < 0.0008) return false;
            return true;
          }
        : undefined;

    const summary = this.optimizer.recordAttemptAndPrepareNext(
      {
        timestamp: new Date().toISOString(),
        outcome,
        lapTimeSec: lapTimeSec !== null ? Number(lapTimeSec.toFixed(3)) : null,
        goldTargetSec: this.config.goldTargetSec,
        maxProgressM: Number(this.maxProgressM.toFixed(1)),
        progressRatio: Number(progressRatio.toFixed(4)),
        maxAbsLateralErrorM: Number(this.maxAbsLateralErrorM.toFixed(2)),
        rmsLateralErrorM: Number(rmsLat.toFixed(2)),
        rmsSpeedErrorMps: Number(rmsSpeed.toFixed(2)),
        failSegmentIndex: failSegIdx,
        note,
      },
      { failLateralNudgeM, failIsOutsideWall, isSegmentLatAllowed }
    );

    this.bestLapTimeSec = this.optimizer.bestLapTimeSec;
    saveOptimizerCheckpoint(this.modelsDir, this.optimizer);

    const nextCandidate = this.optimizer.getActiveCandidate();
    this.controller.setPolicy(nextCandidate.segments, nextCandidate.mlp);

    this.logger.info(
      "attempt",
      `Attempt #${summary.attempt}: ${summary.outcome}`,
      failLateralNudgeM !== 0 || wallBounce !== null || insideCurbClip !== null
        ? {
            ...summary,
            ...(failLateralNudgeM !== 0
              ? { failLateralNudgeM, failIsOutsideWall }
              : {}),
            ...(wallBounce ? { wallBounce } : {}),
            ...(insideCurbClip ? { insideCurbClip } : {}),
          }
        : summary
    );

    if (outcome === "GOLD") {
      this.phase = "gold_achieved";
      this.mode = "idle";
      this.logger.info(
        "auto-gold",
        `GOLD ACHIEVED! Lap=${summary.lapTimeSec}s <= Target=${summary.goldTargetSec}s`
      );
      this.pushStatus(true);
      return;
    }

    if (outcome === "ABORTED_HUMAN" || outcome === "ABORTED_USER") {
      return;
    }

    this.phase = outcome === "COMPLETED" ? "finished" : "failed";
    this.pushStatus(true);

    if (this.config.autoRetry) {
      this.scheduleAutoRetry(outcome);
    }
  }

  private sendRetrySequence(
    strategy: "paused_on_retry" | "options_retry" | "finish_retry",
    settleDelayMs: number
  ) {
    this.clearRetryTimers();

    const frame = this.lastFrame;
    this.logger.info("retry", `Starting retry sequence: ${strategy}`, {
      settleDelayMs,
      flagsHex: frame ? formatFlagsHex(frame.flags.raw) : "none",
      inRace: frame?.flags.inRace ?? null,
      paused: frame?.flags.paused ?? null,
      loading: frame?.flags.loading ?? null,
      speedKmh: frame ? Number((frame.speedMps * 3.6).toFixed(1)) : null,
      pauseRetryDpadRightCount: this.config.pauseRetryDpadRightCount,
      finishRetryDpadOffset: this.config.finishRetryDpadOffset,
    });

    const pulseButton = (label: string, mask: number, holdMs = 120) => {
      this.logger.info("retry", `Sending button pulse: ${label}`, {
        flagsHex: this.lastFrame ? formatFlagsHex(this.lastFrame.flags.raw) : "none",
      });
      const down = neutralControllerOutput();
      down.buttons = mask;
      this.sendController(down);
      const upTimer = setTimeout(() => {
        if (this.mode !== "auto_gold") return;
        this.sendController(neutralControllerOutput());
      }, holdMs);
      this.retryTimers.push(upTimer);
    };

    const schedule = (delayMs: number, fn: () => void) => {
      const timer = setTimeout(() => {
        if (this.mode !== "auto_gold") return;
        fn();
      }, delayMs);
      this.retryTimers.push(timer);
    };

    const enterWaitingReset = () => {
      this.releaseController();
      this.resetRunMetrics();
      this.resetRequestedAtMs = performance.now();
      this.resetSawLoading = false;
      this.prevResetPosX = this.lastFrame?.posX ?? null;
      this.prevResetPosZ = this.lastFrame?.posZ ?? null;
      this.lastCountdownDiagAtMs = 0;
      this.phase = "waiting_reset";
      this.startResetWatchdog();
      this.pushStatus(true);
    };

    if (strategy === "paused_on_retry") {
      if (this.udpClient.getStats().connected && frame && !frame.flags.paused) {
        this.logger.warn(
          "retry",
          "paused_on_retry selected, but telemetry flags.paused is false. Proceeding with CROSS press so real-PS5 log can verify GT7 pause flag behavior.",
          { flagsHex: formatFlagsHex(frame.flags.raw) }
        );
      }
      schedule(settleDelayMs, () => pulseButton("CROSS (confirm Retry)", GT7_BUTTONS.CROSS));
      schedule(settleDelayMs + 250, enterWaitingReset);
      return;
    }

    if (strategy === "options_retry") {
      let cursorMs = settleDelayMs;
      const alreadyPaused = Boolean(frame?.flags.paused);

      const continuePauseMenuRetry = (startMs: number) => {
        let nextMs = startMs;
        const rightCount = Math.max(
          0,
          Math.min(4, Math.round(Number(this.config.pauseRetryDpadRightCount ?? 1)))
        );
        for (let i = 0; i < rightCount; i += 1) {
          nextMs += 280;
          schedule(nextMs, () =>
            pulseButton(`DPAD_RIGHT #${i + 1}`, GT7_BUTTONS.DPAD_RIGHT)
          );
        }
        nextMs += 280;
        schedule(nextMs, () => pulseButton("CROSS (confirm Retry)", GT7_BUTTONS.CROSS));
        schedule(nextMs + 250, enterWaitingReset);
      };

      if (!alreadyPaused) {
        schedule(cursorMs, () => pulseButton("OPTIONS (open pause menu)", GT7_BUTTONS.OPTIONS));
        cursorMs += 600;
        schedule(cursorMs, () => {
          const pausedNow = Boolean(this.lastFrame?.flags.paused);
          this.logger.info("retry", "Post-OPTIONS pause state check", {
            paused: pausedNow,
            flagsHex: this.lastFrame ? formatFlagsHex(this.lastFrame.flags.raw) : "none",
          });
          if (pausedNow) {
            continuePauseMenuRetry(0);
          } else {
            this.logger.warn(
              "retry",
              "OPTIONS did not pause (likely already on GT7 FAILED/Result screen) — switching to reactive telemetry retry loop"
            );
            this.startReactiveRetryLoop("FAILED_GAME_FLAG");
          }
        });
      } else {
        this.logger.info("retry", "Already paused per telemetry — skipping OPTIONS pulse");
        continuePauseMenuRetry(cursorMs);
      }
      return;
    }

    // finish_retry
    let cursorMs = settleDelayMs;
    const offset = Math.max(
      -4,
      Math.min(4, Math.round(Number(this.config.finishRetryDpadOffset ?? 0)))
    );
    const offsetDirMask = offset < 0 ? GT7_BUTTONS.DPAD_LEFT : GT7_BUTTONS.DPAD_RIGHT;
    const offsetLabel = offset < 0 ? "DPAD_LEFT" : "DPAD_RIGHT";
    const offsetCount = Math.abs(offset);
    for (let i = 0; i < offsetCount; i += 1) {
      schedule(cursorMs, () =>
        pulseButton(`${offsetLabel} #${i + 1}`, offsetDirMask)
      );
      cursorMs += 280;
    }
    schedule(cursorMs, () => pulseButton("CROSS #1", GT7_BUTTONS.CROSS));
    cursorMs += 750;
    schedule(cursorMs, () => pulseButton("CROSS #2", GT7_BUTTONS.CROSS));
    schedule(cursorMs + 250, enterWaitingReset);
  }

  private enterWaitingResetFromReactiveRetry() {
    this.clearRetryTimers();
    this.releaseController();
    this.resetRunMetrics();
    this.resetRequestedAtMs = performance.now();
    this.resetSawLoading = true;
    this.prevResetPosX = this.lastFrame?.posX ?? null;
    this.prevResetPosZ = this.lastFrame?.posZ ?? null;
    this.lastCountdownDiagAtMs = 0;
    this.phase = "waiting_reset";
    this.startResetWatchdog();
    this.pushStatus(true);
  }

  private startReactiveRetryLoop(outcome: AttemptOutcome) {
    this.clearRetryTimers();
    this.phase = "retrying";
    this.reactiveRetryOutcome = outcome;
    this.reactiveRetryStartedAtMs = performance.now();
    this.reactiveRetryLastPulseAtMs = 0;
    this.reactiveRetryEnteredMenuAtMs = null;
    this.reactiveRetryPulseCount = 0;
    this.startResetWatchdog();

    this.logger.info("retry", "Starting reactive telemetry-driven retry loop", {
      outcome,
      flagsHex: this.lastFrame ? formatFlagsHex(this.lastFrame.flags.raw) : "none",
      maxPulses: REACTIVE_RETRY_MAX_PULSES,
    });

    const pulseMask = (label: string, mask: number, holdMs = 120) => {
      this.reactiveRetryPulseCount += 1;
      this.reactiveRetryLastPulseAtMs = performance.now();
      this.logger.info(
        "retry",
        `[reactive #${this.reactiveRetryPulseCount}] Sending ${label}`,
        {
          flagsHex: this.lastFrame ? formatFlagsHex(this.lastFrame.flags.raw) : "none",
          inRace: this.lastFrame?.flags.inRace ?? null,
          loading: this.lastFrame?.flags.loading ?? null,
        }
      );
      const down = neutralControllerOutput();
      down.buttons = mask;
      this.sendController(down);
      const upTimer = setTimeout(() => {
        if (this.mode !== "auto_gold") return;
        this.sendController(neutralControllerOutput());
      }, holdMs);
      this.retryTimers.push(upTimer);
    };

    const pulseLeftThenCross = () => {
      this.reactiveRetryPulseCount += 1;
      this.reactiveRetryLastPulseAtMs = performance.now();
      this.logger.info(
        "retry",
        `[reactive #${this.reactiveRetryPulseCount}] Sending DPAD_LEFT -> CROSS (guarantee Retry / skip NPC)`,
        {
          flagsHex: this.lastFrame ? formatFlagsHex(this.lastFrame.flags.raw) : "none",
        }
      );
      const leftDown = neutralControllerOutput();
      leftDown.buttons = GT7_BUTTONS.DPAD_LEFT;
      this.sendController(leftDown);
      const t1 = setTimeout(() => {
        if (this.mode !== "auto_gold") return;
        this.sendController(neutralControllerOutput());
      }, 100);
      const t2 = setTimeout(() => {
        if (this.mode !== "auto_gold") return;
        const crossDown = neutralControllerOutput();
        crossDown.buttons = GT7_BUTTONS.CROSS;
        this.sendController(crossDown);
      }, 220);
      const t3 = setTimeout(() => {
        if (this.mode !== "auto_gold") return;
        this.sendController(neutralControllerOutput());
      }, 340);
      this.retryTimers.push(t1, t2, t3);
    };

    this.reactiveRetryInterval = setInterval(() => {
      if (this.mode !== "auto_gold" || this.phase !== "retrying") {
        if (this.reactiveRetryInterval) {
          clearInterval(this.reactiveRetryInterval);
          this.reactiveRetryInterval = null;
        }
        return;
      }

      const frame = this.lastFrame;
      if (!frame) return;
      const now = performance.now();

      // 1. Live GT7 reload transition (0x000D) -> stop pressing buttons immediately!
      if (frame.flags.inRace && frame.flags.loading) {
        this.logger.info(
          "retry",
          "Observed inRace+loading (0x000D) — entering waiting_reset",
          { flagsHex: formatFlagsHex(frame.flags.raw) }
        );
        this.enterWaitingResetFromReactiveRetry();
        return;
      }

      if (this.reactiveRetryPulseCount >= REACTIVE_RETRY_MAX_PULSES) {
        const msg = `Reactive retry reached max pulses (${REACTIVE_RETRY_MAX_PULSES}) without entering track reload (flags=${formatFlagsHex(frame.flags.raw)}). Stopping safely.`;
        this.lastError = msg;
        this.logger.error("watchdog", msg);
        this.stopAutoGold("ABORTED_USER");
        return;
      }

      const sinceStart = now - this.reactiveRetryStartedAtMs;
      const sinceLastPulse =
        this.reactiveRetryLastPulseAtMs > 0
          ? now - this.reactiveRetryLastPulseAtMs
          : Infinity;

      // 2. Post-Race Replay OR Pre-Race Menu (0x0008: inRace=false, loading=false)
      if (!frame.flags.inRace && !frame.flags.loading) {
        if (this.reactiveRetryEnteredMenuAtMs === null) {
          this.reactiveRetryEnteredMenuAtMs = now;
        }
        const inMenuMs = now - this.reactiveRetryEnteredMenuAtMs;
        if (inMenuMs >= 1400 && sinceLastPulse >= 1700) {
          pulseMask("CROSS (skip replay / click Start)", GT7_BUTTONS.CROSS);
        }
        return;
      }
      this.reactiveRetryEnteredMenuAtMs = null;

      // 3. In-race overlay (0x0009: Finish Banner or Fail Menu with/without NPC)
      if (frame.flags.inRace && !frame.flags.paused && !frame.flags.loading) {
        if (this.reactiveRetryOutcome === "COMPLETED") {
          if (sinceStart >= 2200 && sinceLastPulse >= 1600) {
            pulseMask("CROSS (advance finish result)", GT7_BUTTONS.CROSS);
          }
        } else {
          if (sinceStart >= 1400 && sinceLastPulse >= 1200) {
            pulseLeftThenCross();
          }
        }
      }
    }, REACTIVE_RETRY_TICK_MS);
  }

  private scheduleAutoRetry(outcome: AttemptOutcome) {
    this.clearRetryTimers();
    this.phase = "retrying";

    if (
      this.config.retryPreset === "options_retry" ||
      (this.config.retryPreset === "auto" &&
        (outcome === "FAILED_OFFTRACK" || outcome === "FAILED_STUCK") &&
        Boolean(this.lastFrame?.flags.inRace && !this.lastFrame?.flags.paused))
    ) {
      this.logger.info("retry", "Scheduling options_retry after attempt", {
        preset: this.config.retryPreset,
        outcome,
      });
      this.sendRetrySequence("options_retry", 600);
      return;
    }

    if (this.config.retryPreset === "cross_retry") {
      this.logger.info("retry", "Scheduling legacy finish_retry after attempt", {
        preset: this.config.retryPreset,
        outcome,
      });
      this.sendRetrySequence("finish_retry", RETRY_SETTLE_DELAY_MS);
      return;
    }

    this.startReactiveRetryLoop(outcome);
  }

  getStatus(): AutopilotStatusSnapshot {
    const udpStats = this.udpClient.getStats();
    const rec = this.demoRecorder.getProgress();
    const frame = this.lastFrame;

    return {
      mode: this.mode,
      phase: this.phase,
      telemetryConnected: udpStats.connected,
      packetHz: udpStats.packetHz,
      packetFormat: udpStats.packetFormat,
      heartbeatMode: udpStats.activeHeartbeat,
      ps5Host: udpStats.ps5Host || this.config.ps5Host || StreamSessionManager.getCurrentStreamHost(),
      activeProfileId: this.activeProfile?.id ?? null,
      activeProfileName: this.activeProfile?.name ?? null,
      carCode: frame?.carCode ?? this.activeProfile?.carCode ?? 0,
      speedKmh: frame ? Number((frame.speedMps * 3.6).toFixed(1)) : 0,
      rpm: frame ? Math.round(frame.rpm) : 0,
      gear: frame?.currentGear ?? 0,
      progressM: Number(this.lastProgressM.toFixed(1)),
      totalLengthM: this.activeProfile?.totalLengthM ?? 0,
      lateralErrorM: Number(this.lastLateralErrorM.toFixed(2)),
      headingErrorDeg: Number(this.lastHeadingErrorDeg.toFixed(1)),
      vRefKmh: Number(this.lastVRefKmh.toFixed(1)),
      cmdSteer: Number(this.lastCmdSteer.toFixed(3)),
      cmdThrottle: Number(this.lastCmdThrottle.toFixed(2)),
      cmdBrake: Number(this.lastCmdBrake.toFixed(2)),
      measuredLatencyMs: this.measuredLatencyMs,
      latencyJitterMs: this.latencyJitterMs,
      attemptCount: this.optimizer?.history.length ?? 0,
      bestLapTimeSec: this.bestLapTimeSec,
      lastLapTimeSec: this.lastLapTimeSec,
      goldTargetSec: this.config.goldTargetSec,
      recordingPoints: rec.pointCount,
      recordingDistanceM: Number(rec.distanceM.toFixed(1)),
      recordingDurationSec: Number(rec.durationSec.toFixed(1)),
      recordingAutoLoopDetected: rec.autoLoopDetected,
      flagsHex: frame ? formatFlagsHex(frame.flags.raw) : "----",
      steeringSignWarning: this.steeringSignWarning,
      humanOverrideTriggered: this.humanOverrideTriggered,
      lastError: this.lastError,
      optimizerGeneration: this.optimizer?.generation ?? 0,
      config: { ...this.config },
      logFilePath: this.logger.getLogFilePath(),
      recentLogs: this.logger.getRecentLines().slice(-80),
    };
  }

  private pushStatus(force: boolean) {
    const now = performance.now();
    if (!force && now - this.lastStatusPushAtMs < STATUS_PUSH_INTERVAL_MS - 5) {
      return;
    }
    this.lastStatusPushAtMs = now;

    const webContents = this.application?._mainWindow?.webContents;
    if (!webContents || webContents.isDestroyed()) {
      return;
    }

    try {
      webContents.send("gt7-autopilot-status", this.getStatus());
    } catch {
      // ignore closed window
    }
  }

  getLogsDir(): string {
    return this.logger.getLogsDir();
  }

  exportDiagnosticBundle(targetPath: string) {
    let logContent = "";
    try {
      logContent = readFileSync(this.logger.getLogFilePath(), "utf8");
    } catch {
      logContent = this.logger.getRecentLines().join("\n");
    }

    const bundle = {
      exportedAt: new Date().toISOString(),
      status: this.getStatus(),
      activeProfileMeta: this.activeProfile
        ? {
            id: this.activeProfile.id,
            name: this.activeProfile.name,
            carCode: this.activeProfile.carCode,
            totalLengthM: this.activeProfile.totalLengthM,
            demoDurationMs: this.activeProfile.demoDurationMs,
            pointCount: this.activeProfile.pointCount,
            isStandingStart: this.activeProfile.isStandingStart,
            estimatedShiftRpm: this.activeProfile.estimatedShiftRpm,
            packetFormat: this.activeProfile.packetFormat,
            hasSteeringField: this.activeProfile.hasSteeringField,
            steeringSignCorrelation: this.activeProfile.steeringSignCorrelation,
          }
        : null,
      optimizerHistory: this.optimizer?.history ?? [],
      logFilePath: this.logger.getLogFilePath(),
      logContent,
    };

    writeFileSync(targetPath, JSON.stringify(bundle, null, 2), "utf8");
    this.logger.info("export", "Exported diagnostic bundle", { targetPath });
    return { ok: true, filePath: targetPath };
  }

  dispose() {
    this.clearRetryTimers();
    if (this.statusInterval) {
      clearInterval(this.statusInterval);
      this.statusInterval = null;
    }
    this.releaseController();
    StreamSessionManager.setAutopilotHumanOverrideHandler(null);
    this.udpClient.stop();
    this.logger.info("service", "GT7 Autopilot service disposed");
    this.logger.close();
  }
}
