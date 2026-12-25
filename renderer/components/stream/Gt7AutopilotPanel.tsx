import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "next-i18next";
import {
  addToast,
  Button,
  Chip,
  Input,
  Radio,
  RadioGroup,
  Switch,
  Tab,
  Tabs,
} from "@heroui/react";
import Ipc from "../../lib/ipc";

type HeartbeatMode = "B" | "~" | "C" | "A";

type TrackProfileSummary = {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  carCode: number;
  totalLengthM: number;
  demoDurationMs: number;
  pointCount: number;
  isStandingStart: boolean;
  packetFormat: string;
  hasSteeringField: boolean;
  steeringSignCorrelation: number;
  bestLapTimeSec?: number | null;
};

type AutopilotConfig = {
  ps5Host: string;
  heartbeatMode: HeartbeatMode;
  goldTargetSec: number;
  steeringGain: number;
  speedScale: number;
  latencyCompMs: number;
  invertSteering: boolean;
  autoShift: boolean;
  shiftButtonLayout: "r1_l1" | "cross_square";
  autoRetry: boolean;
  startEntryMode: "paused_on_retry" | "auto_pause_retry" | "wait_in_place";
  pauseRetryDpadRightCount: number;
  finishRetryDpadOffset: number;
  retryPreset: "auto" | "cross_retry" | "options_retry";
  enableOptimizer: boolean;
  maxOffTrackM: number;
  tcsSlipThreshold: number;
  absSlipThreshold: number;
};

type AutopilotStatus = {
  mode: "idle" | "recording_demo" | "auto_gold";
  phase: string;
  telemetryConnected: boolean;
  packetHz: number;
  packetFormat: string;
  heartbeatMode: HeartbeatMode;
  ps5Host: string;
  activeProfileId: string | null;
  activeProfileName: string | null;
  carCode: number;
  speedKmh: number;
  rpm: number;
  gear: number;
  progressM: number;
  totalLengthM: number;
  lateralErrorM: number;
  headingErrorDeg: number;
  vRefKmh: number;
  cmdSteer: number;
  cmdThrottle: number;
  cmdBrake: number;
  measuredLatencyMs: number | null;
  latencyJitterMs: number | null;
  attemptCount: number;
  bestLapTimeSec: number | null;
  lastLapTimeSec: number | null;
  goldTargetSec: number;
  recordingPoints: number;
  recordingDistanceM: number;
  recordingDurationSec: number;
  recordingAutoLoopDetected: boolean;
  flagsHex: string;
  steeringSignWarning: boolean;
  humanOverrideTriggered: boolean;
  lastError: string | null;
  optimizerGeneration: number;
  config: AutopilotConfig;
  logFilePath: string;
  recentLogs: string[];
};

type Gt7AutopilotPanelProps = {
  connectState?: string;
  streamHost?: string;
  onClose: () => void;
};

const PHASE_COLOR_MAP: Record<
  string,
  "default" | "primary" | "secondary" | "success" | "warning" | "danger"
> = {
  disconnected: "default",
  telemetry_only: "primary",
  recording_wait_motion: "warning",
  recording_active: "danger",
  sync_restart: "secondary",
  waiting_reset: "warning",
  waiting_start: "warning",
  launching: "secondary",
  driving: "primary",
  finished: "success",
  failed: "danger",
  retrying: "warning",
  gold_achieved: "success",
};

const formatSec = (val: number | null | undefined) => {
  if (val === null || val === undefined || !Number.isFinite(val)) return "--";
  return `${val.toFixed(2)}s`;
};

export default function Gt7AutopilotPanel(props: Gt7AutopilotPanelProps) {
  const { t } = useTranslation("stream");
  const [collapsed, setCollapsed] = useState(false);
  const [activeTab, setActiveTab] = useState<string>("demo");
  const [showTuning, setShowTuning] = useState(false);
  const [autoScrollLogs, setAutoScrollLogs] = useState(true);

  const [status, setStatus] = useState<AutopilotStatus | null>(null);
  const [profiles, setProfiles] = useState<TrackProfileSummary[]>([]);

  // Local editable form fields
  const [ps5Host, setPs5Host] = useState(props.streamHost || "");
  const [heartbeatMode, setHeartbeatMode] = useState<HeartbeatMode>("B");
  const [profileName, setProfileName] = useState("License-Test-1");
  const [goldTargetText, setGoldTargetText] = useState("30.00");
  const [steeringGainText, setSteeringGainText] = useState("1.00");
  const [speedScaleText, setSpeedScaleText] = useState("1.00");
  const [latencyCompText, setLatencyCompText] = useState("45");
  const [maxOffTrackText, setMaxOffTrackText] = useState("8.5");
  const [pauseRetryRightText, setPauseRetryRightText] = useState("1");
  const [finishRetryOffsetText, setFinishRetryOffsetText] = useState("0");

  const logBoxRef = useRef<HTMLDivElement | null>(null);
  const initializedRef = useRef(false);

  const refreshProfiles = useCallback(async () => {
    try {
      const list = (await Ipc.send("gt7", "listProfiles")) as TrackProfileSummary[];
      if (Array.isArray(list)) {
        setProfiles(list);
      }
    } catch {
      // ignore
    }
  }, []);

  const syncFormFromConfig = useCallback(
    (cfg: AutopilotConfig | undefined, hostFallback?: string) => {
      if (!cfg) return;
      if (!initializedRef.current) {
        setPs5Host(cfg.ps5Host || hostFallback || props.streamHost || "");
        setHeartbeatMode(cfg.heartbeatMode || "B");
        setGoldTargetText(String(cfg.goldTargetSec ?? 30));
        setSteeringGainText(String(cfg.steeringGain ?? 1));
        setSpeedScaleText(String(cfg.speedScale ?? 1));
        setLatencyCompText(String(cfg.latencyCompMs ?? 45));
        setMaxOffTrackText(String(cfg.maxOffTrackM ?? 8.5));
        setPauseRetryRightText(String(cfg.pauseRetryDpadRightCount ?? 1));
        setFinishRetryOffsetText(String(cfg.finishRetryDpadOffset ?? 0));
        initializedRef.current = true;
      }
    },
    [props.streamHost]
  );

  useEffect(() => {
    if (props.streamHost && !ps5Host) {
      setPs5Host(props.streamHost);
    }
  }, [props.streamHost, ps5Host]);

  useEffect(() => {
    let active = true;

    Ipc.send("gt7", "getStatus")
      .then((res: any) => {
        if (!active || !res) return;
        setStatus(res as AutopilotStatus);
        syncFormFromConfig(res.config, res.ps5Host);
      })
      .catch(() => undefined);

    refreshProfiles();

    const listener = Ipc.onRaw?.("gt7-autopilot-status", (_event, payload) => {
      if (!active || !payload) return;
      const snap = payload as AutopilotStatus;
      setStatus(snap);
      syncFormFromConfig(snap.config, snap.ps5Host);
    });

    return () => {
      active = false;
      if (listener) {
        Ipc.removeListener("gt7-autopilot-status", listener);
      }
    };
  }, [refreshProfiles, syncFormFromConfig]);

  useEffect(() => {
    if (autoScrollLogs && activeTab === "logs" && logBoxRef.current) {
      logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
    }
  }, [status?.recentLogs, activeTab, autoScrollLogs]);

  const stopEventLeak = (e: React.SyntheticEvent) => {
    e.stopPropagation();
  };

  const handleConnectTelemetry = async () => {
    const res: any = await Ipc.send("gt7", "connectTelemetry", {
      ps5Host: ps5Host.trim(),
      heartbeatMode,
    });
    if (!res?.ok) {
      addToast({
        title: "GT7 UDP",
        description: res?.error || "Failed to start UDP telemetry",
        color: "danger",
      });
    }
  };

  const handleDisconnectTelemetry = async () => {
    await Ipc.send("gt7", "disconnectTelemetry");
  };

  const handleStartDemo = async () => {
    const res: any = await Ipc.send("gt7", "startDemoRecording", {
      name: profileName.trim() || "GT7 Demo",
      ps5Host: ps5Host.trim(),
      heartbeatMode,
    });
    if (!res?.ok) {
      addToast({
        title: t("GT7 Autopilot"),
        description: res?.error || "Failed to start recording",
        color: "danger",
      });
    }
  };

  const handleStopDemo = async (save: boolean) => {
    const res: any = await Ipc.send("gt7", "stopDemoRecording", { save });
    if (save) {
      if (res?.ok && res?.profile) {
        addToast({
          title: t("GT7 Autopilot"),
          description: `Saved: ${res.profile.name} (${res.profile.totalLengthM}m)`,
          color: "success",
        });
        await refreshProfiles();
        setActiveTab("gold");
      } else {
        addToast({
          title: t("GT7 Autopilot"),
          description: res?.error || "Failed to save demo profile",
          color: "warning",
        });
      }
    }
  };

  const handleSelectProfile = async (profileId: string) => {
    const res: any = await Ipc.send("gt7", "selectProfile", { profileId });
    if (res?.ok) {
      addToast({
        title: t("GT7 Autopilot"),
        description: `Selected profile`,
        color: "primary",
      });
    }
  };

  const handleDeleteProfile = async (profileId: string) => {
    await Ipc.send("gt7", "deleteProfile", { profileId });
    await refreshProfiles();
  };

  const handleStartAutoGold = async () => {
    const targetSec = Number(goldTargetText);
    const res: any = await Ipc.send("gt7", "startAutoGold", {
      profileId: status?.activeProfileId || undefined,
      goldTargetSec: Number.isFinite(targetSec) && targetSec > 0 ? targetSec : 30,
      ps5Host: ps5Host.trim(),
    });
    if (!res?.ok) {
      addToast({
        title: t("GT7 Autopilot"),
        description: res?.error || "Failed to start Auto-Gold",
        color: "danger",
      });
    }
  };

  const handleStopAutoGold = async () => {
    await Ipc.send("gt7", "stopAutoGold");
  };

  const handleUpdateConfig = async (partial: Partial<AutopilotConfig>) => {
    await Ipc.send("gt7", "updateConfig", partial);
  };

  const handleApplyTuning = async () => {
    const steeringGain = Number(steeringGainText);
    const speedScale = Number(speedScaleText);
    const latencyCompMs = Number(latencyCompText);
    const maxOffTrackM = Number(maxOffTrackText);
    const goldTargetSec = Number(goldTargetText);
    const pauseRetryDpadRightCount = Number(pauseRetryRightText);
    const finishRetryDpadOffset = Number(finishRetryOffsetText);

    await handleUpdateConfig({
      ...(Number.isFinite(goldTargetSec) && goldTargetSec > 0 ? { goldTargetSec } : {}),
      ...(Number.isFinite(steeringGain) ? { steeringGain } : {}),
      ...(Number.isFinite(speedScale) ? { speedScale } : {}),
      ...(Number.isFinite(latencyCompMs) ? { latencyCompMs } : {}),
      ...(Number.isFinite(maxOffTrackM) ? { maxOffTrackM } : {}),
      ...(Number.isFinite(pauseRetryDpadRightCount) ? { pauseRetryDpadRightCount } : {}),
      ...(Number.isFinite(finishRetryDpadOffset) ? { finishRetryDpadOffset } : {}),
    });
    addToast({
      title: t("GT7 Autopilot"),
      description: "Parameters applied",
      color: "success",
    });
  };

  const handleResetOptimizer = async () => {
    await Ipc.send("gt7", "resetOptimizer", {
      profileId: status?.activeProfileId || undefined,
    });
    await refreshProfiles();
    addToast({
      title: t("GT7 Autopilot"),
      description: "Optimizer reset to baseline",
      color: "warning",
    });
  };

  const handleOpenLogsFolder = async () => {
    const res: any = await Ipc.send("gt7", "openLogsFolder");
    if (!res?.ok) {
      addToast({
        title: "GT7 Logs",
        description: res?.error || "Failed to open logs folder",
        color: "danger",
      });
    }
  };

  const handleExportBundle = async () => {
    const res: any = await Ipc.send("gt7", "exportDiagnosticBundle");
    if (res?.ok && res?.filePath) {
      addToast({
        title: "GT7 Diagnostic Export",
        description: res.filePath,
        color: "success",
      });
    }
  };

  const phase = status?.phase || "disconnected";
  const phaseColor = PHASE_COLOR_MAP[phase] || "default";
  const progressPct =
    status && status.totalLengthM > 0
      ? Math.min(100, (status.progressM / status.totalLengthM) * 100)
      : 0;

  if (collapsed) {
    return (
      <div
        className="fixed left-3 top-3 z-40 flex items-center gap-2 rounded-xl border border-white/15 bg-black/75 px-3 py-1.5 text-xs text-white backdrop-blur-md"
        onPointerDown={stopEventLeak}
        onClick={stopEventLeak}
        onKeyDown={stopEventLeak}
      >
        <Chip size="sm" color={phaseColor} variant="flat">
          {phase}
        </Chip>
        <span className="font-mono">
          {status?.telemetryConnected ? `${status.packetHz}Hz` : "NO UDP"}
        </span>
        <span className="font-mono">{status?.speedKmh.toFixed(0) ?? 0}km/h</span>
        <span className="font-mono">G{status?.gear ?? 0}</span>
        {status?.mode === "auto_gold" ? (
          <>
            <span className="font-mono">{progressPct.toFixed(0)}%</span>
            <span className="font-mono">
              ey:{status.lateralErrorM.toFixed(2)}m
            </span>
            <Button
              size="sm"
              color="danger"
              className="h-6 min-w-0 px-2 text-xs"
              onPress={handleStopAutoGold}
            >
              STOP
            </Button>
          </>
        ) : null}
        <Button
          size="sm"
          variant="flat"
          className="h-6 min-w-0 px-2 text-xs text-white"
          onPress={() => setCollapsed(false)}
        >
          Expand
        </Button>
      </div>
    );
  }

  return (
    <div
      className="fixed left-3 top-3 z-40 flex max-h-[88vh] w-[420px] max-w-[95vw] flex-col overflow-hidden rounded-2xl border border-white/15 bg-zinc-950/90 text-xs text-white shadow-2xl backdrop-blur-md"
      onPointerDown={stopEventLeak}
      onClick={stopEventLeak}
      onKeyDown={stopEventLeak}
    >
      {/* Header & Live Telemetry Strip */}
      <div className="flex items-center justify-between border-b border-white/10 px-3 py-2">
        <div className="flex items-center gap-2">
          <span className="text-sm font-semibold">{t("GT7 Autopilot")}</span>
          <Chip size="sm" color={phaseColor} variant="flat">
            {phase}
          </Chip>
        </div>
        <div className="flex items-center gap-1">
          <Button
            size="sm"
            variant="light"
            className="h-6 min-w-0 px-2 text-xs text-zinc-300"
            onPress={() => setCollapsed(true)}
          >
            HUD
          </Button>
          <Button
            size="sm"
            variant="light"
            className="h-6 min-w-0 px-2 text-xs text-zinc-300"
            onPress={props.onClose}
          >
            ×
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-5 gap-1 border-b border-white/10 bg-black/40 px-3 py-1.5 font-mono text-[11px] text-zinc-200">
        <div>
          <span className="text-zinc-500">UDP </span>
          {status?.telemetryConnected
            ? `${status.packetHz}Hz/${status.packetFormat}`
            : "OFF"}
        </div>
        <div>
          <span className="text-zinc-500">SPD </span>
          {status?.speedKmh.toFixed(0) ?? 0}
        </div>
        <div>
          <span className="text-zinc-500">G </span>
          {status?.gear ?? 0}
        </div>
        <div>
          <span className="text-zinc-500">ey </span>
          {status?.lateralErrorM.toFixed(2) ?? "0.00"}m
        </div>
        <div>
          <span className="text-zinc-500">RTT </span>
          {status?.measuredLatencyMs !== null && status?.measuredLatencyMs !== undefined
            ? `${status.measuredLatencyMs.toFixed(0)}ms`
            : "--"}
        </div>
      </div>

      {status?.steeringSignWarning ? (
        <div className="bg-amber-600/30 px-3 py-1 text-[11px] text-amber-200">
          Steering sign mismatch detected! Try enabling &quot;Invert Steering&quot; in Auto-Gold tuning.
        </div>
      ) : null}

      {status?.humanOverrideTriggered ? (
        <div className="bg-red-600/30 px-3 py-1 text-[11px] text-red-200">
          Human input override triggered — autopilot released control.
        </div>
      ) : null}

      {status?.lastError ? (
        <div className="bg-red-900/50 px-3 py-1 text-[11px] text-red-200">
          {status.lastError}
        </div>
      ) : null}

      {/* Tabs Body */}
      <div className="flex-1 overflow-y-auto px-3 py-2">
        <Tabs
          selectedKey={activeTab}
          onSelectionChange={(key) => setActiveTab(String(key))}
          size="sm"
          fullWidth
          variant="bordered"
        >
          {/* Tab 1: Demo Recording */}
          <Tab key="demo" title={t("GT7 Demo")}>
            <div className="flex flex-col gap-2.5 pt-2">
              <div className="flex gap-2">
                <Input
                  size="sm"
                  label="PS5 IP"
                  placeholder="192.168.1.x"
                  value={ps5Host}
                  onValueChange={setPs5Host}
                />
                <div className="flex shrink-0 items-end gap-1 pb-0.5">
                  {status?.telemetryConnected ? (
                    <Button
                      size="sm"
                      color="default"
                      variant="flat"
                      onPress={handleDisconnectTelemetry}
                    >
                      {t("GT7 Disconnect")}
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      color="primary"
                      variant="flat"
                      onPress={handleConnectTelemetry}
                    >
                      {t("GT7 Connect")}
                    </Button>
                  )}
                </div>
              </div>

              <div className="rounded-lg border border-white/10 p-2">
                <RadioGroup
                  label="UDP Heartbeat Format"
                  orientation="horizontal"
                  size="sm"
                  value={heartbeatMode}
                  onValueChange={(v) => setHeartbeatMode(v as HeartbeatMode)}
                >
                  <Radio value="B">B (316B)</Radio>
                  <Radio value="~">~ (344B)</Radio>
                  <Radio value="C">C (368B)</Radio>
                  <Radio value="A">A (296B)</Radio>
                </RadioGroup>
              </div>

              <Input
                size="sm"
                label={t("GT7 Profile Name")}
                value={profileName}
                onValueChange={setProfileName}
              />

              {status?.mode === "recording_demo" ? (
                <div className="flex flex-col gap-2 rounded-lg border border-amber-500/40 bg-amber-950/30 p-2">
                  <div className="flex items-center justify-between font-mono text-[11px]">
                    <span>Pts: {status.recordingPoints}</span>
                    <span>Dist: {status.recordingDistanceM.toFixed(1)}m</span>
                    <span>Dur: {status.recordingDurationSec.toFixed(1)}s</span>
                  </div>
                  <div className="font-mono text-[10px] text-zinc-300">
                    carCode={status.carCode} | flags={status.flagsHex} | fmt={status.packetFormat}
                  </div>
                  {status.recordingAutoLoopDetected ? (
                    <div className="text-[11px] text-emerald-300">
                      Loop jump detected automatically — ready to save!
                    </div>
                  ) : null}
                  <div className="flex gap-2">
                    <Button
                      size="sm"
                      color="success"
                      className="flex-1"
                      onPress={() => handleStopDemo(true)}
                    >
                      {t("GT7 Save Demo")}
                    </Button>
                    <Button
                      size="sm"
                      variant="flat"
                      color="danger"
                      onPress={() => handleStopDemo(false)}
                    >
                      Cancel
                    </Button>
                  </div>
                </div>
              ) : (
                <Button
                  size="sm"
                  color="warning"
                  onPress={handleStartDemo}
                  className="w-full"
                >
                  {t("GT7 Record Demo")}
                </Button>
              )}

              <div className="mt-1">
                <div className="mb-1 flex items-center justify-between text-[11px] text-zinc-400">
                  <span>{t("GT7 Saved Profiles")} ({profiles.length})</span>
                  <Button
                    size="sm"
                    variant="light"
                    className="h-5 min-w-0 px-1.5 text-[10px] text-zinc-300"
                    onPress={refreshProfiles}
                  >
                    Refresh
                  </Button>
                </div>
                <div className="flex max-h-40 flex-col gap-1 overflow-y-auto">
                  {profiles.length === 0 ? (
                    <div className="rounded border border-white/5 p-2 text-center text-zinc-500">
                      No profiles yet. Record a Gold Demonstration replay first.
                    </div>
                  ) : (
                    profiles.map((p) => {
                      const isActive = p.id === status?.activeProfileId;
                      return (
                        <div
                          key={p.id}
                          className={`flex items-center justify-between rounded-lg border px-2 py-1.5 ${
                            isActive
                              ? "border-primary bg-primary/15"
                              : "border-white/10 bg-white/5"
                          }`}
                        >
                          <div
                            className="flex-1 cursor-pointer"
                            onClick={() => handleSelectProfile(p.id)}
                          >
                            <div className="font-medium text-white">{p.name}</div>
                            <div className="font-mono text-[10px] text-zinc-400">
                              {p.totalLengthM.toFixed(0)}m | demo {(p.demoDurationMs / 1000).toFixed(2)}s | best {formatSec(p.bestLapTimeSec)} | r={p.steeringSignCorrelation.toFixed(2)}
                            </div>
                          </div>
                          <Button
                            size="sm"
                            variant="light"
                            color="danger"
                            className="h-6 min-w-0 px-2 text-[11px]"
                            onPress={() => handleDeleteProfile(p.id)}
                          >
                            Del
                          </Button>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            </div>
          </Tab>

          {/* Tab 2: Auto-Gold */}
          <Tab key="gold" title={t("GT7 Auto-Gold")}>
            <div className="flex flex-col gap-2.5 pt-2">
              <div className="rounded-lg border border-white/10 bg-white/5 p-2">
                <div className="text-[11px] text-zinc-400">Active Profile</div>
                <div className="font-medium text-white">
                  {status?.activeProfileName || "None selected"}
                </div>
                <div className="mt-1 grid grid-cols-3 gap-1 font-mono text-[11px] text-zinc-300">
                  <div>Len: {status?.totalLengthM.toFixed(0) ?? 0}m</div>
                  <div>Attempt: {status?.attemptCount ?? 0}</div>
                  <div>Gen: {status?.optimizerGeneration ?? 0}</div>
                  <div>Best: {formatSec(status?.bestLapTimeSec)}</div>
                  <div>Last: {formatSec(status?.lastLapTimeSec)}</div>
                  <div>Prog: {progressPct.toFixed(0)}%</div>
                </div>
              </div>

              <Input
                size="sm"
                type="number"
                step="0.01"
                label={t("GT7 Gold Target")}
                value={goldTargetText}
                onValueChange={setGoldTargetText}
              />

              <div className="rounded-lg border border-white/10 p-2">
                <RadioGroup
                  label="Start Entry Mode"
                  orientation="horizontal"
                  size="sm"
                  value={status?.config.startEntryMode || "paused_on_retry"}
                  onValueChange={(v) =>
                    handleUpdateConfig({
                      startEntryMode: v as
                        | "paused_on_retry"
                        | "auto_pause_retry"
                        | "wait_in_place",
                    })
                  }
                >
                  <Radio value="paused_on_retry">{t("GT7 Start Paused Retry")}</Radio>
                  <Radio value="auto_pause_retry">{t("GT7 Start Auto Pause")}</Radio>
                  <Radio value="wait_in_place">{t("GT7 Start Wait")}</Radio>
                </RadioGroup>
                <div className="mt-1 text-[10px] text-zinc-400">
                  {(status?.config.startEntryMode || "paused_on_retry") ===
                  "paused_on_retry"
                    ? "Pause in-game with cursor highlighted on Retry, then click Start Auto-Gold."
                    : status?.config.startEntryMode === "auto_pause_retry"
                    ? "Automatically presses Options → D-Pad Right → Cross to restart from a deterministic state."
                    : "Waits passively until the car enters the start zone with active race flags."}
                </div>
              </div>

              {status?.mode === "auto_gold" ? (
                <Button
                  size="sm"
                  color="danger"
                  className="w-full font-semibold"
                  onPress={handleStopAutoGold}
                >
                  {t("GT7 Stop Auto-Gold")}
                </Button>
              ) : (
                <Button
                  size="sm"
                  color="success"
                  className="w-full font-semibold"
                  onPress={handleStartAutoGold}
                  isDisabled={!status?.activeProfileId}
                >
                  {t("GT7 Start Auto-Gold")}
                </Button>
              )}

              <div className="rounded-lg bg-zinc-900/70 px-2 py-1.5 text-[10px] text-zinc-400">
                Safety: Move any physical stick or press any controller button to immediately take back manual control.
              </div>

              <div className="flex items-center justify-between">
                <span className="text-[11px] text-zinc-400">
                  Controller & Optimizer Tuning
                </span>
                <Button
                  size="sm"
                  variant="light"
                  className="h-6 min-w-0 px-2 text-[11px]"
                  onPress={() => setShowTuning((prev) => !prev)}
                >
                  {showTuning ? "Hide" : "Show"}
                </Button>
              </div>

              {showTuning ? (
                <div className="flex flex-col gap-2 rounded-lg border border-white/10 p-2">
                  <div className="grid grid-cols-2 gap-2">
                    <Input
                      size="sm"
                      type="number"
                      step="0.05"
                      label="Steer Gain"
                      value={steeringGainText}
                      onValueChange={setSteeringGainText}
                    />
                    <Input
                      size="sm"
                      type="number"
                      step="0.02"
                      label="Speed Scale"
                      value={speedScaleText}
                      onValueChange={setSpeedScaleText}
                    />
                    <Input
                      size="sm"
                      type="number"
                      step="5"
                      label="Latency Comp (ms)"
                      value={latencyCompText}
                      onValueChange={setLatencyCompText}
                    />
                    <Input
                      size="sm"
                      type="number"
                      step="0.5"
                      label="Max Off-Track (m)"
                      value={maxOffTrackText}
                      onValueChange={setMaxOffTrackText}
                    />
                    <Input
                      size="sm"
                      type="number"
                      step="1"
                      label="Pause→Retry Right Steps"
                      value={pauseRetryRightText}
                      onValueChange={setPauseRetryRightText}
                    />
                    <Input
                      size="sm"
                      type="number"
                      step="1"
                      label="Finish Retry D-Pad Offset"
                      value={finishRetryOffsetText}
                      onValueChange={setFinishRetryOffsetText}
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-2 pt-1">
                    <Switch
                      size="sm"
                      isSelected={!!status?.config.invertSteering}
                      onValueChange={(v) => handleUpdateConfig({ invertSteering: v })}
                    >
                      Invert Steer
                    </Switch>
                    <Switch
                      size="sm"
                      isSelected={status?.config.autoShift !== false}
                      onValueChange={(v) => handleUpdateConfig({ autoShift: v })}
                    >
                      Auto MT Shift
                    </Switch>
                    <Switch
                      size="sm"
                      isSelected={status?.config.autoRetry !== false}
                      onValueChange={(v) => handleUpdateConfig({ autoRetry: v })}
                    >
                      Auto Retry
                    </Switch>
                    <Switch
                      size="sm"
                      isSelected={status?.config.enableOptimizer !== false}
                      onValueChange={(v) => handleUpdateConfig({ enableOptimizer: v })}
                    >
                      Residual AI Opt
                    </Switch>
                  </div>

                  <RadioGroup
                    label="MT Shift Buttons"
                    orientation="horizontal"
                    size="sm"
                    value={status?.config.shiftButtonLayout || "cross_square"}
                    onValueChange={(v) =>
                      handleUpdateConfig({
                        shiftButtonLayout: v as "r1_l1" | "cross_square",
                      })
                    }
                  >
                    <Radio value="r1_l1">R1 / L1</Radio>
                    <Radio value="cross_square">× / □</Radio>
                  </RadioGroup>

                  <RadioGroup
                    label="Retry Macro"
                    orientation="horizontal"
                    size="sm"
                    value={status?.config.retryPreset || "auto"}
                    onValueChange={(v) =>
                      handleUpdateConfig({
                        retryPreset: v as "auto" | "cross_retry" | "options_retry",
                      })
                    }
                  >
                    <Radio value="auto">Auto</Radio>
                    <Radio value="cross_retry">Cross</Radio>
                    <Radio value="options_retry">Options</Radio>
                  </RadioGroup>

                  <div className="flex gap-2">
                    <Button
                      size="sm"
                      color="primary"
                      variant="flat"
                      className="flex-1"
                      onPress={handleApplyTuning}
                    >
                      Apply Params
                    </Button>
                    <Button
                      size="sm"
                      color="warning"
                      variant="flat"
                      onPress={handleResetOptimizer}
                    >
                      Reset AI
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>
          </Tab>

          {/* Tab 3: Diagnostic Logs */}
          <Tab key="logs" title={t("GT7 Logs")}>
            <div className="flex flex-col gap-2 pt-2">
              <div className="flex items-center justify-between gap-2">
                <Button
                  size="sm"
                  variant="flat"
                  className="flex-1"
                  onPress={handleOpenLogsFolder}
                >
                  {t("GT7 Open Logs")}
                </Button>
                <Button
                  size="sm"
                  color="primary"
                  variant="flat"
                  className="flex-1"
                  onPress={handleExportBundle}
                >
                  {t("GT7 Export Bundle")}
                </Button>
              </div>
              <div className="flex items-center justify-between text-[10px] text-zinc-400">
                <span className="truncate">{status?.logFilePath || ""}</span>
                <Switch
                  size="sm"
                  isSelected={autoScrollLogs}
                  onValueChange={setAutoScrollLogs}
                >
                  Tail
                </Switch>
              </div>
              <div
                ref={logBoxRef}
                className="h-56 overflow-y-auto rounded-lg border border-white/10 bg-black/70 p-2 font-mono text-[10px] leading-relaxed text-zinc-200"
              >
                {(status?.recentLogs || []).length === 0 ? (
                  <div className="text-zinc-500">No logs yet.</div>
                ) : (
                  status?.recentLogs.map((line, idx) => (
                    <div key={idx} className="whitespace-pre-wrap break-all">
                      {line}
                    </div>
                  ))
                )}
              </div>
            </div>
          </Tab>
        </Tabs>
      </div>
    </div>
  );
}
