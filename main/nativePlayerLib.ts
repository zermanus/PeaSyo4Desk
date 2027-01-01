import fs from "fs";
import path from "path";

declare const __non_webpack_require__: NodeRequire | undefined;

const runtimeRequire =
  typeof __non_webpack_require__ === "function" ? __non_webpack_require__ : require;

export type NativePlayerCapabilities = {
  available: boolean;
  supported: boolean;
  h264: boolean;
  hevc: boolean;
  hevcHdr: boolean;
  opusMft: boolean;
  tearingSupported: boolean;
  hdrDisplaySupported: boolean;
  refreshRateHz: number;
  adapterName: string;
};

export type NativeWindowBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
  dpi: number;
  minimized: boolean;
  visible: boolean;
  fullscreen: boolean;
};

export type NativeTouchpadConfig = {
  position: "top" | "center" | "bottom";
  scale: number;
  opacity: number;
  enabled?: boolean;
  previewMs?: number;
};

export type NativePlayerConfig = {
  width: number;
  height: number;
  fps: number;
  codec: number;
  fullscreen: boolean;
  allowTearing: boolean;
  showHud: boolean;
  videoFormat: string;
  brightness: number;
  title: string;
  audioChannels: number;
  audioSampleRate: number;
  audioFrameSamples: number;
  enableXInput: boolean;
  enableDualSense?: boolean;
  enableRumble: boolean;
  rumbleIntensity: number;
  isPs5: boolean;
  deadZone: number;
  edgeCompensation: number;
  touchpadPosition?: "top" | "center" | "bottom";
  touchpadScale?: number;
  touchpadOpacity?: number;
  touchpadEnabled?: boolean;
};

export type NativeControllerStateEvent = {
  buttons: number;
  l2State: number;
  r2State: number;
  leftX: number;
  leftY: number;
  rightX: number;
  rightY: number;
  touchIdNext: number;
  touch0Id: number;
  touch0X: number;
  touch0Y: number;
  touch1Id: number;
  touch1X: number;
  touch1Y: number;
  hasTouch: boolean;
};

export type NativePlayerEvent = {
  type:
    | "exit"
    | "menu_requested"
    | "window_bounds"
    | "hud_toggled"
    | "mute_toggled"
    | "fullscreen_toggled"
    | "first_frame"
    | "error";
  value: boolean;
  message?: string;
};

export type NativePlayerStats = {
  fps: number;
  decodedFrames: number;
  presentedFrames: number;
  droppedFrames: number;
  framesLost: number;
  queueAvgMs: number;
  decodeAvgMs: number;
  renderAvgMs: number;
  clientTotalAvgMs: number;
  audioBufferedMs: number;
  audioUnderruns: number;
  audioTrims: number;
  rttMs: number;
  packetLossRatio: number;
  bitrateMbps: number;
  tearingActive: boolean;
  hdrOutputActive: boolean;
  hwDecodeActive: boolean;
  codecName: string;
  width: number;
  height: number;
  refreshRateHz: number;
  xinputConnected: boolean;
  dualsenseConnected: boolean;
  inputRateHz: number;
  hudVisible: boolean;
  muted: boolean;
  fullscreen: boolean;
};

export type NativePlayerBinding = {
  getCapabilities(): Omit<NativePlayerCapabilities, "available">;
  createPlayer(
    config: NativePlayerConfig,
    callbacks: {
      onControllerState?: (state: NativeControllerStateEvent) => void;
      onEvent?: (event: NativePlayerEvent) => void;
    }
  ): unknown;
  start(handle: unknown): boolean;
  stop(handle: unknown): void;
  destroy(handle: unknown): void;
  pushVideoSample(handle: unknown, buffer: Buffer, framesLost?: number): void;
  configureAudio(handle: unknown, config: { channels: number; rate: number; frameSize: number }): boolean;
  pushAudioOpus(handle: unknown, buffer: Buffer): void;
  setRumble(handle: unknown, low: number, high: number, durationMs: number): void;
  setTriggerEffects(
    handle: unknown,
    effects: {
      typeLeft?: number;
      left?: Buffer | Uint8Array | number[];
      typeRight?: number;
      right?: Buffer | Uint8Array | number[];
    }
  ): void;
  setLedColor(handle: unknown, r: number, g: number, b: number): void;
  updateNetStats(
    handle: unknown,
    stats: { rttMs: number; packetLossRatio: number; measuredBitrateMbps: number }
  ): void;
  setHudVisible(handle: unknown, visible: boolean): void;
  setMuted(handle: unknown, muted: boolean): void;
  setFullscreen(handle: unknown, fullscreen: boolean): void;
  setVideoFormat(handle: unknown, format: string): void;
  setBrightness(handle: unknown, brightness: number): void;
  setWindowVisible(handle: unknown, visible: boolean): void;
  focusWindow(handle: unknown): void;
  getWindowBounds(handle: unknown): NativeWindowBounds | null;
  attachOverlayHwnd(handle: unknown, hwndBuffer: Buffer): boolean;
  setOverlayOpen(handle: unknown, open: boolean): void;
  setTouchpadConfig(handle: unknown, config: NativeTouchpadConfig): void;
  getStats(handle: unknown): NativePlayerStats | null;
};

const UNAVAILABLE_CAPS: NativePlayerCapabilities = {
  available: false,
  supported: false,
  h264: false,
  hevc: false,
  hevcHdr: false,
  opusMft: false,
  tearingSupported: false,
  hdrDisplaySupported: false,
  refreshRateHz: 60,
  adapterName: "",
};

let cachedBinding: NativePlayerBinding | null | undefined;
let cachedCapabilities: NativePlayerCapabilities | null = null;

const resolveNativeAddonPath = () => {
  if (process.platform !== "win32" || process.arch !== "x64") {
    return null;
  }

  const fileName = "peasyo-native-player.win32-x64-msvc.node";
  const candidates = [
    path.resolve(String(process.resourcesPath || ""), "app.asar.unpacked", "native-player", "bin", fileName),
    path.resolve(String(process.resourcesPath || ""), "native-player", "bin", fileName),
    path.resolve(__dirname, "..", "native-player", "bin", fileName),
    path.resolve(process.cwd(), "native-player", "bin", fileName),
    path.resolve(__dirname, "..", "..", "native-player", "bin", fileName),
  ];

  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
};

export const getNativePlayerBinding = (): NativePlayerBinding | null => {
  if (cachedBinding !== undefined) {
    return cachedBinding;
  }

  const addonPath = resolveNativeAddonPath();
  if (!addonPath) {
    cachedBinding = null;
    return null;
  }

  try {
    const loaded = runtimeRequire(addonPath) as NativePlayerBinding;
    if (!loaded || typeof loaded.getCapabilities !== "function") {
      cachedBinding = null;
      return null;
    }
    cachedBinding = loaded;
    return cachedBinding;
  } catch (error) {
    console.warn("[nativePlayerLib] Failed to load native addon:", error);
    cachedBinding = null;
    return null;
  }
};

export const isNativePlayerAvailable = (): boolean => {
  return getNativePlayerCapabilities().available;
};

export const getNativePlayerCapabilities = (forceRefresh = false): NativePlayerCapabilities => {
  if (cachedCapabilities && !forceRefresh) {
    return cachedCapabilities;
  }

  const binding = getNativePlayerBinding();
  if (!binding) {
    cachedCapabilities = { ...UNAVAILABLE_CAPS };
    return cachedCapabilities;
  }

  try {
    const caps = binding.getCapabilities();
    cachedCapabilities = {
      available: !!caps?.supported,
      supported: !!caps?.supported,
      h264: !!caps?.h264,
      hevc: !!caps?.hevc,
      hevcHdr: !!caps?.hevcHdr,
      opusMft: !!caps?.opusMft,
      tearingSupported: !!caps?.tearingSupported,
      hdrDisplaySupported: !!caps?.hdrDisplaySupported,
      refreshRateHz: Number(caps?.refreshRateHz) || 60,
      adapterName: String(caps?.adapterName || ""),
    };
  } catch (error) {
    console.warn("[nativePlayerLib] getCapabilities failed:", error);
    cachedCapabilities = { ...UNAVAILABLE_CAPS };
  }

  return cachedCapabilities;
};
