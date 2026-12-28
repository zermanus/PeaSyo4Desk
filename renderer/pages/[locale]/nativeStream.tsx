import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/router";
import { useTranslation } from "next-i18next";
import {
  addToast,
  Button,
  Card,
  CardBody,
  Chip,
  Input,
  Modal,
  ModalBody,
  ModalContent,
  ModalFooter,
  ModalHeader,
  Textarea,
} from "@heroui/react";
import Alert from "../../components/Alert";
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
import type { PendingStreamConfig } from "../../common/streamTypes";

type NativeStats = {
  fps?: number;
  decodedFrames?: number;
  presentedFrames?: number;
  droppedFrames?: number;
  framesLost?: number;
  queueAvgMs?: number;
  decodeAvgMs?: number;
  renderAvgMs?: number;
  clientTotalAvgMs?: number;
  audioBufferedMs?: number;
  audioUnderruns?: number;
  audioTrims?: number;
  rttMs?: number;
  packetLossRatio?: number;
  bitrateMbps?: number;
  tearingActive?: boolean;
  hwDecodeActive?: boolean;
  codecName?: string;
  width?: number;
  height?: number;
  refreshRateHz?: number;
  xinputConnected?: boolean;
  hudVisible?: boolean;
  muted?: boolean;
  fullscreen?: boolean;
};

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

function NativeStreamPage() {
  const { t } = useTranslation("stream");
  const router = useRouter();
  const { settings } = useSettings();

  const [connectState, setConnectState] = useState("starting");
  const [statusText, setStatusText] = useState(t("Connecting..."));
  const [stats, setStats] = useState<NativeStats | null>(null);
  const [hudVisible, setHudVisible] = useState(!!settings?.native_hud);
  const [muted, setMuted] = useState(false);
  const [micEnabled, setMicEnabled] = useState(false);
  const [showPinModal, setShowPinModal] = useState(false);
  const [loginPin, setLoginPin] = useState("");
  const [pinIncorrect, setPinIncorrect] = useState(false);
  const [showKeyboardModal, setShowKeyboardModal] = useState(false);
  const [keyboardText, setKeyboardText] = useState("");
  const [sessionAlert, setSessionAlert] = useState<{ title: string; content: string } | null>(null);

  const disconnectingRef = useRef(false);
  const micCaptureRef = useRef<MicrophoneCaptureController | null>(null);
  const micEnabledRef = useRef(false);
  const locale = Array.isArray(router.query.locale)
    ? router.query.locale[0]
    : router.query.locale || "en";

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

  const navigateHome = () => {
    router.push(`/${locale}/home`);
  };

  const handleDisconnect = async () => {
    if (disconnectingRef.current) return;
    disconnectingRef.current = true;
    stopMic(true);
    setConnectState("disconnecting");
    setStatusText(t("Disconnecting..."));
    markStreamDisconnectCooldown();
    await Ipc.send("app", "stopStreamSession").catch(() => undefined);
    navigateHome();
  };

  const handleDisconnectAndStandby = async () => {
    if (disconnectingRef.current) return;
    disconnectingRef.current = true;
    stopMic(true);
    setConnectState("disconnecting");
    setStatusText(t("Disconnecting and putting console into standby..."));
    markStreamDisconnectCooldown();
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
    navigateHome();
  };

  const handleToggleHud = () => {
    const next = !hudVisible;
    setHudVisible(next);
    void Ipc.send("app", "setNativeStreamHud", { visible: next }).catch(() => undefined);
  };

  const handleToggleMute = () => {
    const next = !muted;
    setMuted(next);
    void Ipc.send("app", "setNativeStreamMuted", { muted: next }).catch(() => undefined);
  };

  const handleFocusWindow = () => {
    void Ipc.send("app", "focusNativeStreamWindow").catch(() => undefined);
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

  useEffect(() => {
    let active = true;
    let progressListener: any = null;
    let nativeEventListener: any = null;
    let statsTimer: ReturnType<typeof setInterval> | null = null;

    const start = async () => {
      const raw = window.sessionStorage.getItem(PENDING_STREAM_STORAGE_KEY);
      if (!raw) {
        setConnectState("error");
        setStatusText(t("PendingConfigMissing"));
        return;
      }

      let pendingConfig: PendingStreamConfig;
      try {
        pendingConfig = JSON.parse(raw);
      } catch (err) {
        setConnectState("error");
        setStatusText(t("PendingConfigParseFailed", { error: String(err) }));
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
        return;
      }

      progressListener = Ipc.onRaw?.("stream-progress", (_e, msg) => {
        if (!active || msg?.type !== "remote_progress") return;
        const label = msg.stage ? t(msg.stage) : t("Connecting...");
        const pct = Number.isFinite(Number(msg.progress)) ? ` ${Math.round(Number(msg.progress))}%` : "";
        setStatusText(`${label}${pct}`);
      });

      nativeEventListener = Ipc.onRaw?.("native-stream-event", (_e, msg) => {
        if (!active || !msg) return;

        if (msg.type === "hud_toggled") {
          setHudVisible(!!msg.value);
          return;
        }
        if (msg.type === "mute_toggled") {
          setMuted(!!msg.value);
          return;
        }
        if (msg.type === "exit") {
          if (!disconnectingRef.current) {
            disconnectingRef.current = true;
            stopMic(false);
            markStreamDisconnectCooldown();
            navigateHome();
          }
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

        statsTimer = setInterval(() => {
          Ipc.send("app", "getStreamPerformanceStats")
            .then((res: any) => {
              if (!active || !res) return;
              if (res.native) {
                setStats(res.native);
                setHudVisible(!!res.native.hudVisible);
                setMuted(!!res.native.muted);
              }
            })
            .catch(() => undefined);
        }, 500);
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
      if (statsTimer) clearInterval(statsTimer);
      if (progressListener) Ipc.removeListener("stream-progress", progressListener);
      if (nativeEventListener) Ipc.removeListener("native-stream-event", nativeEventListener);
      stopMic(true);
      if (!disconnectingRef.current) {
        void Ipc.send("app", "stopStreamSession").catch(() => undefined);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const fmt = (v?: number, digits = 1) =>
    Number.isFinite(Number(v)) ? Number(v).toFixed(digits) : "--";

  return (
    <div className="min-h-screen w-screen bg-background p-6 flex items-center justify-center">
      {sessionAlert ? (
        <Alert
          title={sessionAlert.title}
          content={<pre className="whitespace-pre-wrap break-all text-sm">{sessionAlert.content}</pre>}
          onClose={() => void handleDisconnect()}
        />
      ) : null}

      <Card className="w-full max-w-2xl">
        <CardBody className="gap-4 p-6">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h1 className="text-xl font-semibold">{t("Native D3D11 Stream")}</h1>
              <p className="text-sm text-default-500">{statusText}</p>
            </div>
            <div className="flex gap-2">
              <Chip color={connectState === "connected" ? "success" : connectState === "error" ? "danger" : "warning"} variant="flat">
                {connectState}
              </Chip>
              {stats?.tearingActive ? (
                <Chip color="primary" variant="flat">VRR</Chip>
              ) : null}
              {stats?.hwDecodeActive ? (
                <Chip color="secondary" variant="flat">HW</Chip>
              ) : null}
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm">
            <div className="rounded-lg bg-default-100 p-3">
              <div className="text-default-500 text-xs">{t("RTT")}</div>
              <div className="font-mono font-semibold">{fmt(stats?.rttMs)} ms</div>
            </div>
            <div className="rounded-lg bg-default-100 p-3">
              <div className="text-default-500 text-xs">{t("DT")}</div>
              <div className="font-mono font-semibold">{fmt(stats?.decodeAvgMs)} ms</div>
            </div>
            <div className="rounded-lg bg-default-100 p-3">
              <div className="text-default-500 text-xs">{t("Render")}</div>
              <div className="font-mono font-semibold">{fmt(stats?.renderAvgMs)} ms</div>
            </div>
            <div className="rounded-lg bg-default-100 p-3">
              <div className="text-default-500 text-xs">{t("Client Total")}</div>
              <div className="font-mono font-semibold">{fmt(stats?.clientTotalAvgMs)} ms</div>
            </div>
            <div className="rounded-lg bg-default-100 p-3">
              <div className="text-default-500 text-xs">FPS</div>
              <div className="font-mono font-semibold">{fmt(stats?.fps)}</div>
            </div>
            <div className="rounded-lg bg-default-100 p-3">
              <div className="text-default-500 text-xs">{t("Audio Buffer")}</div>
              <div className="font-mono font-semibold">{fmt(stats?.audioBufferedMs, 0)} ms</div>
            </div>
            <div className="rounded-lg bg-default-100 p-3">
              <div className="text-default-500 text-xs">{t("PL")}</div>
              <div className="font-mono font-semibold">{fmt((stats?.packetLossRatio || 0) * 100, 2)}%</div>
            </div>
            <div className="rounded-lg bg-default-100 p-3">
              <div className="text-default-500 text-xs">{t("BT")}</div>
              <div className="font-mono font-semibold">{fmt(stats?.bitrateMbps)} Mbps</div>
            </div>
          </div>

          <div className="rounded-lg bg-default-50 p-3 text-xs text-default-600 leading-relaxed">
            {t("NativeShortcutsHint")}
          </div>

          <div className="flex flex-wrap gap-2 justify-between pt-2">
            <div className="flex flex-wrap gap-2">
              <Button color="primary" onPress={handleFocusWindow}>
                {t("Focus Native Window")}
              </Button>
              <Button variant="flat" onPress={handleToggleHud}>
                {hudVisible ? t("Hide HUD") : t("Show HUD")}
              </Button>
              <Button variant="flat" onPress={handleToggleMute}>
                {muted ? t("Open Audio") : t("Close Audio")}
              </Button>
              <Button variant="flat" onPress={() => void handleToggleMic()}>
                {micEnabled ? t("Close Microphone") : t("Open Microphone")}
              </Button>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button color="warning" variant="flat" onPress={() => void handleDisconnectAndStandby()}>
                {t("Disconnect and standby")}
              </Button>
              <Button color="danger" onPress={() => void handleDisconnect()}>
                {t("Disconnect")}
              </Button>
            </div>
          </div>
        </CardBody>
      </Card>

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

export default NativeStreamPage;

// eslint-disable-next-line react-refresh/only-export-components
export const getStaticProps = makeStaticProperties(["common", "home", "stream"]);

// eslint-disable-next-line react-refresh/only-export-components
export { getStaticPaths };
