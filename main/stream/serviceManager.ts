import { StreamSessionService as FfmpegStreamSessionService } from "./session";
import { StreamSessionService as WebCodecStreamSessionService } from "./webcodecSession";

type StreamSessionMode = "ffmpeg" | "webcodec";

type SessionService = typeof FfmpegStreamSessionService;

const services: Record<StreamSessionMode, SessionService> = {
  ffmpeg: FfmpegStreamSessionService,
  webcodec: WebCodecStreamSessionService,
};

let activeMode: StreamSessionMode = "ffmpeg";
let savedAutopilotHumanInputHandler: Parameters<
  SessionService["setAutopilotHumanInputHandler"]
>[0] = null;
let savedHumanInputObserver: Parameters<
  SessionService["setHumanInputObserver"]
>[0] = null;
let savedVideoFrameObserver: Parameters<
  SessionService["setVideoFrameObserver"]
>[0] = null;
let savedTriggerEffectsObserver: Parameters<
  SessionService["setTriggerEffectsObserver"]
>[0] = null;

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
      services[activeMode].setAutopilotHumanInputHandler(null);
      services[activeMode].setHumanInputObserver(null);
      services[activeMode].setVideoFrameObserver(null);
      services[activeMode].setTriggerEffectsObserver(null);
      await services[activeMode].stopSession(false).catch(() => undefined);
      activeMode = nextMode;
      services[activeMode].setAutopilotHumanInputHandler(savedAutopilotHumanInputHandler);
      services[activeMode].setHumanInputObserver(savedHumanInputObserver);
      services[activeMode].setVideoFrameObserver(savedVideoFrameObserver);
      services[activeMode].setTriggerEffectsObserver(savedTriggerEffectsObserver);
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
  setAutopilotControllerState(state: any) {
    getActiveService().setAutopilotControllerState(state);
  },
  setAutopilotHumanInputHandler(
    handler: Parameters<SessionService["setAutopilotHumanInputHandler"]>[0]
  ) {
    savedAutopilotHumanInputHandler = handler;
    services[activeMode].setAutopilotHumanInputHandler(handler);
  },
  setHumanInputObserver(
    observer: Parameters<SessionService["setHumanInputObserver"]>[0]
  ) {
    savedHumanInputObserver = observer;
    services[activeMode].setHumanInputObserver(observer);
  },
  setVideoFrameObserver(
    observer: Parameters<SessionService["setVideoFrameObserver"]>[0]
  ) {
    savedVideoFrameObserver = observer;
    services[activeMode].setVideoFrameObserver(observer);
  },
  setTriggerEffectsObserver(
    observer: Parameters<SessionService["setTriggerEffectsObserver"]>[0]
  ) {
    savedTriggerEffectsObserver = observer;
    services[activeMode].setTriggerEffectsObserver(observer);
  },
  getCurrentStreamHost() {
    return getActiveService().getCurrentStreamHost();
  },
  getVideoTransportInfo() {
    return getActiveService().getVideoTransportInfo();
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
