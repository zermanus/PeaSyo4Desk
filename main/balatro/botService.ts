import { app as ElectronApp } from "electron";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type Application from "../application";
import { StreamSessionManager } from "../stream/serviceManager";
import { executeControllerActions, releaseController } from "./controllerMacros";
import { BalatroSidecarClient, resolveBalatroSidecarPath } from "./sidecarClient";
import {
  DEFAULT_BOT_CONFIG,
  EMPTY_SUMMARY,
  type BotConfig,
  type BotGoalMode,
  type BotStatusSnapshot,
  type ProgressStore,
  type ProgressSummary,
  type StakeName,
} from "./types";

const TICK_INTERVAL_MS = 250;

export class BalatroBotService {
  private static instance: BalatroBotService | null = null;

  private readonly application: Application;
  private readonly baseDir: string;
  private readonly configPath: string;
  private readonly progressPath: string;
  private readonly debugFramesDir: string;
  private readonly scratchFramePath: string;
  private readonly sidecar: BalatroSidecarClient;

  private config: BotConfig = {
    ...DEFAULT_BOT_CONFIG,
    fast_reset: { ...DEFAULT_BOT_CONFIG.fast_reset },
    weights: { ...DEFAULT_BOT_CONFIG.weights },
  };
  private progress: ProgressStore | null = null;
  private summary: ProgressSummary = { ...EMPTY_SUMMARY };

  private running = false;
  private loopInFlight = false;
  private loopTimer: NodeJS.Timeout | null = null;
  private humanOverridePaused = false;
  private lastScreen = "unknown";
  private lastProfile = "pair_high_card_scaling";
  private lastTargetLabel = "";
  private lastReason = "Idle";
  private lastFrameSeq = 0;
  private framesProcessed = 0;
  private lastError: string | null = null;
  private lastSeenFrameSeq = 0;

  static getInstance(application: Application): BalatroBotService {
    if (!BalatroBotService.instance) {
      BalatroBotService.instance = new BalatroBotService(application);
    }
    return BalatroBotService.instance;
  }

  static shutdownExisting(): void {
    if (BalatroBotService.instance) {
      BalatroBotService.instance.dispose();
      BalatroBotService.instance = null;
    }
  }

  private constructor(application: Application) {
    this.application = application;
    this.baseDir = path.join(ElectronApp.getPath("userData"), "balatro-auto");
    this.configPath = path.join(this.baseDir, "config.json");
    this.progressPath = path.join(this.baseDir, "progress.json");
    this.debugFramesDir = path.join(this.baseDir, "debug-frames");
    this.scratchFramePath = path.join(this.baseDir, "latest-frame.nv12");

    for (const dir of [this.baseDir, this.debugFramesDir]) {
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
    }

    this.loadConfig();
    this.loadProgressFromDisk();

    this.sidecar = new BalatroSidecarClient((code) => {
      if (this.running) {
        this.lastError = `Balatro sidecar exited unexpectedly (code=${code})`;
        this.stop("Sidecar exited unexpectedly");
      }
    });

    StreamSessionManager.setAutopilotHumanOverrideHandler(() => {
      if (this.running) {
        this.humanOverridePaused = true;
        this.stop("Paused: human controller input detected");
      }
    });
  }

  getDataDir(): string {
    return this.baseDir;
  }

  private loadConfig(): void {
    try {
      if (existsSync(this.configPath)) {
        const raw = JSON.parse(readFileSync(this.configPath, "utf8"));
        this.config = {
          ...DEFAULT_BOT_CONFIG,
          ...raw,
          fast_reset: { ...DEFAULT_BOT_CONFIG.fast_reset, ...(raw?.fast_reset || {}) },
          weights: { ...DEFAULT_BOT_CONFIG.weights, ...(raw?.weights || {}) },
        };
      }
    } catch {
      // keep defaults
    }
  }

  private saveConfig(): void {
    try {
      writeFileSync(this.configPath, JSON.stringify(this.config, null, 2), "utf8");
    } catch {
      // ignore disk errors
    }
  }

  private loadProgressFromDisk(): void {
    try {
      if (existsSync(this.progressPath)) {
        const parsed = JSON.parse(readFileSync(this.progressPath, "utf8")) as ProgressStore;
        this.progress = parsed;
        this.recomputeSummary();
      }
    } catch {
      this.progress = null;
    }
  }

  private saveProgressToDisk(): void {
    if (!this.progress) return;
    try {
      writeFileSync(this.progressPath, JSON.stringify(this.progress, null, 2), "utf8");
    } catch {
      // ignore disk errors
    }
  }

  private recomputeSummary(): void {
    if (!this.progress) {
      this.summary = { ...EMPTY_SUMMARY };
      return;
    }
    const decks = Object.values(this.progress.decks || {});
    const challenges = Object.values(this.progress.challenges || {});
    const jokers = Object.values(this.progress.jokers || {});
    this.summary = {
      decks_gold_cleared: decks.filter((d) => d.gold_cleared).length,
      decks_total: decks.length || 15,
      challenges_cleared: challenges.filter((c) => c.cleared).length,
      challenges_total: challenges.length || 20,
      jokers_gold_stickered: jokers.filter((j) => j.gold_sticker).length,
      jokers_total: jokers.length || 150,
    };
  }

  private async ensureSidecarSynced(): Promise<void> {
    if (!this.sidecar.isRunning()) {
      await this.sidecar.start();
    }
    await this.sidecar.call("set_config", this.config);
    if (this.progress) {
      await this.sidecar.call("load_progress", this.progress);
    } else {
      const res = await this.sidecar.call("get_progress", {});
      if (res?.progress) {
        this.progress = res.progress;
        this.saveProgressToDisk();
      }
    }
    this.recomputeSummary();
  }

  getStatus(): BotStatusSnapshot {
    return {
      running: this.running,
      sidecarConnected: this.sidecar.isRunning(),
      sidecarPath: this.sidecar.getBinaryPath() || resolveBalatroSidecarPath(),
      streamMode: StreamSessionManager.getActiveMode(),
      streamActive: StreamSessionManager.isSessionActive(),
      humanOverridePaused: this.humanOverridePaused,
      lastScreen: this.lastScreen,
      lastProfile: this.lastProfile,
      lastTargetLabel: this.lastTargetLabel,
      lastReason: this.lastReason,
      lastFrameSeq: this.lastFrameSeq,
      framesProcessed: this.framesProcessed,
      lastError: this.lastError,
      config: this.config,
      summary: this.summary,
      stats: this.progress?.stats || {
        total_runs: 0,
        wins: 0,
        losses: 0,
        fast_resets: 0,
        stickers_earned: 0,
        total_elapsed_sec: 0,
      },
      dataDir: this.baseDir,
    };
  }

  async getProgress(): Promise<{ progress: ProgressStore; summary: ProgressSummary }> {
    if (!this.progress) {
      await this.ensureSidecarSynced();
    }
    return {
      progress: this.progress!,
      summary: this.summary,
    };
  }

  async updateProgress(params: {
    kind: "deck" | "challenge" | "joker";
    key: string;
    gold_cleared?: boolean;
    highest_cleared_stake?: StakeName | null;
    cleared?: boolean;
    gold_sticker?: boolean;
  }): Promise<{ progress: ProgressStore; summary: ProgressSummary }> {
    await this.ensureSidecarSynced();
    const res = await this.sidecar.call("update_progress", {
      ...params,
      now_ms: Date.now(),
    });
    if (res?.progress) {
      this.progress = res.progress;
      this.saveProgressToDisk();
      this.recomputeSummary();
    }
    this.pushStatus();
    return { progress: this.progress!, summary: this.summary };
  }

  async updateConfig(patch: Partial<BotConfig>): Promise<BotStatusSnapshot> {
    this.config = {
      ...this.config,
      ...patch,
      fast_reset: { ...this.config.fast_reset, ...(patch.fast_reset || {}) },
      weights: { ...this.config.weights, ...(patch.weights || {}) },
    };
    this.saveConfig();
    if (this.sidecar.isRunning()) {
      await this.sidecar.call("set_config", this.config).catch(() => undefined);
    }
    this.pushStatus();
    return this.getStatus();
  }

  async startBot(modeOverride?: BotGoalMode): Promise<BotStatusSnapshot> {
    if (StreamSessionManager.getActiveMode() !== "ffmpeg") {
      this.lastError =
        "Balatro Auto requires FFmpeg stream mode. Switch stream renderer from WebCodecs to FFmpeg in Settings and reconnect.";
      this.pushStatus();
      throw new Error(this.lastError);
    }

    if (!StreamSessionManager.isSessionActive()) {
      this.lastError = "No active PS5 stream session. Connect to your PS5 first.";
      this.pushStatus();
      throw new Error(this.lastError);
    }

    if (modeOverride) {
      this.config.goal_mode = modeOverride;
      this.saveConfig();
    }

    this.lastError = null;
    this.humanOverridePaused = false;
    await this.ensureSidecarSynced();
    await this.sidecar.call("reset_session", {});

    StreamSessionManager.setVideoFrameCaptureEnabled(true);
    this.running = true;
    this.lastReason = "Starting Balatro Auto loop...";
    this.scheduleTick();
    this.pushStatus();
    return this.getStatus();
  }

  async startProgressScan(): Promise<BotStatusSnapshot> {
    return this.startBot("scan_progress_only");
  }

  stop(reason = "Stopped by user"): BotStatusSnapshot {
    this.running = false;
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
    StreamSessionManager.setVideoFrameCaptureEnabled(false);
    void releaseController();
    this.lastReason = reason;
    this.pushStatus();
    return this.getStatus();
  }

  async captureDebugFrame(): Promise<{ ok: boolean; path?: string; error?: string }> {
    StreamSessionManager.setVideoFrameCaptureEnabled(true);
    const frame = StreamSessionManager.captureLatestVideoFrame();
    if (!frame) {
      return {
        ok: false,
        error: "No FFmpeg video frame available yet. Ensure stream is running in FFmpeg mode.",
      };
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const outPath = path.join(
      this.debugFramesDir,
      `balatro-${stamp}-${frame.width}x${frame.height}-${frame.format}.nv12`
    );
    writeFileSync(outPath, frame.data);
    return { ok: true, path: outPath };
  }

  private scheduleTick(): void {
    if (!this.running) return;
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
    }
    this.loopTimer = setTimeout(() => {
      void this.runTick();
    }, TICK_INTERVAL_MS);
  }

  private async runTick(): Promise<void> {
    if (!this.running || this.loopInFlight) return;
    this.loopInFlight = true;
    try {
      if (!StreamSessionManager.isSessionActive()) {
        this.stop("Stream disconnected");
        return;
      }

      const frame = StreamSessionManager.captureLatestVideoFrame();
      if (!frame || frame.frameSeq === this.lastSeenFrameSeq) {
        return;
      }
      if (frame.isHdr || frame.format !== "NV12") {
        this.lastError = `Unsupported video format (${frame.format}). Disable HDR on PS5/PeaSyo4Desk so FFmpeg outputs SDR NV12.`;
        this.pushStatus();
        return;
      }

      this.lastSeenFrameSeq = frame.frameSeq;
      writeFileSync(this.scratchFramePath, frame.data);

      const res = await this.sidecar.call("ingest_frame_nv12", {
        path: this.scratchFramePath,
        width: frame.width,
        height: frame.height,
        frame_seq: frame.frameSeq,
      });

      this.lastFrameSeq = Number(res?.frame_seq || frame.frameSeq);
      this.framesProcessed += 1;
      if (res?.decision) {
        this.lastScreen = String(res.decision.screen || res.screen?.state || "unknown");
        this.lastProfile = String(res.decision.profile || this.lastProfile);
        this.lastTargetLabel = String(res.decision.target_label || "");
        this.lastReason = String(res.decision.reason || "");
        if (res.summary) {
          this.summary = res.summary;
        }
        if (res.progress_changed) {
          const progRes = await this.sidecar.call("get_progress", {});
          if (progRes?.progress) {
            this.progress = progRes.progress;
            this.saveProgressToDisk();
          }
        }
        const actions = Array.isArray(res.decision.actions) ? res.decision.actions : [];
        if (actions.length > 0 && this.running) {
          await executeControllerActions(actions, () => !this.running);
        }
      }
      this.pushStatus();
    } catch (err: any) {
      this.lastError = err?.message || String(err);
      this.pushStatus();
    } finally {
      this.loopInFlight = false;
      if (this.running) {
        this.scheduleTick();
      }
    }
  }

  private pushStatus(): void {
    try {
      const wc = this.application._mainWindow?.webContents;
      if (wc && !wc.isDestroyed()) {
        wc.send("balatro", {
          action: "status",
          id: 0,
          data: this.getStatus(),
        });
      }
    } catch {
      // ignore if window is closing
    }
  }

  dispose(): void {
    this.stop("App shutting down");
    StreamSessionManager.setAutopilotHumanOverrideHandler(null);
    this.sidecar.stop();
  }
}
