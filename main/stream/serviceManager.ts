import { StreamSessionService as FfmpegStreamSessionService } from "./session";
import { StreamSessionService as WebCodecStreamSessionService } from "./webcodecSession";

type StreamSessionMode = "ffmpeg" | "webcodec";

type SessionService = typeof FfmpegStreamSessionService;

const services: Record<StreamSessionMode, SessionService> = {
  ffmpeg: FfmpegStreamSessionService,
  webcodec: WebCodecStreamSessionService,
};

let activeMode: StreamSessionMode = "ffmpeg";
let savedAutopilotHumanOverrideHandler: (() => void) | null = null;

const resolveMode = (data: any): StreamSessionMode => {
  if (process.platform === "linux") {
    return "webcodec";
  }

  const explicitMode = String(data?.sessionType || data?.stream_renderer || "")
    .trim()
    .toLowerCase();
  if (explicitMode === "webcodec") {
    return "webcodec";
  }

  const settingsMode = String(data?.settings?.stream_renderer || "")
    .trim()
    .toLowerCase();
  return settingsMode === "webcodec" ? "webcodec" : "ffmpeg";
};

const getActiveService = () => {
  return services[activeMode];
};

export const StreamSessionManager = {
  async startSession(data: any) {
    const nextMode = resolveMode(data);
    if (nextMode !== activeMode) {
      services[activeMode].setAutopilotHumanOverrideHandler(null);
      await services[activeMode].stopSession(false).catch(() => undefined);
      activeMode = nextMode;
      services[activeMode].setAutopilotHumanOverrideHandler(
        savedAutopilotHumanOverrideHandler
      );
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
  getActiveMode(): StreamSessionMode {
    return activeMode;
  },
  isSessionActive(): boolean {
    return getActiveService().getActiveStreamRunning();
  },
  setAutopilotControllerState(state: any) {
    getActiveService().setAutopilotControllerState(state);
  },
  setAutopilotHumanOverrideHandler(handler: (() => void) | null) {
    savedAutopilotHumanOverrideHandler = handler;
    services[activeMode].setAutopilotHumanOverrideHandler(handler);
  },
  setVideoFrameCaptureEnabled(enabled: boolean) {
    getActiveService().setVideoFrameCaptureEnabled(enabled);
  },
  captureLatestVideoFrame() {
    return getActiveService().captureLatestVideoFrame();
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
};
