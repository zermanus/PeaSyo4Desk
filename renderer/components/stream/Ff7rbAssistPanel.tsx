import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "next-i18next";
import {
  addToast,
  Button,
  Chip,
  Select,
  SelectItem,
  Slider,
  Switch,
  Tab,
  Tabs,
} from "@heroui/react";
import Ipc from "../../lib/ipc";
import { CRUNCH_ROIS, type CrunchButton } from "../../lib/ff7rbWebVision";

type PianoSongSummary = {
  id: string;
  title: string;
  isBuiltin: boolean;
  totalNotes: number;
  durationSec: number;
  startOffsetMs: number;
};

type PianoConfig = {
  selectedSongId: string;
  leadOffsetMs: number;
  noteHoldMs: number;
  autoPressCross: boolean;
  songStartOffsetsMs: Record<string, number>;
};

type PianoStatus = {
  state: "idle" | "starting" | "playing" | "finished" | "aborted";
  songId: string;
  songTitle: string;
  noteIndex: number;
  totalNotes: number;
  elapsedSec: number;
  durationSec: number;
  leadOffsetMs: number;
  songStartOffsetMs: number;
  liveAdjustMs: number;
  lastError: string | null;
  config: PianoConfig;
  songs: PianoSongSummary[];
};

type CrunchRoiStats = {
  button: CrunchButton;
  yellow: number;
  green: number;
  cyan: number;
  yellowCx: number | null;
  yellowCy: number | null;
  greenCx: number | null;
  greenCy: number | null;
  cyanCx: number | null;
  cyanCy: number | null;
  innerCyan: number;
};

type CrunchVisionSnapshot = {
  timestampMs: number;
  width: number;
  height: number;
  format: string;
  rois: Record<CrunchButton, CrunchRoiStats>;
  torsoWhiteNorm: number;
  totalCyan: number;
  totalYellow: number;
  totalGreen: number;
  detectedQteButton: CrunchButton | null;
  detectedQteKind: "yellow" | "green" | null;
  activeCyanButton: CrunchButton | null;
  uiVisible: boolean;
};

type CrunchPathPreset =
  | "auto"
  | "hourglass_r1_l1_r2_l2"
  | "hourglass_l1_r1_l2_r2"
  | "ccw_square"
  | "cw_square";

type CrunchConfig = {
  mode: "auto_vision" | "gamepad_semi";
  pathPreset: CrunchPathPreset;
  greenHalfValue: number;
  greenHalfSetDigitalBit: boolean;
  greenFullThreshold: number;
  minBeatMs: number;
  initialBeatMs: number;
  safetyMarginMs: number;
  mashHz: number;
  beatPulseMs: number;
  showDebugOverlay: boolean;
  enableGamepadToggleCombo: boolean;
};

type CrunchStatus = {
  active: boolean;
  mode: "auto_vision" | "gamepad_semi";
  phase: string;
  sequence: CrunchButton[];
  sequenceLearned: boolean;
  currentIndex: number;
  currentTarget: CrunchButton;
  pendingQteButton: CrunchButton | null;
  pendingQteKind: "yellow" | "green" | null;
  estBeatMs: number;
  beatCount: number;
  repCount: number;
  yellowCount: number;
  greenCount: number;
  lastPressedButton: CrunchButton | null;
  visionActive: boolean;
  videoInfo: {
    mode: string;
    width: number;
    height: number;
    format: string;
    isHdr: boolean;
  };
  lastVision: CrunchVisionSnapshot | null;
  lastError: string | null;
  config: CrunchConfig;
};

export type Ff7rbAssistStatus = {
  activeTab: "piano" | "crunch";
  activeFeature: "none" | "piano" | "crunch";
  rttMs: number;
  piano: PianoStatus;
  crunch: CrunchStatus;
  recentLogs: string[];
};

export function Ff7rbVisionOverlay({ status }: { status: Ff7rbAssistStatus | null }) {
  if (!status?.crunch?.config?.showDebugOverlay) {
    return null;
  }
  const snap = status.crunch.lastVision;
  const target = status.crunch.currentTarget;

  return (
    <div className="pointer-events-none absolute inset-0 z-20 overflow-hidden">
      {CRUNCH_ROIS.map((box) => {
        const roi = snap?.rois?.[box.button];
        const isTarget = status.crunch.active && target === box.button;
        const isYellow = snap?.detectedQteButton === box.button && snap?.detectedQteKind === "yellow";
        const isGreen = snap?.detectedQteButton === box.button && snap?.detectedQteKind === "green";
        const borderColor = isYellow
          ? "#facc15"
          : isGreen
            ? "#22c55e"
            : isTarget
              ? "#38bdf8"
              : "rgba(255,255,255,0.4)";

        return (
          <div
            key={box.button}
            style={{
              position: "absolute",
              left: `${box.x0 * 100}%`,
              top: `${box.y0 * 100}%`,
              width: `${(box.x1 - box.x0) * 100}%`,
              height: `${(box.y1 - box.y0) * 100}%`,
              border: `2px dashed ${borderColor}`,
              backgroundColor: isYellow
                ? "rgba(250,204,21,0.12)"
                : isGreen
                  ? "rgba(34,197,94,0.12)"
                  : "transparent",
            }}
          >
            <div className="bg-black/65 px-1.5 py-0.5 font-mono text-[11px] leading-tight text-white">
              <span className="font-bold">{box.button}</span>{" "}
              <span className="text-sky-300">C:{roi?.cyan ?? 0}</span>{" "}
              <span className="text-yellow-300">Y:{roi?.yellow ?? 0}</span>{" "}
              <span className="text-emerald-300">G:{roi?.green ?? 0}</span>
              {(roi?.innerCyan ?? 0) > 0 ? (
                <span className="text-cyan-200"> iC:{roi?.innerCyan}</span>
              ) : null}
            </div>
          </div>
        );
      })}

      {/* Dynamic centroids for active Green / Yellow rings */}
      {snap
        ? CRUNCH_ROIS.map((box) => {
            const roi = snap.rois[box.button];
            if (!roi) return null;
            const dots: Array<{ cx: number; cy: number; color: string; key: string }> = [];
            if (roi.green >= 20 && roi.greenCx !== null && roi.greenCy !== null) {
              dots.push({ cx: roi.greenCx, cy: roi.greenCy, color: "#22c55e", key: `${box.button}-g` });
            }
            if (roi.yellow >= 25 && roi.yellowCx !== null && roi.yellowCy !== null) {
              dots.push({ cx: roi.yellowCx, cy: roi.yellowCy, color: "#facc15", key: `${box.button}-y` });
            }
            return dots.map((d) => (
              <div
                key={d.key}
                style={{
                  position: "absolute",
                  left: `${d.cx * 100}%`,
                  top: `${d.cy * 100}%`,
                  width: 14,
                  height: 14,
                  borderRadius: 9999,
                  border: `2px solid ${d.color}`,
                  transform: "translate(-50%, -50%)",
                }}
              />
            ));
          })
        : null}

      <div className="absolute left-3 top-3 rounded bg-black/70 px-2 py-1 font-mono text-xs text-white">
        {status.crunch.phase} | {status.crunch.sequence.join("→")} | {status.crunch.estBeatMs}ms
      </div>
    </div>
  );
}

type Ff7rbAssistPanelProps = {
  connectState?: string;
  onClose: () => void;
  onStatusUpdate?: (status: Ff7rbAssistStatus) => void;
};

const PRESET_OPTIONS: Array<{ key: CrunchPathPreset; label: string }> = [
  { key: "auto", label: "Auto Learn" },
  { key: "hourglass_r1_l1_r2_l2", label: "R1→L1→R2→L2 (8)" },
  { key: "hourglass_l1_r1_l2_r2", label: "L1→R1→L2→R2 (8)" },
  { key: "ccw_square", label: "L2→L1→R1→R2 (□)" },
  { key: "cw_square", label: "L2→R2→R1→L1 (□)" },
];

export default function Ff7rbAssistPanel({
  connectState,
  onClose,
  onStatusUpdate,
}: Ff7rbAssistPanelProps) {
  const { t } = useTranslation("stream");
  const [status, setStatus] = useState<Ff7rbAssistStatus | null>(null);
  const [minimized, setMinimized] = useState(false);

  const applyStatus = useCallback(
    (next: Ff7rbAssistStatus | null | undefined) => {
      if (!next) return;
      setStatus(next);
      onStatusUpdate?.(next);
    },
    [onStatusUpdate]
  );

  useEffect(() => {
    let mounted = true;
    Ipc.send("ff7rb", "getStatus")
      .then((res: any) => {
        if (mounted) applyStatus(res);
      })
      .catch(() => undefined);

    const listener = (_event: any, payload: any) => {
      if (mounted) applyStatus(payload);
    };
    const handle = Ipc.onRaw("ff7rb-assist-status", listener);

    return () => {
      mounted = false;
      if (handle) {
        Ipc.removeListener("ff7rb-assist-status", handle);
      }
    };
  }, [applyStatus]);

  const callAction = useCallback(
    async (action: string, params: Record<string, any> = {}, successToast?: string) => {
      try {
        const res: any = await Ipc.send("ff7rb", action, params);
        if (res?.piano && res?.crunch) {
          applyStatus(res);
        } else if (res?.status?.piano) {
          applyStatus(res.status);
        }
        if (successToast) {
          addToast({ title: successToast, color: "success" });
        }
        return res;
      } catch (err: any) {
        addToast({
          title: String(err?.message || err || "Action failed"),
          color: "danger",
        });
        return null;
      }
    },
    [applyStatus]
  );

  const isConnected = connectState === "connected";
  const activeTab = status?.activeTab || "piano";
  const piano = status?.piano;
  const crunch = status?.crunch;

  const isAnyActive = status?.activeFeature !== "none";

  // Compact corner pill mode for ROG Ally 7" screen
  if (minimized) {
    return (
      <div className="fixed left-3 top-3 z-40 flex items-center gap-2 rounded-full border border-white/20 bg-black/80 px-3 py-1.5 text-xs text-white shadow-lg backdrop-blur-md">
        <span
          className={`h-2 w-2 rounded-full ${
            isAnyActive ? "animate-pulse bg-emerald-400" : "bg-default-400"
          }`}
        />
        <span className="font-medium">
          {status?.activeFeature === "piano"
            ? `${t("Piano")} ${piano?.noteIndex ?? 0}/${piano?.totalNotes ?? 0}`
            : status?.activeFeature === "crunch"
              ? `${t("Crunch")} ${crunch?.phase ?? ""} (${crunch?.currentTarget ?? "-"})`
              : t("FF7R Assist")}
        </span>
        {isAnyActive ? (
          <Button
            size="sm"
            color="danger"
            variant="flat"
            className="h-6 min-w-0 px-2 text-xs"
            onPress={() =>
              callAction(status?.activeFeature === "piano" ? "stopPiano" : "stopCrunch")
            }
          >
            {t("Stop")}
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="light"
          className="h-6 min-w-0 px-2 text-xs text-white"
          onPress={() => setMinimized(false)}
        >
          {t("Expand")}
        </Button>
      </div>
    );
  }

  return (
    <div className="fixed left-3 top-3 z-40 flex max-h-[calc(100vh-1.5rem)] w-[350px] max-w-[calc(100vw-1.5rem)] flex-col overflow-hidden rounded-xl border border-white/15 bg-content1/95 text-xs text-foreground shadow-2xl backdrop-blur-md">
      {/* Header */}
      <div className="flex shrink-0 items-center justify-between border-b border-default-200 px-3 py-2">
        <div className="flex items-center gap-2">
          <span className="text-sm font-semibold">{t("FF7R Assist")}</span>
          {status?.rttMs ? (
            <Chip size="sm" variant="flat" className="h-5 text-[10px]">
              RTT {Math.round(status.rttMs)}ms
            </Chip>
          ) : null}
        </div>
        <div className="flex items-center gap-1">
          <Button
            size="sm"
            variant="light"
            className="h-6 min-w-0 px-2 text-xs"
            onPress={() => setMinimized(true)}
          >
            {t("Mini")}
          </Button>
          <Button
            size="sm"
            variant="light"
            className="h-6 min-w-0 px-2 text-xs"
            onPress={onClose}
          >
            ✕
          </Button>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex-1 overflow-y-auto p-3">
        <Tabs
          fullWidth
          size="sm"
          selectedKey={activeTab}
          onSelectionChange={(key) => {
            if (key === "piano" || key === "crunch") {
              callAction("setActiveTab", { tab: key });
            }
          }}
        >
          {/* ================= Auto Piano Tab ================= */}
          <Tab key="piano" title={t("Auto Piano")}>
            <div className="flex flex-col gap-3 pt-2">
              <div className="text-[11px] text-default-500">
                {t("PianoTip")}
              </div>

              <div className="flex items-end gap-2">
                <Select
                  size="sm"
                  label={t("Song")}
                  className="flex-1"
                  selectedKeys={piano?.config?.selectedSongId ? [piano.config.selectedSongId] : []}
                  onSelectionChange={(keys) => {
                    const first = Array.from(keys)[0];
                    if (typeof first === "string") {
                      callAction("updatePianoConfig", { selectedSongId: first });
                    }
                  }}
                >
                  {(piano?.songs || []).map((song) => (
                    <SelectItem key={song.id} textValue={song.title}>
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span>{song.title}</span>
                        <span className="text-[10px] text-default-400">
                          {song.totalNotes}n · {Math.round(song.durationSec)}s
                        </span>
                      </div>
                    </SelectItem>
                  ))}
                </Select>
                <Button
                  size="sm"
                  variant="flat"
                  className="h-12 shrink-0 px-2.5"
                  onPress={() => callAction("importSongCsv")}
                >
                  {t("Import CSV")}
                </Button>
              </div>

              {/* Start / Stop */}
              <div className="flex gap-2">
                {piano?.state === "starting" || piano?.state === "playing" ? (
                  <Button
                    color="danger"
                    className="flex-1 font-semibold"
                    onPress={() => callAction("stopPiano")}
                  >
                    {t("Stop")} ({piano.noteIndex}/{piano.totalNotes})
                  </Button>
                ) : (
                  <Button
                    color="primary"
                    className="flex-1 font-semibold"
                    isDisabled={!isConnected}
                    onPress={() => callAction("startPiano")}
                  >
                    {t("Start Piano")}
                  </Button>
                )}
              </div>

              {/* Progress */}
              <div className="rounded-lg border border-default-200 p-2.5">
                <div className="mb-1 flex items-center justify-between text-[11px]">
                  <span>
                    {t("Status")}: <b>{piano?.state || "idle"}</b>
                  </span>
                  <span className="font-mono">
                    {piano?.noteIndex ?? 0}/{piano?.totalNotes ?? 0} · {piano?.elapsedSec ?? 0}s/
                    {piano?.durationSec ?? 0}s
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-default-200">
                  <div
                    className="h-full bg-primary transition-all"
                    style={{
                      width: `${
                        piano && piano.totalNotes > 0
                          ? Math.min(100, (piano.noteIndex / piano.totalNotes) * 100)
                          : 0
                      }%`,
                    }}
                  />
                </div>
              </div>

              {/* Live Offset Nudge */}
              <div className="rounded-lg border border-default-200 p-2.5">
                <div className="mb-1.5 flex items-center justify-between text-[11px]">
                  <span>{t("Live Offset")}</span>
                  <span className="font-mono">
                    song={piano?.songStartOffsetMs ?? 0}ms · live=
                    {(piano?.liveAdjustMs ?? 0) >= 0 ? "+" : ""}
                    {piano?.liveAdjustMs ?? 0}ms
                  </span>
                </div>
                <div className="grid grid-cols-4 gap-1.5">
                  {[-20, -5, 5, 20].map((d) => (
                    <Button
                      key={d}
                      size="sm"
                      variant="flat"
                      className="min-w-0 font-mono"
                      onPress={() => callAction("adjustPianoOffset", { deltaMs: d })}
                    >
                      {d > 0 ? `+${d}` : d}
                    </Button>
                  ))}
                </div>
                <Button
                  size="sm"
                  variant="bordered"
                  className="mt-2 w-full"
                  onPress={() => callAction("savePianoSongOffset", {}, t("Offset saved"))}
                >
                  {t("Save Song Offset")}
                </Button>
              </div>

              <Slider
                size="sm"
                label={`${t("Lead Offset")}: ${piano?.config?.leadOffsetMs ?? 80}ms`}
                minValue={-100}
                maxValue={250}
                step={5}
                value={piano?.config?.leadOffsetMs ?? 80}
                onChange={(v) =>
                  callAction("updatePianoConfig", { leadOffsetMs: Array.isArray(v) ? v[0] : v })
                }
              />

              <Switch
                size="sm"
                isSelected={!!piano?.config?.autoPressCross}
                onValueChange={(v) => callAction("updatePianoConfig", { autoPressCross: v })}
              >
                {t("Auto press Cross to start")}
              </Switch>
            </div>
          </Tab>

          {/* ================= Crunch-Off Tab ================= */}
          <Tab key="crunch" title={t("Crunch-Off")}>
            <div className="flex flex-col gap-2.5 pt-2">
              <div className="grid grid-cols-2 gap-1.5">
                <Button
                  size="sm"
                  variant={crunch?.config?.mode === "auto_vision" ? "solid" : "flat"}
                  color={crunch?.config?.mode === "auto_vision" ? "primary" : "default"}
                  onPress={() => callAction("updateCrunchConfig", { mode: "auto_vision" })}
                >
                  {t("Auto Vision")}
                </Button>
                <Button
                  size="sm"
                  variant={crunch?.config?.mode === "gamepad_semi" ? "solid" : "flat"}
                  color={crunch?.config?.mode === "gamepad_semi" ? "primary" : "default"}
                  onPress={() => callAction("updateCrunchConfig", { mode: "gamepad_semi" })}
                >
                  {t("Gamepad Semi")}
                </Button>
              </div>

              {crunch?.config?.mode === "gamepad_semi" ? (
                <div className="rounded-lg border border-default-200 bg-default-50 p-2 text-[11px] leading-relaxed text-default-600">
                  {t("SemiAutoTip")}
                </div>
              ) : null}

              {/* Start / Stop */}
              {crunch?.active ? (
                <Button
                  color="danger"
                  className="w-full font-semibold"
                  onPress={() => callAction("stopCrunch")}
                >
                  {t("Stop")} · {crunch.phase}
                </Button>
              ) : (
                <Button
                  color="primary"
                  className="w-full font-semibold"
                  isDisabled={!isConnected}
                  onPress={() => callAction("startCrunch")}
                >
                  {t("Start Crunch")}
                </Button>
              )}

              {/* 4-corner live indicator */}
              <div className="grid grid-cols-2 gap-1.5 rounded-lg border border-default-200 p-2">
                {(["L2", "R2", "L1", "R1"] as CrunchButton[]).map((btn) => {
                  const isTarget = crunch?.currentTarget === btn;
                  const qte =
                    crunch?.pendingQteButton === btn ? crunch.pendingQteKind : null;
                  return (
                    <div
                      key={btn}
                      className={`flex items-center justify-between rounded px-2 py-1.5 font-mono text-xs ${
                        qte === "yellow"
                          ? "bg-yellow-500/30 font-bold text-yellow-200 ring-1 ring-yellow-400"
                          : qte === "green"
                            ? "bg-emerald-500/30 font-bold text-emerald-200 ring-1 ring-emerald-400"
                            : isTarget
                              ? "bg-primary/25 font-bold ring-1 ring-primary"
                              : "bg-default-100 text-default-500"
                      }`}
                    >
                      <span>{btn}</span>
                      <span className="text-[10px]">
                        {qte === "yellow" ? "MASH" : qte === "green" ? "HALF" : isTarget ? "NEXT" : ""}
                      </span>
                    </div>
                  );
                })}
                <div className="col-span-2 flex items-center justify-between px-1 pt-0.5 font-mono text-[10px] text-default-500">
                  <span>{crunch?.sequence?.join("→") || "-"}</span>
                  <span>
                    {crunch?.estBeatMs ?? 0}ms · #{crunch?.repCount ?? 0}
                  </span>
                </div>
              </div>

              <Select
                size="sm"
                label={t("Sequence Preset")}
                selectedKeys={crunch?.config?.pathPreset ? [crunch.config.pathPreset] : ["auto"]}
                onSelectionChange={(keys) => {
                  const first = Array.from(keys)[0];
                  if (typeof first === "string") {
                    callAction("updateCrunchConfig", { pathPreset: first });
                  }
                }}
              >
                {PRESET_OPTIONS.map((p) => (
                  <SelectItem key={p.key}>{p.label}</SelectItem>
                ))}
              </Select>

              <Slider
                size="sm"
                label={`${t("Green Half-Press")}: ${crunch?.config?.greenHalfValue ?? 128}`}
                minValue={70}
                maxValue={185}
                step={2}
                value={crunch?.config?.greenHalfValue ?? 128}
                onChange={(v) =>
                  callAction("updateCrunchConfig", { greenHalfValue: Array.isArray(v) ? v[0] : v })
                }
              />

              <Slider
                size="sm"
                label={`${t("Min Beat Interval")}: ${crunch?.config?.minBeatMs ?? 290}ms`}
                minValue={220}
                maxValue={420}
                step={5}
                value={crunch?.config?.minBeatMs ?? 290}
                onChange={(v) =>
                  callAction("updateCrunchConfig", { minBeatMs: Array.isArray(v) ? v[0] : v })
                }
              />

              <Slider
                size="sm"
                label={`${t("Safety Margin")}: +${crunch?.config?.safetyMarginMs ?? 15}ms`}
                minValue={-20}
                maxValue={60}
                step={5}
                value={crunch?.config?.safetyMarginMs ?? 15}
                onChange={(v) =>
                  callAction("updateCrunchConfig", { safetyMarginMs: Array.isArray(v) ? v[0] : v })
                }
              />

              <div className="flex flex-col gap-1.5 pt-1">
                <Switch
                  size="sm"
                  isSelected={!!crunch?.config?.greenHalfSetDigitalBit}
                  onValueChange={(v) =>
                    callAction("updateCrunchConfig", { greenHalfSetDigitalBit: v })
                  }
                >
                  {t("Set L2/R2 digital bit on half-press")}
                </Switch>
                <Switch
                  size="sm"
                  isSelected={!!crunch?.config?.showDebugOverlay}
                  onValueChange={(v) => callAction("updateCrunchConfig", { showDebugOverlay: v })}
                >
                  {t("Show vision ROI overlay")}
                </Switch>
                <Switch
                  size="sm"
                  isSelected={!!crunch?.config?.enableGamepadToggleCombo}
                  onValueChange={(v) =>
                    callAction("updateCrunchConfig", { enableGamepadToggleCombo: v })
                  }
                >
                  {t("L3+R3 gamepad toggle")}
                </Switch>
              </div>

              <div className="flex gap-2 pt-1">
                <Button
                  size="sm"
                  variant="flat"
                  className="flex-1"
                  onPress={() => callAction("exportDiagnosticLog")}
                >
                  {t("Export Logs")}
                </Button>
                <Button
                  size="sm"
                  variant="flat"
                  className="flex-1"
                  onPress={() => callAction("openDataFolder")}
                >
                  {t("Open Folder")}
                </Button>
              </div>
            </div>
          </Tab>
        </Tabs>

        {/* Recent logs tail */}
        {status?.recentLogs?.length ? (
          <div className="mt-3 max-h-24 overflow-y-auto rounded bg-black/50 p-2 font-mono text-[10px] leading-tight text-default-300">
            {status.recentLogs.slice(-6).map((line, i) => (
              <div key={`${i}-${line.slice(0, 12)}`}>{line}</div>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}
