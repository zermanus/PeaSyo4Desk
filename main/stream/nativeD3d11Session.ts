import { BrowserWindow, screen, type WebContents } from "electron";
import path from "node:path";
import { performance } from "node:perf_hooks";
import peasyo from "../peasyoLib";
import {
  getNativePlayerBinding,
  getNativePlayerCapabilities,
  type NativeControllerStateEvent,
  type NativePlayerEvent,
  type NativeTouchpadConfig,
  type NativeWindowBounds,
} from "../nativePlayerLib";
import {
  createNodeGamepadDriver,
  type ControllerStateSnapshot as NodeControllerStateSnapshot,
} from "./gamepadDriver";
import {
  startVerboseStreamLog,
  type VerboseStreamLogger,
} from "./verboseLogger";

const PEASYO_PS5_TARGET_FLOOR = 1000000;
const NET_STATS_POLL_INTERVAL_MS = 500;
const NATIVE_STATS_LOG_INTERVAL_TICKS = 10;
const WIRE_RTT_STALE_MS = 10000;
const MAX_PENDING_TAKION_SEQS = 32;
const CONTROLLER_BUTTON_PS = 1 << 15;
const RUMBLE_INTENSITY_GAINS: Record<number, number> = {
  1: 0.35,
  2: 0.6,
  3: 1.0,
  4: 1.2,
  5: 1.4,
};

type ControllerTouch = {
  id: number;
  x: number;
  y: number;
};

type NativeStreamSessionArgs = {
  streamHost?: string;
  host?: string;
  isRemote?: boolean;
  autoRemote?: boolean;
  loginInfo?: Record<string, any>;
  settings?: Record<string, any>;
  ps5?: boolean;
  enableDualsense?: boolean;
  registKey?: string;
  morning?: string;
  videoProfile?: {
    width?: number;
    height?: number;
    maxFps?: number;
    bitrate?: number;
    codec?: string | number;
  };
  targetWebContents?: WebContents | null;
  consoleInfo?: Record<string, any>;
};

let streamSession: any = null;
let streamSessionStarted = false;
let streamWebContents: WebContents | null = null;
let mainAppWindow: BrowserWindow | null = null;
let overlayWindow: BrowserWindow | null = null;
let overlayWindowReady = false;
let pendingOpenMenuOnReady = false;
let pendingNativeStreamConfig: Record<string, any> | null = null;
let currentStreamHost = "";
let virtualButtonsMask = 0;
const virtualButtonTimers: Array<ReturnType<typeof setTimeout>> = [];
let lastKnownControllerState: NativeControllerStateEvent | null = null;
let autopilotHumanOverrideHandler: (() => void) | null = null;
let nativeHandle: unknown = null;
let nativeVideoConfig: {
  width: number;
  height: number;
  fps: number;
  bitrate: number;
  codec: number;
  codecName: string;
} | null = null;
let rumbleEnabled = true;
let rumbleIntensityGain = 1.0;
let netStatsTimer: ReturnType<typeof setInterval> | null = null;
let fallbackGamepadDriver: ReturnType<typeof createNodeGamepadDriver> | null = null;
let nativeGamepadActive = false;
let sessionGamepadButtonMapping: unknown = undefined;
let netStatsTickCount = 0;
const pendingTakionSeqSentAtMs = new Map<string, number>();
let wireRttEmaMs = 0;
let lastWireRttSampleAtMs = 0;
let lastRumbleSentAtMs = 0;
let microphoneConnected = false;
let microphoneMuted = true;
let microphoneRequested = false;
let microphoneCanUnmute = false;
let microphoneClosing = false;
let sessionSequence = 0;
let verboseLogger: VerboseStreamLogger | null = null;
let isShuttingDown = false;
let lastTouchState: { touchIdNext: number; touches: [ControllerTouch, ControllerTouch] } = {
  touchIdNext: 0,
  touches: [
    { id: -1, x: 0, y: 0 },
    { id: -1, x: 0, y: 0 },
  ],
};

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const log = (message: string, details?: unknown) => {
  verboseLogger?.write("native-d3d11", message, details);
};

const sendToRenderer = (channel: string, payload: unknown) => {
  if (!streamWebContents || streamWebContents.isDestroyed()) {
    return;
  }
  try {
    streamWebContents.send(channel, payload);
  } catch {
    // ignore closed renderer
  }
};

const resolveResolution = (resolution: number) => {
  if (resolution >= 1080) return { width: 1920, height: 1080 };
  if (resolution >= 720) return { width: 1280, height: 720 };
  if (resolution >= 540) return { width: 960, height: 540 };
  return { width: 640, height: 360 };
};

const getAutoBitrateForResolution = (resolution: number) => {
  if (resolution >= 1080) return 27000;
  if (resolution >= 720) return 10000;
  if (resolution >= 540) return 6000;
  return 2000;
};

const normalizeBitrateMode = (mode: unknown) => {
  return String(mode || "auto").toLowerCase() === "custom" ? "custom" : "auto";
};

const ensureBitrateForMode = (
  resolution: number,
  bitrateMode: unknown,
  bitrate: unknown
) => {
  if (normalizeBitrateMode(bitrateMode) === "custom") {
    const parsed = Math.round(Number(bitrate));
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.min(100000, Math.max(1000, parsed));
    }
  }
  return getAutoBitrateForResolution(resolution);
};

const codecNameFromId = (codec: number) => {
  const codecs = (peasyo as any).codecs || { H264: 0, H265: 1, H265_HDR: 2 };
  if (codec === codecs.H265) return "H265";
  if (codec === codecs.H265_HDR) return "H265_HDR";
  return "H264";
};

const resolveCodecId = (codec: string | number | undefined) => {
  const codecs = (peasyo as any).codecs || { H264: 0, H265: 1, H265_HDR: 2 };
  if (typeof codec === "number") return codec;
  const raw = String(codec || "H265").toUpperCase();
  if (raw.includes("264")) return codecs.H264;
  if (raw.includes("HDR")) return codecs.H265_HDR;
  return codecs.H265;
};

const resolveSessionPs5Flag = (argsPs5: boolean | undefined, consoleInfo: Record<string, any>) => {
  if (typeof argsPs5 === "boolean") return argsPs5;
  const numericTarget = Number(consoleInfo.target);
  if (Number.isFinite(numericTarget) && numericTarget > 0) {
    return numericTarget >= PEASYO_PS5_TARGET_FLOOR;
  }
  if (typeof consoleInfo.isPs5 === "boolean") return consoleInfo.isPs5;
  for (const v of [consoleInfo.hostType, consoleInfo.apName, consoleInfo.serverNickname]) {
    const text = String(v || "").toUpperCase();
    if (text.includes("PS5")) return true;
    if (text.includes("PS4")) return false;
  }
  return true;
};

const resolveRumbleGain = (intensity: unknown) => {
  const level = Math.round(Number(intensity));
  if (level >= 1 && level <= 5) {
    return RUMBLE_INTENSITY_GAINS[level] || 1.0;
  }
  return 1.0;
};

const clamp01 = (v: number) => (v <= 0 ? 0 : v >= 1 ? 1 : v);

const toRumbleUnit = (rawVal: unknown, rawPeak: unknown) => {
  const val = Number(rawVal);
  if (!Number.isFinite(val) || val <= 0) return 0;
  const peak = Number(rawPeak);
  if (Number.isFinite(peak) && peak > 0) return clamp01(val / peak);
  return val > 1 ? clamp01(val / 255) : clamp01(val);
};

const clearVirtualButtonTimers = () => {
  while (virtualButtonTimers.length > 0) {
    const timer = virtualButtonTimers.pop();
    if (timer) clearTimeout(timer);
  }
  virtualButtonsMask = 0;
};

const restoreNativeWindow = () => {
  const binding = getNativePlayerBinding();
  if (!binding || !nativeHandle) return;
  binding.setWindowVisible(nativeHandle, true);
  binding.focusWindow(nativeHandle);
};

const normalizeTouchpadPosition = (value: unknown): "top" | "center" | "bottom" => {
  const raw = String(value || "center").trim().toLowerCase();
  if (raw === "top" || raw === "bottom") return raw;
  return "center";
};

const syncOverlayBounds = (physBounds: NativeWindowBounds) => {
  if (!overlayWindow || overlayWindow.isDestroyed()) return;
  if (physBounds.minimized || !physBounds.visible || physBounds.width < 1 || physBounds.height < 1) {
    if (overlayWindow.isVisible()) {
      overlayWindow.hide();
    }
    return;
  }
  try {
    const dipRect = screen.screenToDipRect(overlayWindow, {
      x: Math.round(physBounds.x),
      y: Math.round(physBounds.y),
      width: Math.round(physBounds.width),
      height: Math.round(physBounds.height),
    });
    if (dipRect.width > 0 && dipRect.height > 0) {
      overlayWindow.setBounds(dipRect, false);
    }
  } catch {
    // ignore transient bounds sync error
  }
};

const setOverlayState = (opts: {
  visible?: boolean;
  clickThrough?: boolean;
  focus?: boolean;
}) => {
  if (!overlayWindow || overlayWindow.isDestroyed()) return;
  const binding = getNativePlayerBinding();
  if (!opts.visible) {
    if (overlayWindow.isVisible()) {
      overlayWindow.hide();
    }
    if (binding && nativeHandle) {
      binding.setOverlayOpen(nativeHandle, false);
      binding.focusWindow(nativeHandle);
    }
    return;
  }

  if (binding && nativeHandle) {
    const b = binding.getWindowBounds(nativeHandle);
    if (b) syncOverlayBounds(b);
    binding.setOverlayOpen(nativeHandle, true);
  }

  if (opts.clickThrough) {
    overlayWindow.setIgnoreMouseEvents(true, { forward: true });
    overlayWindow.showInactive();
    overlayWindow.moveTop();
  } else {
    overlayWindow.setIgnoreMouseEvents(false);
    if (opts.focus) {
      overlayWindow.show();
      overlayWindow.focus();
      overlayWindow.moveTop();
    } else {
      overlayWindow.showInactive();
      overlayWindow.moveTop();
    }
  }
};

const destroyOverlayWindow = () => {
  const ov = overlayWindow;
  overlayWindow = null;
  overlayWindowReady = false;
  pendingOpenMenuOnReady = false;
  if (ov && !ov.isDestroyed()) {
    try {
      ov.destroy();
    } catch {
      // ignore
    }
  }
};

const resolveOverlayUrl = (locale: string) => {
  const safeLocale = /^[a-zA-Z-]+$/.test(locale) ? locale : "en";
  const mainUrl = mainAppWindow && !mainAppWindow.isDestroyed() ? mainAppWindow.webContents.getURL() : "";
  if (mainUrl && !mainUrl.startsWith("app://")) {
    try {
      return new URL(`/${safeLocale}/nativeStream`, mainUrl).toString();
    } catch {
      // fallback below
    }
  }
  return `app://./${safeLocale}/nativeStream`;
};

const startOverlayWindow = async (args: {
  pendingConfig: Record<string, any>;
  locale?: string;
  mainWindow?: BrowserWindow | null;
}) => {
  if (args.mainWindow && !args.mainWindow.isDestroyed()) {
    mainAppWindow = args.mainWindow;
  }
  if (streamSession || nativeHandle || overlayWindow) {
    cleanupSession({ restoreMainWindow: false });
  }

  pendingNativeStreamConfig = args.pendingConfig || null;
  overlayWindowReady = false;
  pendingOpenMenuOnReady = false;

  const refBounds =
    mainAppWindow && !mainAppWindow.isDestroyed() ? mainAppWindow.getBounds() : { x: 0, y: 0, width: 1280, height: 720 };

  overlayWindow = new BrowserWindow({
    x: refBounds.x,
    y: refBounds.y,
    width: Math.max(320, refBounds.width),
    height: Math.max(240, refBounds.height),
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: false,
    skipTaskbar: true,
    resizable: true,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      enableBlinkFeatures: "",
      sandbox: false,
      backgroundThrottling: false,
      preload: path.join(__dirname, "preload.js"),
    },
  });

  const createdOverlay = overlayWindow;
  createdOverlay.setIgnoreMouseEvents(true, { forward: true });
  createdOverlay.webContents.setBackgroundThrottling(false);
  streamWebContents = createdOverlay.webContents;

  createdOverlay.webContents.once("did-finish-load", () => {
    if (overlayWindow !== createdOverlay || createdOverlay.isDestroyed()) return;
    overlayWindowReady = true;
    if (pendingOpenMenuOnReady) {
      pendingOpenMenuOnReady = false;
      sendToRenderer("native-stream-event", { type: "toggle_menu", value: true });
    }
  });

  createdOverlay.on("closed", () => {
    if (overlayWindow === createdOverlay) {
      overlayWindow = null;
      overlayWindowReady = false;
      pendingOpenMenuOnReady = false;
      if (!isShuttingDown && (nativeHandle || streamSession)) {
        void stopSession();
      }
    }
  });

  createdOverlay.webContents.on("render-process-gone", () => {
    if (overlayWindow === createdOverlay && !isShuttingDown) {
      void stopSession();
    }
  });

  const url = resolveOverlayUrl(String(args.locale || "en"));
  try {
    await createdOverlay.loadURL(url);
  } catch (error) {
    cleanupSession({ restoreMainWindow: false });
    throw error;
  }
  return { started: true };
};

const roundMetric = (value: unknown, digits = 2) => {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Number(num.toFixed(digits));
};

const observePeasyoLogForWireRtt = (message: string) => {
  if (!message) return;
  if (message.startsWith("Pushed seq num ")) {
    const end = message.indexOf(" ", 15);
    const seq = end > 15 ? message.slice(15, end) : message.slice(15).trim();
    if (!seq) return;
    pendingTakionSeqSentAtMs.set(seq, performance.now());
    if (pendingTakionSeqSentAtMs.size > MAX_PENDING_TAKION_SEQS) {
      const oldestKey = pendingTakionSeqSentAtMs.keys().next().value;
      if (oldestKey !== undefined) {
        pendingTakionSeqSentAtMs.delete(oldestKey);
      }
    }
    return;
  }
  if (message.startsWith("Acked seq num ")) {
    const end = message.indexOf(" ", 14);
    const seq = end > 14 ? message.slice(14, end) : message.slice(14).trim();
    if (!seq) return;
    const sentAt = pendingTakionSeqSentAtMs.get(seq);
    if (sentAt === undefined) return;
    pendingTakionSeqSentAtMs.delete(seq);
    const now = performance.now();
    const dt = now - sentAt;
    if (dt >= 0.1 && dt < 2000) {
      wireRttEmaMs = wireRttEmaMs > 0 ? wireRttEmaMs * 0.7 + dt * 0.3 : dt;
      lastWireRttSampleAtMs = now;
    }
    return;
  }
  if (message.startsWith("Senkusha determined average RTT = ")) {
    const val = Number.parseFloat(message.slice(34));
    if (Number.isFinite(val) && val > 0) {
      wireRttEmaMs = val;
      lastWireRttSampleAtMs = performance.now();
    }
  }
};

const resolveEffectiveRttMs = (ps5QualityRttMs: number): number => {
  if (wireRttEmaMs > 0 && performance.now() - lastWireRttSampleAtMs < WIRE_RTT_STALE_MS) {
    return wireRttEmaMs;
  }
  return ps5QualityRttMs;
};

const logNativeStatsSnapshot = (
  label: string,
  nativeStats: any,
  effectiveRttMs: number,
  ps5QualityRttMs: number,
  bitrateMbps: number,
  packetLossRatio: number
) => {
  if (!nativeStats) return;
  log(label, {
    fps: roundMetric(nativeStats.fps, 1),
    decMs: roundMetric(nativeStats.decodeAvgMs, 2),
    renMs: roundMetric(nativeStats.renderAvgMs, 2),
    cliMs: roundMetric(nativeStats.clientTotalAvgMs, 2),
    qMs: roundMetric(nativeStats.queueAvgMs, 2),
    audBufMs: roundMetric(nativeStats.audioBufferedMs, 1),
    audUnderruns: Number(nativeStats.audioUnderruns) || 0,
    audTrims: Number(nativeStats.audioTrims) || 0,
    decoded: Number(nativeStats.decodedFrames) || 0,
    presented: Number(nativeStats.presentedFrames) || 0,
    dropped: Number(nativeStats.droppedFrames) || 0,
    lost: Number(nativeStats.framesLost) || 0,
    rttMs: roundMetric(effectiveRttMs, 2),
    ps5QualityRttMs: roundMetric(ps5QualityRttMs, 2),
    bitrateMbps: roundMetric(bitrateMbps, 2),
    lossPct: roundMetric(packetLossRatio * 100, 2),
    hw: !!nativeStats.hwDecodeActive,
    vrr: !!nativeStats.tearingActive,
    hdr: !!nativeStats.hdrOutputActive,
    xinput: !!nativeStats.xinputConnected,
    dualsense: !!nativeStats.dualsenseConnected,
    inHz: roundMetric(nativeStats.inputRateHz, 0),
  });
};

const triggerDirectRumble = (low: number, high: number, durationMs: number) => {
  if (!rumbleEnabled) return;
  const now = Date.now();
  if (now - lastRumbleSentAtMs < 20) return;
  const maxMag = Math.max(low, high);
  if (maxMag <= 0) return;
  lastRumbleSentAtMs = now;

  const clampedDuration = Math.max(20, Math.min(80, Math.round(durationMs)));
  const binding = getNativePlayerBinding();
  if (binding && nativeHandle) {
    binding.setRumble(nativeHandle, low, high, clampedDuration);
  }
  if (fallbackGamepadDriver && !nativeGamepadActive) {
    fallbackGamepadDriver.rumble({ low, high, durationMs: clampedDuration });
  }
};

const handleHapticsAsRumble = (frame: any) => {
  if (!rumbleEnabled) return;
  const data = frame?.data;
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data || []);
  if (buf.length < 4) return;

  const sampleSize = 4;
  const sampleCount = Math.floor(buf.length / sampleSize);
  let peakLeft = 0;
  let peakRight = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const off = i * sampleSize;
    const al = Math.abs(buf.readInt16LE(off));
    const ar = Math.abs(buf.readInt16LE(off + 2));
    if (al > peakLeft) peakLeft = al;
    if (ar > peakRight) peakRight = ar;
  }

  const toLevel = (peak: number) => {
    if (peak <= 0) return 0;
    const db = 20 * Math.log10(peak / 0.6);
    if (!Number.isFinite(db) || db <= 0x50) return 0;
    return clamp01(Math.min(255, Math.trunc(db)) / 255);
  };

  const left = toLevel(peakLeft);
  const right = toLevel(peakRight);
  const mag = Math.max(left, right);
  if (mag > 0) {
    triggerDirectRumble(right, left, 25 + Math.round(55 * mag));
  }
};

const pushNativeControllerState = (state: NativeControllerStateEvent) => {
  lastKnownControllerState = state;
  if (autopilotHumanOverrideHandler) {
    const hasHumanInput =
      (state.buttons >>> 0) !== 0 ||
      state.l2State > 16 ||
      state.r2State > 16 ||
      Math.abs(state.leftX) > 4000 ||
      Math.abs(state.leftY) > 4000 ||
      Math.abs(state.rightX) > 4000 ||
      Math.abs(state.rightY) > 4000;
    if (hasHumanInput) {
      autopilotHumanOverrideHandler();
    }
  }
  if (!streamSession || !streamSessionStarted) return;
  lastTouchState = {
    touchIdNext: state.touchIdNext,
    touches: [
      { id: state.touch0Id, x: state.touch0X, y: state.touch0Y },
      { id: state.touch1Id, x: state.touch1X, y: state.touch1Y },
    ],
  };

  try {
    streamSession.setControllerState({
      buttons: ((state.buttons >>> 0) | virtualButtonsMask) >>> 0,
      l2State: state.l2State,
      r2State: state.r2State,
      leftX: state.leftX,
      leftY: state.leftY,
      rightX: state.rightX,
      rightY: state.rightY,
      touchIdNext: state.touchIdNext,
      touches: lastTouchState.touches,
    });
  } catch (error: any) {
    log("setControllerState failed", error?.message || String(error));
  }
};

const pushFallbackNodeControllerState = (state: NodeControllerStateSnapshot) => {
  if (!streamSession || !streamSessionStarted) return;
  if (nativeGamepadActive) return;
  try {
    streamSession.setControllerState({
      ...state,
      buttons: ((state.buttons >>> 0) | virtualButtonsMask) >>> 0,
      touchIdNext: lastTouchState.touchIdNext,
      touches: lastTouchState.touches,
    });
  } catch (error: any) {
    log("fallback setControllerState failed", error?.message || String(error));
  }
};

const emitVirtualButtonsState = () => {
  if (!streamSession || !streamSessionStarted) return;
  const base = lastKnownControllerState;
  try {
    streamSession.setControllerState({
      buttons: (((base?.buttons ?? 0) >>> 0) | virtualButtonsMask) >>> 0,
      l2State: base?.l2State ?? 0,
      r2State: base?.r2State ?? 0,
      leftX: base?.leftX ?? 0,
      leftY: base?.leftY ?? 0,
      rightX: base?.rightX ?? 0,
      rightY: base?.rightY ?? 0,
      touchIdNext: lastTouchState.touchIdNext,
      touches: lastTouchState.touches,
    });
  } catch (error: any) {
    log("emitVirtualButtonsState failed", error?.message || String(error));
  }
};

const pressPsButton = (longPress: boolean) => {
  const durationMs = longPress ? 1200 : 160;
  virtualButtonsMask = (virtualButtonsMask | CONTROLLER_BUTTON_PS) >>> 0;
  emitVirtualButtonsState();
  const timer = setTimeout(() => {
    const idx = virtualButtonTimers.indexOf(timer);
    if (idx >= 0) virtualButtonTimers.splice(idx, 1);
    virtualButtonsMask = (virtualButtonsMask & ~CONTROLLER_BUTTON_PS) >>> 0;
    emitVirtualButtonsState();
  }, durationMs);
  virtualButtonTimers.push(timer);
};

const stopFallbackGamepadDriver = () => {
  if (fallbackGamepadDriver) {
    try {
      fallbackGamepadDriver.stop();
    } catch {
      // ignore
    }
    fallbackGamepadDriver = null;
  }
};

const startFallbackGamepadDriverIfNeeded = () => {
  if (fallbackGamepadDriver || isShuttingDown) return;
  fallbackGamepadDriver = createNodeGamepadDriver({
    onStateChange: pushFallbackNodeControllerState,
    onError: (err) => log("fallback sdl error", err?.message || String(err)),
    onLog: (msg) => log(msg),
    buttonMapping: sessionGamepadButtonMapping,
  });
  fallbackGamepadDriver.start();
};

const syncFallbackGamepadDriver = (nativeConnected: boolean) => {
  nativeGamepadActive = nativeConnected;
  if (nativeConnected) {
    if (fallbackGamepadDriver) {
      stopFallbackGamepadDriver();
      log("native gamepad (XInput/DualSense HID) active; stopped fallback node-sdl gamepad driver");
    }
  } else if (!fallbackGamepadDriver && !isShuttingDown) {
    startFallbackGamepadDriverIfNeeded();
    log("no native gamepad detected; started fallback node-sdl gamepad driver");
  }
};

const clearNetStatsTimer = () => {
  if (netStatsTimer) {
    clearInterval(netStatsTimer);
    netStatsTimer = null;
  }
};

const startNetStatsTimer = () => {
  clearNetStatsTimer();
  netStatsTickCount = 0;
  netStatsTimer = setInterval(() => {
    if (!streamSession || !nativeHandle) return;
    const binding = getNativePlayerBinding();
    if (!binding) return;
    try {
      const nativeStats = binding.getStats(nativeHandle);
      syncFallbackGamepadDriver(!!nativeStats?.xinputConnected || !!nativeStats?.dualsenseConnected);

      const stats = streamSession.getPerformanceStats?.() || {};
      const ps5QualityRttMs = Number(stats.rtt) || 0;
      const effectiveRttMs = resolveEffectiveRttMs(ps5QualityRttMs);
      const packetLossRatio = Number(stats.packetLoss) || 0;
      const measuredBitrateMbps = Number(stats.measuredBitrate) || 0;

      binding.updateNetStats(nativeHandle, {
        rttMs: effectiveRttMs,
        packetLossRatio,
        measuredBitrateMbps,
      });

      netStatsTickCount += 1;
      if (netStatsTickCount % NATIVE_STATS_LOG_INTERVAL_TICKS === 0 && nativeStats) {
        logNativeStatsSnapshot(
          "native stats",
          nativeStats,
          effectiveRttMs,
          ps5QualityRttMs,
          measuredBitrateMbps,
          packetLossRatio
        );
      }
    } catch {
      // ignore transient stats error
    }
  }, NET_STATS_POLL_INTERVAL_MS);
};

const cleanupSession = (options?: { restoreMainWindow?: boolean; error?: string }) => {
  if (isShuttingDown) return;
  const restoreMainWindow = options?.restoreMainWindow !== false;
  isShuttingDown = true;
  clearNetStatsTimer();
  clearVirtualButtonTimers();
  stopFallbackGamepadDriver();

  microphoneClosing = true;
  microphoneConnected = false;
  microphoneMuted = true;
  microphoneRequested = false;
  microphoneCanUnmute = false;

  const binding = getNativePlayerBinding();
  if (nativeHandle) {
    const h = nativeHandle;
    if (binding && verboseLogger) {
      try {
        const finalStats = binding.getStats(h);
        const ps5Stats = streamSession?.getPerformanceStats?.() || {};
        const ps5QualityRttMs = Number(ps5Stats.rtt) || 0;
        const effectiveRttMs = resolveEffectiveRttMs(ps5QualityRttMs);
        const bitrateMbps = Number(ps5Stats.measuredBitrate) || finalStats?.bitrateMbps || 0;
        const packetLossRatio = Number(ps5Stats.packetLoss) || finalStats?.packetLossRatio || 0;
        logNativeStatsSnapshot(
          "native stats (final)",
          finalStats,
          effectiveRttMs,
          ps5QualityRttMs,
          bitrateMbps,
          packetLossRatio
        );
      } catch {
        // ignore final stats error
      }
    }
    if (binding) {
      try {
        binding.attachOverlayHwnd(h, Buffer.alloc(8));
      } catch {
        // ignore
      }
    }
    nativeHandle = null;
    if (binding) {
      try {
        binding.stop(h);
      } catch {
        // ignore
      }
      try {
        binding.destroy(h);
      } catch {
        // ignore
      }
    }
  }

  destroyOverlayWindow();
  streamWebContents = null;

  if (streamSession) {
    try {
      streamSession.stop();
    } catch {
      // ignore
    }
    if (streamSessionStarted) {
      try {
        streamSession.join();
      } catch {
        // ignore
      }
    }
    try {
      streamSession.close();
    } catch {
      // ignore
    }
    streamSession = null;
  }

  nativeGamepadActive = false;
  sessionGamepadButtonMapping = undefined;
  lastKnownControllerState = null;
  currentStreamHost = "";
  pendingNativeStreamConfig = null;
  netStatsTickCount = 0;
  pendingTakionSeqSentAtMs.clear();
  wireRttEmaMs = 0;
  lastWireRttSampleAtMs = 0;
  streamSessionStarted = false;
  nativeVideoConfig = null;
  verboseLogger?.close();
  verboseLogger = null;

  // Golden invariant: always restore main Electron window when native session stops
  if (restoreMainWindow && mainAppWindow && !mainAppWindow.isDestroyed()) {
    try {
      if (mainAppWindow.isMinimized()) mainAppWindow.restore();
      mainAppWindow.show();
      mainAppWindow.focus();
      mainAppWindow.webContents.send("native-stream-ended", {
        stopped: true,
        ...(options?.error ? { error: options.error } : {}),
      });
    } catch {
      // ignore
    }
  }

  isShuttingDown = false;
};

const handleNativeEvent = (ev: NativePlayerEvent) => {
  if (!ev || isShuttingDown) return;

  if (ev.type === "window_bounds") {
    const parts = String(ev.message || "").split(",");
    if (parts.length >= 8) {
      syncOverlayBounds({
        x: Number(parts[0]) || 0,
        y: Number(parts[1]) || 0,
        width: Number(parts[2]) || 0,
        height: Number(parts[3]) || 0,
        dpi: Number(parts[4]) || 96,
        minimized: parts[5] === "1",
        visible: parts[6] === "1",
        fullscreen: parts[7] === "1",
      });
    }
    return;
  }

  if (ev.type === "menu_requested") {
    if (overlayWindow && !overlayWindow.isDestroyed()) {
      setOverlayState({ visible: true, clickThrough: false, focus: true });
      if (overlayWindowReady) {
        sendToRenderer("native-stream-event", { type: "toggle_menu", value: true });
      } else {
        pendingOpenMenuOnReady = true;
      }
    }
    return;
  }

  log("native player event", ev);
  sendToRenderer("native-stream-event", ev);

  if (ev.type === "exit") {
    void stopSession();
  } else if (ev.type === "error") {
    setOverlayState({ visible: true, clickThrough: false, focus: true });
    sendToRenderer("native-stream-event", {
      type: "error",
      value: false,
      message: ev.message || "Native D3D11 player error.",
    });
  }
};

const prepareRemoteSessionIfNeeded = async (sessionOptions: any) => {
  if (!sessionOptions?.autoRemote) {
    return sessionOptions;
  }
  const remote = (peasyo as any).remote;
  if (!remote || typeof remote.prepareSession !== "function") {
    throw new Error("peasyo-lib remote.prepareSession is required for remote connection.");
  }

  const onProgress = (event: any) => {
    sendToRenderer("stream-progress", {
      type: "remote_progress",
      stage: typeof event?.stage === "string" ? event.stage : "",
      progress: Number.isFinite(Number(event?.progress)) ? Number(event.progress) : undefined,
      state: Number.isFinite(Number(event?.state)) ? Number(event.state) : undefined,
    });
  };

  onProgress({ stage: "holepunchInit", progress: 15, state: 0 });
  const startedAt = performance.now();
  const preparedRemote = await remote.prepareSession({
    accessToken: sessionOptions.accessToken,
    ...(sessionOptions.remoteDeviceUid ? { remoteDeviceUid: sessionOptions.remoteDeviceUid } : {}),
    ...(sessionOptions.deviceUid ? { deviceUid: sessionOptions.deviceUid } : {}),
    ...(sessionOptions.nickName ? { nickName: sessionOptions.nickName } : {}),
    ...(sessionOptions.nickname ? { nickname: sessionOptions.nickname } : {}),
    onProgress,
  });
  log(`auto remote prepare finished in ${Math.round(performance.now() - startedAt)}ms`);

  return {
    ...sessionOptions,
    autoRemote: false,
    preparedRemote,
  };
};

const startSession = async (args: NativeStreamSessionArgs) => {
  if (streamSession || nativeHandle) {
    await stopSession();
  }

  const binding = getNativePlayerBinding();
  const caps = getNativePlayerCapabilities(true);
  if (!binding || !caps.available) {
    throw new Error("Native D3D11 player addon is unavailable on this platform.");
  }

  sessionSequence += 1;
  verboseLogger = startVerboseStreamLog(!!args.settings?.log_verbose, {
    sessionId: sessionSequence,
    sessionType: "native-d3d11",
    streamHost: String(args.streamHost || args.host || ""),
    isRemote: !!args.isRemote,
    autoRemote: !!args.autoRemote,
    caps,
  });

  isShuttingDown = false;
  microphoneClosing = false;
  streamWebContents =
    overlayWindow && !overlayWindow.isDestroyed()
      ? overlayWindow.webContents
      : args.targetWebContents && !args.targetWebContents.isDestroyed()
        ? args.targetWebContents
        : null;

  try {
    if (typeof (peasyo as any).init === "function") {
      (peasyo as any).init();
    }

    const host = (args.streamHost || args.host || "").trim();
    if (!host) throw new Error("streamHost is required.");
    currentStreamHost = host;

    const consoleInfo = args.consoleInfo || {};
    const registKey = (args.registKey || consoleInfo.rpRegistKey || consoleInfo.registKey || "").trim();
    const morning = (args.morning || consoleInfo.rpKey || consoleInfo.morning || "").trim();
    if (!registKey || !morning) {
      throw new Error("Missing registKey/morning. Please ensure host cache contains rpRegistKey and rpKey.");
    }

    const settings = args.settings || {};
    const isRemote = !!args.isRemote;
    const selectedResolution = Number(
      (isRemote ? settings.remote_resolution : settings.resolution) || 1080
    );
    const res =
      args.videoProfile?.width && args.videoProfile?.height
        ? { width: Number(args.videoProfile.width), height: Number(args.videoProfile.height) }
        : resolveResolution(selectedResolution);
    const fps = Number(args.videoProfile?.maxFps || (isRemote ? settings.remote_fps : settings.fps) || 60);
    const bitrateMode = normalizeBitrateMode(isRemote ? settings.remote_bitrate_mode : settings.bitrate_mode);
    const defaultBitrate = ensureBitrateForMode(
      selectedResolution,
      bitrateMode,
      isRemote ? settings.remote_bitrate : settings.bitrate
    );
    const requestedBitrate = Number(args.videoProfile?.bitrate);
    const bitrate =
      Number.isFinite(requestedBitrate) && requestedBitrate > 0 ? requestedBitrate : defaultBitrate;

    const codecs = (peasyo as any).codecs || { H264: 0, H265: 1, H265_HDR: 2 };
    let codec = resolveCodecId(
      args.videoProfile?.codec || (isRemote ? settings.remote_codec : settings.codec) || "H265"
    );

    // Negotiate against native Media Foundation decoder capabilities
    if (codec !== codecs.H264 && !caps.hevc && caps.h264) {
      log(`HEVC decoder MFT unavailable, falling back to H264`);
      codec = codecs.H264;
    } else if (codec === codecs.H264 && !caps.h264 && caps.hevc) {
      codec = codecs.H265;
    }

    const ps5 = resolveSessionPs5Flag(args.ps5, consoleInfo);
    const psnAccountId = String(args.loginInfo?.userInfo?.account_id || args.loginInfo?.account_id || "").trim();
    const psnAccessToken = String(
      args.loginInfo?.accessToken ||
        args.loginInfo?.access_token ||
        args.loginInfo?.userInfo?.accessToken ||
        args.loginInfo?.userInfo?.access_token ||
        ""
    ).trim();
    const autoRemote = !!args.autoRemote;
    if (autoRemote && !psnAccessToken) {
      throw new Error("PSN accessToken is required for automatic remote connection.");
    }

    const remoteDeviceUid = String(consoleInfo.remoteDeviceUid || consoleInfo.deviceUid || "").trim();
    const remoteNickname = String(
      consoleInfo.serverNickname || consoleInfo.nickname || consoleInfo.nickName || consoleInfo.apName || ""
    ).trim();

    rumbleEnabled = settings.rumble !== false;
    rumbleIntensityGain = resolveRumbleGain(settings.rumble_intensity);
    nativeVideoConfig = {
      width: res.width,
      height: res.height,
      fps,
      bitrate,
      codec,
      codecName: codecNameFromId(codec),
    };

    const brightnessPercent = Number(settings.stream_brightness ?? 100);
    const brightness = Number.isFinite(brightnessPercent)
      ? Math.max(0.5, Math.min(1.5, brightnessPercent / 100))
      : 1.0;

    nativeHandle = binding.createPlayer(
      {
        width: res.width,
        height: res.height,
        fps,
        codec,
        fullscreen: settings.fullscreen !== false,
        allowTearing: settings.native_allow_tearing !== false,
        showHud: !!settings.native_hud,
        videoFormat: String(settings.video_format || "default"),
        brightness,
        title: `PeaSyo Native D3D11 (${nativeVideoConfig.codecName} ${res.width}x${res.height}@${fps})`,
        audioChannels: 2,
        audioSampleRate: 48000,
        audioFrameSamples: 480,
        enableXInput: true,
        enableDualSense: args.enableDualsense !== false,
        enableRumble: rumbleEnabled,
        rumbleIntensity: rumbleIntensityGain,
        isPs5: ps5,
        deadZone: Number.isFinite(Number(settings.dead_zone)) ? Number(settings.dead_zone) : 0.08,
        edgeCompensation: Number.isFinite(Number(settings.edge_compensation))
          ? Number(settings.edge_compensation)
          : 0,
        touchpadPosition: normalizeTouchpadPosition(
          settings.stream_touchpad_position ?? settings.touchpad_position
        ),
        touchpadScale: Number.isFinite(Number(settings.stream_touchpad_scale ?? settings.touchpad_scale))
          ? Math.max(0.5, Math.min(2.0, Number(settings.stream_touchpad_scale ?? settings.touchpad_scale)))
          : 1.0,
        touchpadOpacity: Number.isFinite(Number(settings.stream_touchpad_opacity ?? settings.touchpad_opacity))
          ? Math.max(0.0, Math.min(0.8, Number(settings.stream_touchpad_opacity ?? settings.touchpad_opacity)))
          : 0.6,
        touchpadEnabled: true,
      },
      {
        onControllerState: pushNativeControllerState,
        onEvent: handleNativeEvent,
      }
    );

    if (!nativeHandle || !binding.start(nativeHandle)) {
      throw new Error("Failed to start Native D3D11 player.");
    }

    if (overlayWindow && !overlayWindow.isDestroyed()) {
      binding.attachOverlayHwnd(nativeHandle, overlayWindow.getNativeWindowHandle());
      const bounds = binding.getWindowBounds(nativeHandle);
      if (bounds) syncOverlayBounds(bounds);
      overlayWindow.setIgnoreMouseEvents(true, { forward: true });
      overlayWindow.showInactive();
      overlayWindow.moveTop();
    }

    // Hide main Electron window so only a single window exists on screen and taskbar
    if (mainAppWindow && !mainAppWindow.isDestroyed()) {
      mainAppWindow.hide();
    }

    // Only run fallback SDL gamepad driver when neither native XInput nor native DualSense HID is connected
    sessionGamepadButtonMapping = settings.native_gamepad_maping;
    await wait(35);
    const initialStats = binding.getStats(nativeHandle);
    syncFallbackGamepadDriver(!!initialStats?.xinputConnected || !!initialStats?.dualsenseConnected);

    const sessionOptions: any = {
      host,
      ps5,
      enableDualsense: args.enableDualsense !== false,
      enableKeyboard: !!settings.keyboard && !String(consoleInfo.accessToken || "").trim(),
      registKey,
      morning,
      ...(psnAccountId ? { psnAccountId } : {}),
      ...(autoRemote
        ? {
            autoRemote: true,
            accessToken: psnAccessToken,
            ...(/^[0-9a-fA-F]{64}$/.test(remoteDeviceUid) ? { remoteDeviceUid } : {}),
            ...(remoteNickname ? { nickName: remoteNickname } : {}),
          }
        : {}),
      videoProfile: {
        width: res.width,
        height: res.height,
        maxFps: fps,
        bitrate,
        codec,
        maxOperatingRate: 32767,
      },
    };

    const preparedOptions = await prepareRemoteSessionIfNeeded(sessionOptions);
    streamSession = new (peasyo as any).Session(preparedOptions, {
      onEvent: (event: any) => {
        const name = String(event?.name || "unknown");
        if (name === "remote_progress") {
          sendToRenderer("stream-progress", {
            type: "remote_progress",
            stage: event?.stage || "",
            progress: event?.progress,
            state: event?.state,
          });
          return;
        }
        if (name === "rumble") {
          const high = toRumbleUnit(event?.left, event?.peakLeft);
          const low = toRumbleUnit(event?.right, event?.peakRight);
          const mag = Math.max(high, low);
          if (mag > 0) {
            triggerDirectRumble(low, high, 25 + Math.round(55 * mag));
          }
          return;
        }
        if (name === "trigger_effects") {
          if (binding && nativeHandle && typeof binding.setTriggerEffects === "function") {
            try {
              const normBytes = (val: unknown): number[] | undefined => {
                if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
                  return Array.from(val.subarray(0, 10));
                }
                if (Array.isArray(val)) {
                  return val.slice(0, 10).map((n) => Math.max(0, Math.min(255, Math.trunc(Number(n) || 0))));
                }
                return undefined;
              };
              const left = normBytes(event?.left);
              const right = normBytes(event?.right);
              binding.setTriggerEffects(nativeHandle, {
                ...(event?.typeLeft !== undefined ? { typeLeft: Math.max(0, Math.min(255, Math.trunc(Number(event.typeLeft) || 0))) } : {}),
                ...(left ? { left } : {}),
                ...(event?.typeRight !== undefined ? { typeRight: Math.max(0, Math.min(255, Math.trunc(Number(event.typeRight) || 0))) } : {}),
                ...(right ? { right } : {}),
              });
            } catch {
              // ignore transient trigger effect error
            }
          }
          return;
        }
        if (name === "led_color") {
          if (binding && nativeHandle && typeof binding.setLedColor === "function") {
            try {
              const c = event?.color;
              const arr =
                Buffer.isBuffer(c) || c instanceof Uint8Array
                  ? Array.from(c)
                  : Array.isArray(c)
                    ? c
                    : null;
              if (arr && arr.length >= 3) {
                binding.setLedColor(
                  nativeHandle,
                  Math.max(0, Math.min(255, Math.trunc(Number(arr[0]) || 0))),
                  Math.max(0, Math.min(255, Math.trunc(Number(arr[1]) || 0))),
                  Math.max(0, Math.min(255, Math.trunc(Number(arr[2]) || 0)))
                );
              }
            } catch {
              // ignore transient led error
            }
          }
          return;
        }
        if (name === "login_pin_request" || name === "keyboard_open") {
          setOverlayState({ visible: true, clickThrough: false, focus: true });
        } else if (name === "keyboard_remote_close") {
          // Renderer will hide overlay once modals close; refocus D3D11
          restoreNativeWindow();
        } else if (name === "connected") {
          microphoneCanUnmute = true;
          if (microphoneRequested) {
            setMicrophoneEnabled(true);
          }
          restoreNativeWindow();
        }
        sendToRenderer("native-stream-event", {
          type: "session_event",
          name,
          event,
        });
      },
      onLog: (event: any) => {
        const message =
          event && typeof event === "object" && "message" in event ? event.message : event;
        const text = String(message || "");
        observePeasyoLogForWireRtt(text);
        verboseLogger?.write("peasyo-lib", text);
      },
      onVideoSample: (sample: any) => {
        if (!nativeHandle || !sample?.data) return;
        const framesLost = Number(sample?.framesLost);
        binding.pushVideoSample(
          nativeHandle,
          sample.data,
          Number.isFinite(framesLost) && framesLost > 0 ? Math.trunc(framesLost) : 0
        );
      },
      onAudioHeader: (header: any) => {
        if (!nativeHandle || !header) return;
        binding.configureAudio(nativeHandle, {
          channels: Number(header.channels) || 2,
          rate: Number(header.rate) || 48000,
          frameSize: Number(header.frameSize) || 480,
        });
        microphoneCanUnmute = true;
      },
      onAudioFrame: (frame: any) => {
        if (!nativeHandle || !frame?.data) return;
        binding.pushAudioOpus(nativeHandle, frame.data);
      },
      onHapticsFrame: (frame: any) => {
        handleHapticsAsRumble(frame);
      },
    });

    streamSession.start();
    streamSessionStarted = true;

    // Eliminate default feedback sender throttling (critical for 1000 Hz XInput responsiveness)
    if (typeof streamSession.setFeedbackMinInterval === "function") {
      try {
        streamSession.setFeedbackMinInterval(1);
        log("feedback sender min interval set to 1ms");
      } catch (error: any) {
        log("setFeedbackMinInterval failed", error?.message || String(error));
      }
    }

    startNetStatsTimer();
    sendToRenderer("native-stream-event", {
      type: "session_status",
      status: "starting",
      codec: nativeVideoConfig.codecName,
    });

    return {
      mode: "native",
      video: nativeVideoConfig,
      capabilities: caps,
      binaryTransport: "in-process-native",
      videoTransport: "native-d3d11va",
      verboseLogPath: verboseLogger?.filePath,
    };
  } catch (error: any) {
    const errorMessage = error?.message || String(error || "Failed to start Native D3D11 session.");
    cleanupSession({ restoreMainWindow: true, error: errorMessage });
    throw error;
  }
};

const stopSession = async () => {
  cleanupSession();
  sendToRenderer("native-stream-event", {
    type: "session_status",
    status: "stopped",
  });
  return { stopped: true };
};

const gotoBedAndStop = async () => {
  let err: Error | null = null;
  if (streamSession) {
    try {
      streamSession.gotoBed();
      await wait(800);
    } catch (e: any) {
      err = e instanceof Error ? e : new Error(String(e || "Failed to put console into standby."));
    }
  }
  const result = await stopSession();
  if (err) throw err;
  return { ...result, gotoBedSent: true };
};

const sendKeyboardCommand = (command: any) => {
  if (!streamSession || !command || typeof command !== "object") return;
  try {
    if (command.action === "setText") {
      streamSession.keyboardSetText(String(command.text || ""));
    } else if (command.action === "accept") {
      streamSession.keyboardAccept();
      restoreNativeWindow();
    } else if (command.action === "reject") {
      streamSession.keyboardReject();
      restoreNativeWindow();
    }
  } catch (error: any) {
    log("keyboard command failed", error?.message || String(error));
  }
};

const setLoginPin = (pin: any) => {
  if (!streamSession) return;
  const normalized = String(pin || "").replace(/\D/g, "");
  if (!normalized) return;
  try {
    streamSession.setLoginPin(normalized);
    restoreNativeWindow();
  } catch (error: any) {
    log("setLoginPin failed", error?.message || String(error));
  }
};

const setMicrophoneEnabled = (enabled: boolean) => {
  microphoneRequested = enabled;
  if (microphoneClosing || !streamSession) return;
  if (typeof streamSession.prepareMicrophone !== "function") return;
  if (enabled && !microphoneCanUnmute) return;
  const shouldToggle = enabled ? microphoneMuted : !microphoneMuted;
  if (!shouldToggle) return;
  try {
    streamSession.prepareMicrophone();
    if (!microphoneConnected) {
      streamSession.connectMicrophone();
      microphoneConnected = true;
    }
    streamSession.toggleMicrophone(microphoneMuted);
    microphoneMuted = !microphoneMuted;
  } catch (error: any) {
    log("toggleMicrophone failed", error?.message || String(error));
  }
};

const pushMicrophonePcm = (data: any) => {
  if (microphoneClosing || !streamSession || microphoneMuted) return;
  if (typeof streamSession.encodeAndPushMicrophonePcm !== "function") return;
  const pcm = Buffer.isBuffer(data)
    ? data
    : data instanceof ArrayBuffer
      ? Buffer.from(data)
      : ArrayBuffer.isView(data)
        ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
        : null;
  if (!pcm || pcm.length < 1) return;
  try {
    streamSession.encodeAndPushMicrophonePcm(pcm);
  } catch {
    // ignore
  }
};

const triggerNativeGamepadRumble = (data: { low?: unknown; high?: unknown; durationMs?: unknown }) => {
  triggerDirectRumble(
    clamp01(Number(data?.low) || 0),
    clamp01(Number(data?.high) || 0),
    Number(data?.durationMs) || 40
  );
  return { ok: true };
};

const setHudVisible = (visible: boolean) => {
  const binding = getNativePlayerBinding();
  if (binding && nativeHandle) {
    binding.setHudVisible(nativeHandle, !!visible);
  }
};

const setMuted = (muted: boolean) => {
  const binding = getNativePlayerBinding();
  if (binding && nativeHandle) {
    binding.setMuted(nativeHandle, !!muted);
  }
};

const setBrightness = (percent: number) => {
  const binding = getNativePlayerBinding();
  if (binding && nativeHandle) {
    const clamped = Math.max(25, Math.min(200, Number(percent) || 100));
    binding.setBrightness(nativeHandle, clamped / 100);
  }
};

const setTouchpadConfig = (cfg: Partial<NativeTouchpadConfig>) => {
  const binding = getNativePlayerBinding();
  if (binding && nativeHandle) {
    binding.setTouchpadConfig(nativeHandle, {
      position: normalizeTouchpadPosition(cfg?.position),
      scale: Number.isFinite(Number(cfg?.scale)) ? Math.max(0.5, Math.min(2.0, Number(cfg.scale))) : 1.0,
      opacity: Number.isFinite(Number(cfg?.opacity)) ? Math.max(0.0, Math.min(0.8, Number(cfg.opacity))) : 0.6,
      enabled: cfg?.enabled !== false,
      previewMs: Number.isFinite(Number(cfg?.previewMs)) ? Math.max(0, Math.trunc(Number(cfg.previewMs))) : 0,
    });
  }
};

const setFullscreen = (fullscreen: boolean) => {
  const binding = getNativePlayerBinding();
  if (binding && nativeHandle) {
    binding.setFullscreen(nativeHandle, !!fullscreen);
  }
};

const toggleFullscreen = () => {
  const binding = getNativePlayerBinding();
  if (!binding || !nativeHandle) return;
  const stats = binding.getStats(nativeHandle);
  binding.setFullscreen(nativeHandle, !(stats?.fullscreen ?? true));
};

const setAutopilotControllerState = (state: any) => {
  if (!streamSession || !streamSessionStarted || !state) return;
  try {
    streamSession.setControllerState(state);
  } catch (error: any) {
    log("setAutopilotControllerState failed", error?.message || String(error));
  }
};

const setAutopilotHumanOverrideHandler = (handler: (() => void) | null) => {
  autopilotHumanOverrideHandler = handler;
};

const focusWindow = () => {
  restoreNativeWindow();
};

const getPerformanceStats = () => {
  const binding = getNativePlayerBinding();
  const nativeStats = binding && nativeHandle ? binding.getStats(nativeHandle) : null;
  let ps5QualityRttMs = 0;
  let rttMs = nativeStats?.rttMs || 0;
  let measuredBitrateMbps = nativeStats?.bitrateMbps || 0;
  let packetLossRatio = nativeStats?.packetLossRatio || 0;

  if (streamSession && typeof streamSession.getPerformanceStats === "function") {
    try {
      const s = streamSession.getPerformanceStats() || {};
      ps5QualityRttMs = Number(s.rtt) || 0;
      rttMs = resolveEffectiveRttMs(ps5QualityRttMs) || rttMs;
      measuredBitrateMbps = Number(s.measuredBitrate) || measuredBitrateMbps;
      packetLossRatio = Number(s.packetLoss) || packetLossRatio;
    } catch {
      // ignore
    }
  } else {
    rttMs = resolveEffectiveRttMs(rttMs);
  }

  const decodeMs = nativeStats?.decodeAvgMs || 0;
  const renderMs = nativeStats?.renderAvgMs || 0;
  const resolution = nativeVideoConfig
    ? `${nativeVideoConfig.width}x${nativeVideoConfig.height}`
    : "--";

  return {
    resolution,
    rtt: rttMs > 0 ? `${rttMs.toFixed(2)} ms` : "--",
    fps: nativeStats && nativeStats.fps > 0 ? nativeStats.fps.toFixed(1) : "--",
    fl: `${nativeStats?.framesLost ?? 0}`,
    pl: `${(packetLossRatio * 100).toFixed(2)} %`,
    br: `${measuredBitrateMbps.toFixed(2)} Mbps`,
    decode: decodeMs > 0 ? `${decodeMs.toFixed(2)} ms` : "--",
    decodeAvailable: true,
    decodeFrames: nativeStats?.decodedFrames ?? 0,
    native: nativeStats
      ? {
          ...nativeStats,
          rttMs,
          measuredBitrateMbps,
          packetLossRatio,
          renderMs,
        }
      : null,
    raw: {
      rttMs,
      measuredBitrateMbps,
      packetLossRatio,
      decodedFps: nativeStats?.fps ?? 0,
      framesLost: nativeStats?.framesLost ?? 0,
      decodeAvgMs: decodeMs,
      decodeFrames: nativeStats?.decodedFrames ?? 0,
    },
  };
};

export const NativeD3d11StreamSessionService = {
  attachMainWindow: (win: BrowserWindow | null | undefined) => {
    mainAppWindow = win && !win.isDestroyed() ? win : null;
  },
  attachStreamWebContents: (wc: WebContents | null | undefined) => {
    streamWebContents = wc && !wc.isDestroyed() ? wc : null;
  },
  isSessionActive: () => !!(nativeHandle || overlayWindow || streamSession),
  startOverlayWindow,
  getPendingConfig: () => pendingNativeStreamConfig,
  setOverlayState,
  startSocketServer: async () => ({ host: "127.0.0.1", port: 0, path: "", reused: false }),
  stopSocketServer: async () => ({ stopped: true }),
  startSession,
  setControllerStateDirect: () => undefined,
  setAutopilotControllerState,
  setAutopilotHumanOverrideHandler,
  getCurrentStreamHost: () => currentStreamHost,
  pressPsButton,
  sendKeyboardCommand,
  setLoginPin,
  setMicrophoneEnabled,
  pushMicrophonePcm,
  triggerNativeGamepadRumble,
  notifyVideoFrameRendered: () => undefined,
  stopSession,
  gotoBedAndStop,
  getPerformanceStats,
  setHudVisible,
  setMuted,
  setBrightness,
  setTouchpadConfig,
  setFullscreen,
  toggleFullscreen,
  focusWindow,
};
