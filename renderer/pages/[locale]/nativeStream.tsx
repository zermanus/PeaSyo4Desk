import { useEffect, useRef, useState } from "react";
import { useTranslation } from "next-i18next";
import {
  addToast,
  Button,
  Input,
  Modal,
  ModalBody,
  ModalContent,
  ModalFooter,
  ModalHeader,
  Spinner,
  Textarea,
} from "@heroui/react";
import ActionBar from "../../components/ActionBar";
import Alert from "../../components/Alert";
import BrightnessModal from "../../components/stream/BrightnessModal";
import { useSettings } from "../../context/userContext";
import { getStaticPaths, makeStaticProperties } from "../../lib/get-static";
import Ipc from "../../lib/ipc";
import {
  createMicrophoneCapture,
  type MicrophoneCaptureController,
} from "../../lib/microphoneCapture";
import {
  markStreamDisconnectCooldown,
  PENDING_STREAM_STORAGE_KEY,
} from "../../common/remotePlay";
import {
  BRIGHTNESS_DEFAULT,
  BRIGHTNESS_MAX,
  BRIGHTNESS_MIN,
  TOUCHPAD_OPACITY_DEFAULT,
  TOUCHPAD_OPACITY_MAX,
  TOUCHPAD_OPACITY_MIN,
  TOUCHPAD_SCALE_MAX,
  TOUCHPAD_SCALE_MIN,
} from "../../common/streamConstants";
import type { PendingStreamConfig, TouchpadVerticalPosition } from "../../common/streamTypes";

const NON_ERROR_EVENTS = new Set([
  "connected",
  "holepunch",
  "nickname_received",
  "login_pin_request",
  "keyboard_open",
  "keyboard_text_change",
  "keyboard_remote_close",
  "rumble",
  "trigger_effects",
  "motion_reset",
  "led_color",
  "haptic_intensity",
  "trigger_intensity",
  "haptic_audio",
  "remote_progress",
]);

const normalizeTouchpadPosition = (value: unknown): TouchpadVerticalPosition => {
  const raw = String(value || "center").trim().toLowerCase();
  if (raw === "top" || raw === "bottom") return raw;
  return "center";
};

const clampNumber = (value: unknown, min: number, max: number, fallback: number) => {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, num));
};

function NativeStreamOverlayPage() {
  const { t } = useTranslation("stream");
  const { settings, setSettings } = useSettings();

  const [connectState, setConnectState] = useState("starting");
  const [statusText, setStatusText] = useState(t("Connecting..."));
  const [firstFrameReady, setFirstFrameReady] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [hudVisible, setHudVisible] = useState(!!settings?.native_hud);
  const [muted, setMuted] = useState(false);
  const [micEnabled, setMicEnabled] = useState(false);
  const [brightness, setBrightness] = useState(() =>
    Math.round(clampNumber(settings?.stream_brightness, BRIGHTNESS_MIN, BRIGHTNESS_MAX, BRIGHTNESS_DEFAULT))
  );
  const [brightnessDraft, setBrightnessDraft] = useState(brightness);
  const [showBrightnessModal, setShowBrightnessModal] = useState(false);
  const [disconnectAndStandby, setDisconnectAndStandby] = useState(!!settings?.stream_disconnect_standby);
  const [touchpadPosition, setTouchpadPosition] = useState<TouchpadVerticalPosition>(() =>
    normalizeTouchpadPosition(settings?.stream_touchpad_position)
  );
  const [touchpadScale, setTouchpadScale] = useState(() =>
    clampNumber(settings?.stream_touchpad_scale, TOUCHPAD_SCALE_MIN, TOUCHPAD_SCALE_MAX, 1)
  );
  const [touchpadOpacity, setTouchpadOpacity] = useState(() =>
    clampNumber(
      settings?.stream_touchpad_opacity,
      TOUCHPAD_OPACITY_MIN,
      TOUCHPAD_OPACITY_MAX,
      TOUCHPAD_OPACITY_DEFAULT
    )
  );
  const [showPinModal, setShowPinModal] = useState(false);
  const [loginPin, setLoginPin] = useState("");
  const [pinIncorrect, setPinIncorrect] = useState(false);
  const [showKeyboardModal, setShowKeyboardModal] = useState(false);
  const [keyboardText, setKeyboardText] = useState("");
  const [sessionAlert, setSessionAlert] = useState<{ title: string; content: string } | null>(null);

  const disconnectingRef = useRef(false);
  const micCaptureRef = useRef<MicrophoneCaptureController | null>(null);
  const micEnabledRef = useRef(false);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const showBrightnessModalRef = useRef(showBrightnessModal);
  showBrightnessModalRef.current = showBrightnessModal;

  useEffect(() => {
    setHudVisible(!!settings?.native_hud);
    const nextBrightness = Math.round(
      clampNumber(settings?.stream_brightness, BRIGHTNESS_MIN, BRIGHTNESS_MAX, BRIGHTNESS_DEFAULT)
    );
    setBrightness(nextBrightness);
    if (!showBrightnessModalRef.current) {
      setBrightnessDraft(nextBrightness);
    }
    setDisconnectAndStandby(!!settings?.stream_disconnect_standby);
    setTouchpadPosition(normalizeTouchpadPosition(settings?.stream_touchpad_position));
    setTouchpadScale(
      clampNumber(settings?.stream_touchpad_scale, TOUCHPAD_SCALE_MIN, TOUCHPAD_SCALE_MAX, 1)
    );
    setTouchpadOpacity(
      clampNumber(
        settings?.stream_touchpad_opacity,
        TOUCHPAD_OPACITY_MIN,
        TOUCHPAD_OPACITY_MAX,
        TOUCHPAD_OPACITY_DEFAULT
      )
    );
  }, [
    settings?.native_hud,
    settings?.stream_brightness,
    settings?.stream_disconnect_standby,
    settings?.stream_touchpad_position,
    settings?.stream_touchpad_scale,
    settings?.stream_touchpad_opacity,
  ]);

  const stopMic = (notify = true) => {
    const cap = micCaptureRef.current;
    micCaptureRef.current = null;
    micEnabledRef.current = false;
    cap?.stop();
    setMicEnabled(false);
    if (notify) {
      Ipc.sendStreamMicrophoneEnabled(false);
    }
  };

  const persistSettingPatch = (patch: Record<string, unknown>) => {
    const next = {
      ...(settingsRef.current || {}),
      ...patch,
    };
    setSettings(next as any);
  };

  const pushTouchpadConfig = (
    position: TouchpadVerticalPosition,
    scale: number,
    opacity: number,
    previewMs = 3000
  ) => {
    void Ipc.send("app", "setNativeStreamTouchpad", {
      position,
      scale,
      opacity,
      enabled: true,
      previewMs,
    }).catch(() => undefined);
  };

  const handleDisconnect = async () => {
    if (disconnectingRef.current) return;
    disconnectingRef.current = true;
    stopMic(true);
    setConnectState("disconnecting");
    setStatusText(t("Disconnecting..."));
    markStreamDisconnectCooldown();
    if (disconnectAndStandby && connectState === "connected") {
      try {
        await Ipc.send("app", "gotoBedAndStopStreamSession");
      } catch (error: any) {
        addToast({
          title: t("Failed to put console into standby."),
          description: error?.message || String(error),
          color: "danger",
        });
        await Ipc.send("app", "stopStreamSession").catch(() => undefined);
      }
      return;
    }
    await Ipc.send("app", "stopStreamSession").catch(() => undefined);
  };

  const handleTogglePerformance = () => {
    const next = !hudVisible;
    setHudVisible(next);
    void Ipc.send("app", "setNativeStreamHud", { visible: next }).catch(() => undefined);
  };

  const handlePressPs = () => {
    void Ipc.send("app", "pressNativePsButton", { longPress: false }).catch(() => undefined);
  };

  const handleLongPressPs = () => {
    void Ipc.send("app", "pressNativePsButton", { longPress: true }).catch(() => undefined);
  };

  const handleToggleMute = () => {
    const next = !muted;
    setMuted(next);
    void Ipc.send("app", "setNativeStreamMuted", { muted: next }).catch(() => undefined);
  };

  const handleToggleMic = async () => {
    if (micEnabledRef.current) {
      stopMic(true);
      return;
    }
    const capture = createMicrophoneCapture({
      onFrame: (frame) => {
        if (!micEnabledRef.current) return;
        Ipc.sendStreamMicrophonePcm(new Uint8Array(frame.buffer, frame.byteOffset, frame.byteLength));
      },
    });
    try {
      await capture.start();
      micCaptureRef.current = capture;
      micEnabledRef.current = true;
      setMicEnabled(true);
      Ipc.sendStreamMicrophoneEnabled(true);
    } catch {
      capture.stop();
      stopMic(true);
    }
  };

  const handleOpenBrightness = () => {
    setBrightnessDraft(brightness);
    setShowBrightnessModal(true);
  };

  const handleBrightnessChange = (value: number | number[]) => {
    const next = Math.round(
      clampNumber(Array.isArray(value) ? value[0] : value, BRIGHTNESS_MIN, BRIGHTNESS_MAX, BRIGHTNESS_DEFAULT)
    );
    setBrightnessDraft(next);
    void Ipc.send("app", "setNativeStreamBrightness", { brightness: next }).catch(() => undefined);
  };

  const handleBrightnessConfirm = () => {
    setBrightness(brightnessDraft);
    persistSettingPatch({ stream_brightness: brightnessDraft });
    void Ipc.send("app", "setNativeStreamBrightness", { brightness: brightnessDraft }).catch(() => undefined);
    setShowBrightnessModal(false);
  };

  const handleBrightnessReset = () => {
    setBrightnessDraft(BRIGHTNESS_DEFAULT);
    void Ipc.send("app", "setNativeStreamBrightness", { brightness: BRIGHTNESS_DEFAULT }).catch(() => undefined);
  };

  const handleBrightnessClose = () => {
    void Ipc.send("app", "setNativeStreamBrightness", { brightness }).catch(() => undefined);
    setBrightnessDraft(brightness);
    setShowBrightnessModal(false);
  };

  const handleDisconnectStandbyChange = (enabled: boolean) => {
    setDisconnectAndStandby(enabled);
    persistSettingPatch({ stream_disconnect_standby: enabled });
  };

  const handleTouchpadPositionChange = (position: TouchpadVerticalPosition) => {
    setTouchpadPosition(position);
    persistSettingPatch({ stream_touchpad_position: position });
    pushTouchpadConfig(position, touchpadScale, touchpadOpacity, 3000);
  };

  const handleTouchpadScaleChange = (value: number | number[]) => {
    const next = clampNumber(
      Array.isArray(value) ? value[0] : value,
      TOUCHPAD_SCALE_MIN,
      TOUCHPAD_SCALE_MAX,
      1
    );
    setTouchpadScale(next);
    persistSettingPatch({ stream_touchpad_scale: next });
    pushTouchpadConfig(touchpadPosition, next, touchpadOpacity, 3000);
  };

  const handleTouchpadOpacityChange = (value: number | number[]) => {
    const next = clampNumber(
      Array.isArray(value) ? value[0] : value,
      TOUCHPAD_OPACITY_MIN,
      TOUCHPAD_OPACITY_MAX,
      TOUCHPAD_OPACITY_DEFAULT
    );
    setTouchpadOpacity(next);
    persistSettingPatch({ stream_touchpad_opacity: next });
    pushTouchpadConfig(touchpadPosition, touchpadScale, next, 3000);
  };

  const handlePinConfirm = () => {
    const normalized = loginPin.replace(/\D/g, "");
    if (!normalized) return;
    Ipc.sendStreamLoginPin(normalized);
    setShowPinModal(false);
    setLoginPin("");
    setPinIncorrect(false);
  };

  const handleKeyboardAccept = () => {
    Ipc.sendStreamKeyboardCommand({ action: "setText", text: keyboardText });
    Ipc.sendStreamKeyboardCommand({ action: "accept" });
    setShowKeyboardModal(false);
    setKeyboardText("");
  };

  const handleKeyboardReject = () => {
    Ipc.sendStreamKeyboardCommand({ action: "reject" });
    setShowKeyboardModal(false);
    setKeyboardText("");
  };

  // Transparent background for owned overlay BrowserWindow
  useEffect(() => {
    document.documentElement.classList.add("native-overlay-transparent");
    return () => {
      document.documentElement.classList.remove("native-overlay-transparent");
    };
  }, []);

  // Automatically hide overlay during pure gameplay so D3D11 stays on Independent Flip + VRR
  useEffect(() => {
    const hasBlockingUi =
      drawerOpen || showBrightnessModal || showPinModal || showKeyboardModal || !!sessionAlert;
    const showConnecting = !firstFrameReady && connectState === "starting";

    if (hasBlockingUi) {
      void Ipc.send("app", "setNativeOverlayState", {
        visible: true,
        clickThrough: false,
        focus: true,
      }).catch(() => undefined);
    } else if (showConnecting) {
      void Ipc.send("app", "setNativeOverlayState", {
        visible: true,
        clickThrough: true,
        focus: false,
      }).catch(() => undefined);
    } else {
      void Ipc.send("app", "setNativeOverlayState", {
        visible: false,
        clickThrough: false,
        focus: false,
      }).catch(() => undefined);
    }
  }, [
    drawerOpen,
    showBrightnessModal,
    showPinModal,
    showKeyboardModal,
    sessionAlert,
    firstFrameReady,
    connectState,
  ]);

  // Allow Escape / F1 inside the focused overlay to close the ActionBar drawer cleanly
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (showPinModal || showKeyboardModal || showBrightnessModal || sessionAlert) {
        return;
      }
      if (event.key === "Escape" || event.key === "F1") {
        if (drawerOpen) {
          event.preventDefault();
          setDrawerOpen(false);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [drawerOpen, showPinModal, showKeyboardModal, showBrightnessModal, sessionAlert]);

  useEffect(() => {
    let active = true;
    let progressListener: any = null;
    let nativeEventListener: any = null;

    const start = async () => {
      let pendingConfig: PendingStreamConfig | null = null;
      try {
        const fromMain = await Ipc.send("app", "getPendingNativeStreamConfig").catch(() => null);
        if (fromMain && typeof fromMain === "object") {
          pendingConfig = fromMain as PendingStreamConfig;
        }
      } catch {
        // ignore
      }
      if (!pendingConfig) {
        const raw = window.sessionStorage.getItem(PENDING_STREAM_STORAGE_KEY);
        if (raw) {
          try {
            pendingConfig = JSON.parse(raw);
          } catch (err) {
            setConnectState("error");
            setStatusText(t("PendingConfigParseFailed", { error: String(err) }));
            setSessionAlert({
              title: t("Session error"),
              content: String(err),
            });
            return;
          }
        }
      }

      if (!pendingConfig) {
        setConnectState("error");
        setStatusText(t("PendingConfigMissing"));
        setSessionAlert({
          title: t("Session error"),
          content: t("PendingConfigMissing"),
        });
        return;
      }

      const streamHost =
        pendingConfig?.streamHost ||
        pendingConfig?.consoleInfo?.parsedRemoteHost ||
        pendingConfig?.consoleInfo?.remoteHost ||
        pendingConfig?.consoleInfo?.host ||
        "";

      if (!streamHost) {
        setConnectState("error");
        setStatusText(t("StreamHostMissing"));
        setSessionAlert({
          title: t("Session error"),
          content: t("StreamHostMissing"),
        });
        return;
      }

      progressListener = Ipc.onRaw?.("stream-progress", (_e, msg) => {
        if (!active || msg?.type !== "remote_progress") return;
        const label = msg.stage ? t(msg.stage) : t("Connecting...");
        const pct = Number.isFinite(Number(msg.progress))
          ? ` ${Math.round(Number(msg.progress))}%`
          : "";
        setStatusText(`${label}${pct}`);
      });

      nativeEventListener = Ipc.onRaw?.("native-stream-event", (_e, msg) => {
        if (!active || !msg) return;

        if (msg.type === "toggle_menu") {
          setDrawerOpen((prev) => !prev);
          return;
        }
        if (msg.type === "first_frame") {
          setFirstFrameReady(true);
          return;
        }
        if (msg.type === "hud_toggled") {
          setHudVisible(!!msg.value);
          return;
        }
        if (msg.type === "mute_toggled") {
          setMuted(!!msg.value);
          return;
        }
        if (msg.type === "error") {
          setConnectState("error");
          setSessionAlert({
            title: t("Session error"),
            content: String(msg.message || "Native D3D11 error."),
          });
          return;
        }
        if (msg.type === "session_event") {
          const name = String(msg.name || "");
          const ev = msg.event || {};
          if (name === "connected") {
            setConnectState("connected");
            setStatusText(t("Connected"));
          } else if (name === "login_pin_request") {
            setPinIncorrect(!!(ev.pinIncorrect ?? ev.pin_incorrect));
            setShowPinModal(true);
          } else if (name === "keyboard_open") {
            setKeyboardText(String(ev.text || ""));
            setShowKeyboardModal(true);
          } else if (name === "keyboard_text_change") {
            setKeyboardText(String(ev.text || ""));
          } else if (name === "keyboard_remote_close") {
            setShowKeyboardModal(false);
          } else if (name === "quit") {
            if (!disconnectingRef.current) {
              setConnectState("error");
              setSessionAlert({
                title: t("Session error"),
                content: `${t("ReasonLabel")}: ${String(ev.reasonName || ev.reason || "-")}`,
              });
            }
          } else if (name && !NON_ERROR_EVENTS.has(name)) {
            setConnectState("error");
            setSessionAlert({
              title: t("Session error"),
              content: JSON.stringify(ev, null, 2),
            });
          }
        }
      });

      try {
        const loginInfo = await Ipc.send("app", "getCachedPsnLoginInfo").catch(() => null);
        await Ipc.send("app", "startStreamSession", {
          streamHost,
          isRemote: !!pendingConfig?.isRemote,
          autoRemote: !!pendingConfig?.autoRemote,
          consoleInfo: pendingConfig?.consoleInfo || {},
          loginInfo: loginInfo || undefined,
          sessionType: "native",
        });
      } catch (err: any) {
        if (!active) return;
        setConnectState("error");
        setStatusText(t("StartSessionFailedWithReason", { reason: err?.message || String(err) }));
        setSessionAlert({
          title: t("Session error"),
          content: err?.message || String(err),
        });
      }
    };

    void start();

    return () => {
      active = false;
      if (progressListener) Ipc.removeListener("stream-progress", progressListener);
      if (nativeEventListener) Ipc.removeListener("native-stream-event", nativeEventListener);
      stopMic(true);
      if (!disconnectingRef.current) {
        void Ipc.send("app", "stopStreamSession").catch(() => undefined);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const showConnecting = !firstFrameReady && connectState === "starting" && !sessionAlert;

  return (
    <div className="fixed inset-0 bg-transparent pointer-events-none select-none overflow-hidden">
      {showConnecting ? (
        <div className="fixed inset-0 flex items-center justify-center bg-transparent">
          <div className="flex items-center gap-3 rounded-xl bg-black/70 px-5 py-3 text-sm text-white backdrop-blur-md">
            <Spinner size="sm" color="primary" />
            <span>{statusText}</span>
          </div>
        </div>
      ) : null}

      {sessionAlert ? (
        <div className="pointer-events-auto">
          <Alert
            title={sessionAlert.title}
            content={<pre className="whitespace-pre-wrap break-all text-sm">{sessionAlert.content}</pre>}
            onClose={() => void handleDisconnect()}
          />
        </div>
      ) : null}

      <div className="pointer-events-auto">
        <ActionBar
          open={drawerOpen}
          hideTriggerButton
          connectState={connectState}
          audioMuted={muted}
          microphoneEnabled={micEnabled}
          brightnessLabel={t("Brightness")}
          disconnectAndStandby={disconnectAndStandby}
          touchpadPosition={touchpadPosition}
          touchpadScale={touchpadScale}
          touchpadOpacity={touchpadOpacity}
          onDrawerOpenChange={setDrawerOpen}
          onTogglePerformance={handleTogglePerformance}
          onPressPs={handlePressPs}
          onLongPressPs={handleLongPressPs}
          onAudio={handleToggleMute}
          onMicrophone={() => void handleToggleMic()}
          onAdjustBrightness={handleOpenBrightness}
          onDisconnect={() => void handleDisconnect()}
          onDisconnectAndStandbyChange={handleDisconnectStandbyChange}
          onTouchpadPositionChange={handleTouchpadPositionChange}
          onTouchpadScaleChange={handleTouchpadScaleChange}
          onTouchpadOpacityChange={handleTouchpadOpacityChange}
        />
      </div>

      <BrightnessModal
        show={showBrightnessModal}
        brightness={brightnessDraft}
        min={BRIGHTNESS_MIN}
        max={BRIGHTNESS_MAX}
        onBrightnessChange={handleBrightnessChange}
        onClose={handleBrightnessClose}
        onConfirm={handleBrightnessConfirm}
        onReset={handleBrightnessReset}
      />

      <Modal isOpen={showPinModal} placement="center" onClose={() => void handleDisconnect()}>
        <ModalContent>
          <>
            <ModalHeader>{t("Login PIN")}</ModalHeader>
            <ModalBody>
              <Input
                autoFocus
                value={loginPin}
                label={t("Login PIN")}
                isInvalid={pinIncorrect}
                errorMessage={pinIncorrect ? t("Login PIN incorrect") : undefined}
                inputMode="numeric"
                maxLength={8}
                onValueChange={(v) => setLoginPin(v.replace(/\D/g, ""))}
              />
            </ModalBody>
            <ModalFooter>
              <Button variant="flat" onPress={() => void handleDisconnect()}>
                {t("Exit")}
              </Button>
              <Button color="primary" isDisabled={loginPin.length < 1} onPress={handlePinConfirm}>
                {t("Confirm")}
              </Button>
            </ModalFooter>
          </>
        </ModalContent>
      </Modal>

      <Modal isOpen={showKeyboardModal} hideCloseButton placement="center">
        <ModalContent>
          <>
            <ModalHeader>{t("Remote keyboard input")}</ModalHeader>
            <ModalBody>
              <Textarea
                autoFocus
                minRows={3}
                value={keyboardText}
                label={t("Text")}
                onValueChange={(v) => {
                  setKeyboardText(v);
                  Ipc.sendStreamKeyboardCommand({ action: "setText", text: v });
                }}
              />
            </ModalBody>
            <ModalFooter>
              <Button variant="flat" onPress={handleKeyboardReject}>
                {t("Exit remote keyboard")}
              </Button>
              <Button color="primary" onPress={handleKeyboardAccept}>
                {t("Confirm")}
              </Button>
            </ModalFooter>
          </>
        </ModalContent>
      </Modal>
    </div>
  );
}

export default NativeStreamOverlayPage;

// eslint-disable-next-line react-refresh/only-export-components
export const getStaticProps = makeStaticProperties(["common", "home", "stream"]);

// eslint-disable-next-line react-refresh/only-export-components
export { getStaticPaths };
