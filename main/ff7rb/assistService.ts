import fs from "node:fs";
import path from "node:path";
import { app as ElectronApp } from "electron";
import type Application from "../application";
import { StreamSessionManager } from "../stream/serviceManager";
import { analyzeYuvFrame } from "./crunchVision";
import { CrunchService, DEFAULT_CRUNCH_CONFIG } from "./crunchService";
import { DEFAULT_PIANO_CONFIG, PianoService } from "./pianoService";
import {
  FF7RB_BUTTONS,
  type CrunchConfig,
  type CrunchMode,
  type CrunchVisionSnapshot,
  type Ff7rbActiveTab,
  type Ff7rbAssistStatus,
  type PianoConfig,
} from "./types";

const MAX_RECENT_LOGS = 80;
const STATUS_PUSH_INTERVAL_MS = 100;
const TOGGLE_COMBO_MASK = FF7RB_BUTTONS.L3 | FF7RB_BUTTONS.R3;
const TOGGLE_COOLDOWN_MS = 700;

interface PersistedConfig {
  activeTab?: Ff7rbActiveTab;
  piano?: Partial<PianoConfig>;
  crunch?: Partial<CrunchConfig>;
}

export class Ff7rbAssistService {
  private static instance: Ff7rbAssistService | null = null;

  static getInstance(application: Application): Ff7rbAssistService {
    if (!Ff7rbAssistService.instance) {
      Ff7rbAssistService.instance = new Ff7rbAssistService(application);
    }
    return Ff7rbAssistService.instance;
  }

  static getExistingInstance(): Ff7rbAssistService | null {
    return Ff7rbAssistService.instance;
  }

  static shutdownExisting() {
    if (Ff7rbAssistService.instance) {
      Ff7rbAssistService.instance.dispose();
      Ff7rbAssistService.instance = null;
    }
  }

  private readonly application: Application;
  private readonly baseDir: string;
  private readonly songsDir: string;
  private readonly logsDir: string;
  private readonly configFilePath: string;

  private activeTab: Ff7rbActiveTab = "piano";
  private readonly recentLogs: string[] = [];
  private statusTimer: ReturnType<typeof setInterval> | null = null;
  private lastStatusPushAt = 0;

  private comboHeld = false;
  private lastComboToggleAt = 0;
  private lastVisionAnalyzeAt = 0;

  private readonly piano: PianoService;
  private readonly crunch: CrunchService;

  private constructor(application: Application) {
    this.application = application;
    this.baseDir = path.join(ElectronApp.getPath("userData"), "ff7rb-assist");
    this.songsDir = path.join(this.baseDir, "songs");
    this.logsDir = path.join(this.baseDir, "logs");
    this.configFilePath = path.join(this.baseDir, "config.json");

    fs.mkdirSync(this.songsDir, { recursive: true });
    fs.mkdirSync(this.logsDir, { recursive: true });

    const persisted = this.loadPersistedConfig();
    if (persisted.activeTab === "piano" || persisted.activeTab === "crunch") {
      this.activeTab = persisted.activeTab;
    }

    this.piano = new PianoService(
      this.songsDir,
      persisted.piano || DEFAULT_PIANO_CONFIG,
      {
        sendController: (out) => StreamSessionManager.setAutopilotControllerState(out),
        onStatusChange: () => this.pushStatus(true),
        onLog: (msg) => this.appendLog(msg),
        onConfigSave: () => this.savePersistedConfig(),
      }
    );

    this.crunch = new CrunchService(
      persisted.crunch || DEFAULT_CRUNCH_CONFIG,
      {
        sendController: (out) => StreamSessionManager.setAutopilotControllerState(out),
        getVideoInfo: () => StreamSessionManager.getVideoTransportInfo(),
        onStatusChange: () => this.pushStatus(true),
        onLog: (msg) => this.appendLog(msg),
        onConfigSave: () => this.savePersistedConfig(),
      }
    );

    this.installStreamHooks();
    this.statusTimer = setInterval(() => {
      if (this.piano.isActive() || this.crunch.isActive() || this.crunch.getConfig().showDebugOverlay) {
        this.pushStatus(false);
      }
    }, STATUS_PUSH_INTERVAL_MS);
  }

  private installStreamHooks() {
    StreamSessionManager.setHumanInputObserver((human) => {
      if (!this.crunch.getConfig().enableGamepadToggleCombo) {
        this.comboHeld = false;
        return;
      }
      const isComboDown = (human.buttons & TOGGLE_COMBO_MASK) === TOGGLE_COMBO_MASK;
      if (isComboDown && !this.comboHeld) {
        const now = Date.now();
        if (now - this.lastComboToggleAt >= TOGGLE_COOLDOWN_MS) {
          this.lastComboToggleAt = now;
          this.handleToggleCombo();
        }
      }
      this.comboHeld = isComboDown;
    });

    StreamSessionManager.setAutopilotHumanInputHandler((human) => {
      const isComboDown = (human.buttons & TOGGLE_COMBO_MASK) === TOGGLE_COMBO_MASK;
      if (isComboDown) {
        return "consume_keep_autopilot";
      }

      if (this.crunch.isActive()) {
        if (this.crunch.getConfig().mode === "gamepad_semi") {
          this.crunch.handleSemiAutoGamepadInput(human.buttons);
        }
        return "consume_keep_autopilot";
      }

      if (this.piano.isActive()) {
        const hasActivity =
          human.buttons !== 0 ||
          human.l2State > 30 ||
          human.r2State > 30 ||
          Math.abs(human.leftX) > 8000 ||
          Math.abs(human.leftY) > 8000 ||
          Math.abs(human.rightX) > 8000 ||
          Math.abs(human.rightY) > 8000;
        if (hasActivity) {
          this.appendLog("[piano] Aborted by manual controller input");
          this.piano.stop("aborted");
          return "abort_autopilot";
        }
        return "consume_keep_autopilot";
      }

      return "allow_human";
    });

    StreamSessionManager.setVideoFrameObserver((frame) => {
      const needsVision =
        this.crunch.isActive() && this.crunch.getConfig().mode === "auto_vision";
      const needsPreview = this.crunch.getConfig().showDebugOverlay;
      if (!needsVision && !needsPreview) {
        return;
      }

      const now = frame.timestampMs;
      const minInterval = needsVision ? 16 : 66;
      if (now - this.lastVisionAnalyzeAt < minInterval) {
        return;
      }
      this.lastVisionAnalyzeAt = now;

      const snapshot = analyzeYuvFrame(
        frame.data,
        frame.width,
        frame.height,
        frame.format,
        now
      );
      if (snapshot) {
        this.crunch.onVisionSnapshot(snapshot);
      }
    });

    StreamSessionManager.setTriggerEffectsObserver((event) => {
      this.crunch.onTriggerEffects(event);
    });
  }

  private handleToggleCombo() {
    if (this.piano.isActive()) {
      this.piano.stop("aborted");
      return;
    }
    if (this.crunch.isActive()) {
      this.crunch.stop();
      return;
    }
    if (this.activeTab === "piano") {
      try {
        this.startPiano();
      } catch (err: any) {
        this.appendLog(`[combo] Failed to start piano: ${err?.message || err}`);
      }
    } else {
      this.startCrunch();
    }
  }

  handleRendererVisionSample(snapshot: CrunchVisionSnapshot) {
    if (!snapshot || typeof snapshot !== "object") return;
    this.crunch.onVisionSnapshot(snapshot);
  }

  private loadPersistedConfig(): PersistedConfig {
    try {
      if (!fs.existsSync(this.configFilePath)) return {};
      const text = fs.readFileSync(this.configFilePath, "utf8");
      return JSON.parse(text) as PersistedConfig;
    } catch {
      return {};
    }
  }

  private savePersistedConfig() {
    try {
      const payload: PersistedConfig = {
        activeTab: this.activeTab,
        piano: this.piano.getConfig(),
        crunch: this.crunch.getConfig(),
      };
      fs.writeFileSync(this.configFilePath, JSON.stringify(payload, null, 2), "utf8");
    } catch (err: any) {
      this.appendLog(`[config] Save failed: ${err?.message || err}`);
    }
  }

  private appendLog(message: string) {
    const stamp = new Date().toISOString().slice(11, 23);
    const line = `[${stamp}] ${message}`;
    this.recentLogs.push(line);
    if (this.recentLogs.length > MAX_RECENT_LOGS) {
      this.recentLogs.splice(0, this.recentLogs.length - MAX_RECENT_LOGS);
    }
  }

  private pushStatus(force: boolean) {
    const now = Date.now();
    if (!force && now - this.lastStatusPushAt < STATUS_PUSH_INTERVAL_MS - 10) {
      return;
    }
    this.lastStatusPushAt = now;
    const wc = this.application._mainWindow?.webContents;
    if (!wc || wc.isDestroyed()) return;
    try {
      wc.send("ff7rb-assist-status", this.getStatus());
    } catch {
      // ignore closed window
    }
  }

  setActiveTab(tab: Ff7rbActiveTab) {
    if (tab !== "piano" && tab !== "crunch") return;
    this.activeTab = tab;
    this.savePersistedConfig();
    this.pushStatus(true);
  }

  startPiano(songId?: string) {
    this.activeTab = "piano";
    if (this.crunch.isActive()) {
      this.crunch.stop();
    }
    this.piano.start(songId);
    return this.getStatus();
  }

  stopPiano() {
    this.piano.stop("idle");
    return this.getStatus();
  }

  updatePianoConfig(patch: Partial<PianoConfig>) {
    this.piano.updateConfig(patch);
    return this.getStatus();
  }

  adjustPianoOffset(deltaMs: number) {
    this.piano.adjustLiveOffset(deltaMs);
    return this.getStatus();
  }

  savePianoSongOffset(songId?: string) {
    this.piano.saveSongOffset(songId);
    return this.getStatus();
  }

  importPianoCsv(filePath: string) {
    const summary = this.piano.importCustomCsv(filePath);
    return { summary, status: this.getStatus() };
  }

  deleteCustomPianoSong(songId: string) {
    const ok = this.piano.deleteCustomSong(songId);
    return { ok, status: this.getStatus() };
  }

  listPianoSongs() {
    return this.piano.listSongs();
  }

  startCrunch(mode?: CrunchMode) {
    this.activeTab = "crunch";
    if (this.piano.isActive()) {
      this.piano.stop("idle");
    }
    this.crunch.start(mode);
    return this.getStatus();
  }

  stopCrunch() {
    this.crunch.stop();
    return this.getStatus();
  }

  updateCrunchConfig(patch: Partial<CrunchConfig>) {
    this.crunch.updateConfig(patch);
    return this.getStatus();
  }

  triggerCrunchManualAction(action: "step" | "skip" | "preset_next") {
    this.crunch.triggerManualAction(action);
    return this.getStatus();
  }

  getDataDir(): string {
    return this.baseDir;
  }

  getLogsDir(): string {
    return this.logsDir;
  }

  exportDiagnosticBundle(filePath: string) {
    const bundle = {
      exportedAt: new Date().toISOString(),
      status: this.getStatus(),
      logs: [...this.recentLogs],
    };
    fs.writeFileSync(filePath, JSON.stringify(bundle, null, 2), "utf8");
    return { ok: true, filePath };
  }

  getStatus(): Ff7rbAssistStatus {
    const stats = StreamSessionManager.getPerformanceStats();
    const activeFeature = this.piano.isActive()
      ? "piano"
      : this.crunch.isActive()
        ? "crunch"
        : "none";
    return {
      activeTab: this.activeTab,
      activeFeature,
      rttMs: Number(stats?.raw?.rttMs || 0),
      piano: this.piano.getStatus(),
      crunch: this.crunch.getStatus(),
      recentLogs: [...this.recentLogs],
    };
  }

  dispose() {
    if (this.statusTimer) {
      clearInterval(this.statusTimer);
      this.statusTimer = null;
    }
    this.piano.stop("idle");
    this.crunch.stop();
    StreamSessionManager.setAutopilotControllerState(null);
    StreamSessionManager.setAutopilotHumanInputHandler(null);
    StreamSessionManager.setHumanInputObserver(null);
    StreamSessionManager.setVideoFrameObserver(null);
    StreamSessionManager.setTriggerEffectsObserver(null);
  }
}
