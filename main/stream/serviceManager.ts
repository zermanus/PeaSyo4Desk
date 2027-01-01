import { StreamSessionService as FfmpegStreamSessionService } from "./session";
import { StreamSessionService as WebCodecStreamSessionService } from "./webcodecSession";
import { NativeD3d11StreamSessionService } from "./nativeD3d11Session";
import { getNativePlayerCapabilities, isNativePlayerAvailable } from "../nativePlayerLib";

type StreamSessionMode = "ffmpeg" | "webcodec" | "native";

type SessionService = {
  startSession(data: any): Promise<any>;
  attachStreamWebContents(webContents: any): void;
  startSocketServer(): Promise<any>;
  stopSocketServer(): Promise<any>;
  stopSession(closeSocketServer?: boolean): Promise<any>;
  gotoBedAndStop(closeSocketServer?: boolean): Promise<any>;
  setControllerStateDirect(state: any): void;
  sendKeyboardCommand?(command: any): void;
  setLoginPin?(pin: any): void;
  setMicrophoneEnabled?(enabled: boolean): void;
  pushMicrophonePcm?(data: any): void;
  triggerNativeGamepadRumble?(data: any): any;
  notifyVideoFrameRendered?(sampleId?: number): void;
  getPerformanceStats(): any;
};

const services: Record<StreamSessionMode, SessionService> = {
  ffmpeg: FfmpegStreamSessionService,
  webcodec: WebCodecStreamSessionService,
  native: NativeD3d11StreamSessionService,
};

let activeMode: StreamSessionMode = "ffmpeg";

const resolveMode = (data: any): StreamSessionMode => {
  if (process.platform === "linux") {
    return "webcodec";
  }

  const explicitMode = String(data?.sessionType || data?.stream_renderer || "")
    .trim()
    .toLowerCase();
  if (explicitMode === "native") {
    return isNativePlayerAvailable() ? "native" : "webcodec";
  }
  if (explicitMode === "webcodec") {
    return "webcodec";
  }
  if (explicitMode === "ffmpeg") {
    return "ffmpeg";
  }

  const settingsMode = String(data?.settings?.stream_renderer || "")
    .trim()
    .toLowerCase();
  if (settingsMode === "native") {
    return isNativePlayerAvailable() ? "native" : "webcodec";
  }
  return settingsMode === "webcodec" ? "webcodec" : "ffmpeg";
};

const getActiveService = () => {
  return services[activeMode];
};

export const StreamSessionManager = {
  async startSession(data: any) {
    const nextMode = resolveMode(data);
    if (nextMode !== activeMode) {
      await services[activeMode].stopSession(false).catch(() => undefined);
      activeMode = nextMode;
    }

    return services[activeMode].startSession(data);
  },
  attachStreamWebContents(webContents: any) {
    getActiveService().attachStreamWebContents(webContents);
  },
  startSocketServer() {
    return getActiveService().startSocketServer();
  },
  stopSocketServer() {
    return getActiveService().stopSocketServer();
  },
  stopSession(closeSocketServer = true) {
    return getActiveService().stopSession(closeSocketServer);
  },
  gotoBedAndStop(closeSocketServer = true) {
    return getActiveService().gotoBedAndStop(closeSocketServer);
  },
  setControllerStateDirect(state: any) {
    getActiveService().setControllerStateDirect(state);
  },
  sendKeyboardCommand(command: any) {
    (getActiveService() as any).sendKeyboardCommand(command);
  },
  setLoginPin(pin: any) {
    (getActiveService() as any).setLoginPin(pin);
  },
  setMicrophoneEnabled(enabled: boolean) {
    (getActiveService() as any).setMicrophoneEnabled(enabled);
  },
  pushMicrophonePcm(data: any) {
    (getActiveService() as any).pushMicrophonePcm(data);
  },
  triggerNativeGamepadRumble(data: {
    low?: unknown;
    high?: unknown;
    durationMs?: unknown;
  }) {
    return (getActiveService() as any).triggerNativeGamepadRumble(data);
  },
  notifyVideoFrameRendered(sampleId?: number) {
    (getActiveService() as any).notifyVideoFrameRendered(sampleId);
  },
  getPerformanceStats() {
    return getActiveService().getPerformanceStats();
  },
  getNativeCapabilities() {
    return getNativePlayerCapabilities(true);
  },
  attachMainWindow(win: any) {
    NativeD3d11StreamSessionService.attachMainWindow(win);
  },
  isNativeStreamActive() {
    return activeMode === "native" && NativeD3d11StreamSessionService.isSessionActive();
  },
  async startNativeStreamOverlay(data: any) {
    if (!isNativePlayerAvailable()) {
      throw new Error("Native D3D11 player addon is unavailable on this platform.");
    }
    if (activeMode !== "native") {
      await services[activeMode].stopSession(false).catch(() => undefined);
      activeMode = "native";
    }
    return NativeD3d11StreamSessionService.startOverlayWindow(data);
  },
  async stopAllSessions() {
    const tasks: Array<Promise<unknown>> = [];
    if (NativeD3d11StreamSessionService.isSessionActive()) {
      tasks.push(NativeD3d11StreamSessionService.stopSession().catch(() => undefined));
    }
    if (activeMode !== "native") {
      tasks.push(services[activeMode].stopSession(true).catch(() => undefined));
    }
    await Promise.all(tasks);
  },
  getPendingNativeStreamConfig() {
    return NativeD3d11StreamSessionService.getPendingConfig();
  },
  setNativeOverlayState(opts: { visible?: boolean; clickThrough?: boolean; focus?: boolean }) {
    NativeD3d11StreamSessionService.setOverlayState(opts || {});
  },
  setNativeHudVisible(visible: boolean) {
    if (activeMode === "native") {
      NativeD3d11StreamSessionService.setHudVisible(visible);
    }
  },
  setNativeMuted(muted: boolean) {
    if (activeMode === "native") {
      NativeD3d11StreamSessionService.setMuted(muted);
    }
  },
  setNativeBrightness(percent: number) {
    if (activeMode === "native") {
      NativeD3d11StreamSessionService.setBrightness(percent);
    }
  },
  setNativeTouchpadConfig(cfg: any) {
    if (activeMode === "native") {
      NativeD3d11StreamSessionService.setTouchpadConfig(cfg || {});
    }
  },
  pressNativePsButton(longPress: boolean) {
    if (activeMode === "native") {
      NativeD3d11StreamSessionService.pressPsButton(!!longPress);
    }
  },
  toggleNativeFullscreen() {
    if (activeMode === "native") {
      NativeD3d11StreamSessionService.toggleFullscreen();
    }
  },
  focusNativeWindow() {
    if (activeMode === "native") {
      NativeD3d11StreamSessionService.focusWindow();
    }
  },
};
