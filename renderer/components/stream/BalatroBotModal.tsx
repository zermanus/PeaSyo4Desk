import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "next-i18next";
import {
  Button,
  Chip,
  Input,
  Modal,
  ModalBody,
  ModalContent,
  ModalFooter,
  ModalHeader,
  Progress,
  Select,
  SelectItem,
  Switch,
  Tab,
  Tabs,
} from "@heroui/react";
import Ipc from "../../lib/ipc";

type BotGoalMode =
  | "all_decks_gold"
  | "all_challenges"
  | "all_gold_stickers"
  | "scan_progress_only";

type DeckEntry = {
  key: string;
  name: string;
  highest_cleared_stake: string | null;
  gold_cleared: boolean;
  unlocked_up_to: string;
  auto_detected: boolean;
};

type ChallengeEntry = {
  key: string;
  name: string;
  cleared: boolean;
  auto_detected: boolean;
};

type JokerEntry = {
  key: string;
  name: string;
  highest_sticker: string | null;
  gold_sticker: boolean;
  auto_detected: boolean;
};

type ProgressStore = {
  decks: Record<string, DeckEntry>;
  challenges: Record<string, ChallengeEntry>;
  jokers: Record<string, JokerEntry>;
};

type StatusSnapshot = {
  running: boolean;
  sidecarConnected: boolean;
  sidecarPath: string | null;
  streamMode: "ffmpeg" | "webcodec";
  streamActive: boolean;
  humanOverridePaused: boolean;
  lastScreen: string;
  lastProfile: string;
  lastTargetLabel: string;
  lastReason: string;
  lastFrameSeq: number;
  framesProcessed: number;
  lastError: string | null;
  config: {
    goal_mode: BotGoalMode;
    fast_reset: {
      enabled: boolean;
      min_cash_after_ante1: number;
      reset_on_dead_ante1_gold: boolean;
      aggressive_hard_modes: boolean;
    };
    skip_cleared_automatically: boolean;
    save_debug_frames: boolean;
  };
  summary: {
    decks_gold_cleared: number;
    decks_total: number;
    challenges_cleared: number;
    challenges_total: number;
    jokers_gold_stickered: number;
    jokers_total: number;
  };
  stats: {
    total_runs: number;
    wins: number;
    losses: number;
    fast_resets: number;
    stickers_earned: number;
  };
  dataDir: string;
};

type BalatroBotModalProps = {
  show: boolean;
  onClose: () => void;
};

export default function BalatroBotModal({ show, onClose }: BalatroBotModalProps) {
  const { t } = useTranslation("stream");
  const [status, setStatus] = useState<StatusSnapshot | null>(null);
  const [progress, setProgress] = useState<ProgressStore | null>(null);
  const [jokerSearch, setJokerSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [actionMessage, setActionMessage] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const nextStatus = (await Ipc.send("balatro", "getStatus", {})) as StatusSnapshot;
      setStatus(nextStatus);
      const prog = (await Ipc.send("balatro", "getProgress", {})) as {
        progress: ProgressStore;
      };
      if (prog?.progress) {
        setProgress(prog.progress);
      }
    } catch (err: any) {
      setActionMessage(err?.message || String(err));
    }
  }, []);

  useEffect(() => {
    if (!show) return;
    void refresh();

    const listener = Ipc.onAction("balatro", "status", (_event, nextStatus: StatusSnapshot) => {
      if (nextStatus) {
        setStatus(nextStatus);
      }
    });
    return () => {
      if (listener) {
        Ipc.removeListener("balatro", listener);
      }
    };
  }, [show, refresh]);

  const handleGoalChange = async (mode: BotGoalMode) => {
    try {
      const next = (await Ipc.send("balatro", "updateConfig", {
        goal_mode: mode,
      })) as StatusSnapshot;
      setStatus(next);
    } catch (err: any) {
      setActionMessage(err?.message || String(err));
    }
  };

  const handleFastResetToggle = async (enabled: boolean) => {
    if (!status) return;
    try {
      const next = (await Ipc.send("balatro", "updateConfig", {
        fast_reset: { ...status.config.fast_reset, enabled },
      })) as StatusSnapshot;
      setStatus(next);
    } catch (err: any) {
      setActionMessage(err?.message || String(err));
    }
  };

  const handleStart = async () => {
    setBusy(true);
    setActionMessage(null);
    try {
      const next = (await Ipc.send("balatro", "startBot", {
        goal_mode: status?.config.goal_mode,
      })) as StatusSnapshot;
      setStatus(next);
    } catch (err: any) {
      setActionMessage(err?.message || String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleScan = async () => {
    setBusy(true);
    setActionMessage(null);
    try {
      const next = (await Ipc.send("balatro", "startProgressScan", {})) as StatusSnapshot;
      setStatus(next);
    } catch (err: any) {
      setActionMessage(err?.message || String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleStop = async () => {
    setBusy(true);
    try {
      const next = (await Ipc.send("balatro", "stopBot", {})) as StatusSnapshot;
      setStatus(next);
    } finally {
      setBusy(false);
    }
  };

  const handleCaptureDebug = async () => {
    const res = (await Ipc.send("balatro", "captureDebugFrame", {})) as {
      ok: boolean;
      path?: string;
      error?: string;
    };
    setActionMessage(res.ok ? `${t("BalatroDebugSaved")}: ${res.path}` : res.error || "Failed");
  };

  const handleOpenFolder = async () => {
    await Ipc.send("balatro", "openDataFolder", {});
  };

  const handleToggleDeckGold = async (entry: DeckEntry) => {
    const res = (await Ipc.send("balatro", "updateProgress", {
      kind: "deck",
      key: entry.key,
      gold_cleared: !entry.gold_cleared,
      highest_cleared_stake: !entry.gold_cleared ? "gold" : null,
    })) as { progress: ProgressStore };
    if (res?.progress) setProgress(res.progress);
  };

  const handleToggleChallenge = async (entry: ChallengeEntry) => {
    const res = (await Ipc.send("balatro", "updateProgress", {
      kind: "challenge",
      key: entry.key,
      cleared: !entry.cleared,
    })) as { progress: ProgressStore };
    if (res?.progress) setProgress(res.progress);
  };

  const handleToggleJoker = async (entry: JokerEntry) => {
    const res = (await Ipc.send("balatro", "updateProgress", {
      kind: "joker",
      key: entry.key,
      gold_sticker: !entry.gold_sticker,
    })) as { progress: ProgressStore };
    if (res?.progress) setProgress(res.progress);
  };

  const deckList = useMemo(() => Object.values(progress?.decks || {}), [progress]);
  const challengeList = useMemo(() => Object.values(progress?.challenges || {}), [progress]);
  const jokerList = useMemo(() => {
    const all = Object.values(progress?.jokers || {});
    const q = jokerSearch.trim().toLowerCase();
    if (!q) return all;
    return all.filter((j) => j.name.toLowerCase().includes(q) || j.key.toLowerCase().includes(q));
  }, [progress, jokerSearch]);

  const isFfmpeg = status?.streamMode === "ffmpeg";
  const summary = status?.summary;

  return (
    <Modal isOpen={show} onClose={onClose} size="3xl" scrollBehavior="inside">
      <ModalContent>
        <ModalHeader className="flex items-center justify-between gap-2">
          <span>{t("BalatroAutoTitle")}</span>
          <div className="flex items-center gap-2">
            <Chip size="sm" color={isFfmpeg ? "success" : "danger"} variant="flat">
              {isFfmpeg ? "FFmpeg Mode" : "WebCodecs (Unsupported)"}
            </Chip>
            <Chip size="sm" color={status?.running ? "primary" : "default"} variant="flat">
              {status?.running ? t("BalatroRunning") : t("BalatroIdle")}
            </Chip>
          </div>
        </ModalHeader>

        <ModalBody className="gap-4 text-sm">
          {/* Stream renderer & PS5 setup checklist */}
          <div
            className={`rounded-lg border p-3 ${
              isFfmpeg
                ? "border-success-200 bg-success-50/40 dark:border-success-800/40 dark:bg-success-900/10"
                : "border-danger-300 bg-danger-50/60 dark:border-danger-700/50 dark:bg-danger-900/20"
            }`}
          >
            <div className="font-semibold mb-1">{t("BalatroStreamHintTitle")}</div>
            <p className="text-xs opacity-90">{t("BalatroStreamHintBody")}</p>
            {!isFfmpeg ? (
              <p className="text-xs font-semibold text-danger mt-1">{t("BalatroSwitchToFfmpegWarn")}</p>
            ) : null}
          </div>

          <div className="rounded-lg border border-default-200 bg-default-50/50 p-3 dark:bg-default-100/5">
            <div className="font-semibold mb-2">{t("BalatroSetupTitle")}</div>
            <ul className="grid grid-cols-1 gap-1 text-xs md:grid-cols-2">
              <li>• {t("BalatroSetupLang")}</li>
              <li>• {t("BalatroSetupRes")}</li>
              <li>• {t("BalatroSetupContrast")}</li>
              <li>• {t("BalatroSetupCrt")}</li>
              <li>• {t("BalatroSetupShake")}</li>
              <li>• {t("BalatroSetupSpeed")}</li>
              <li className="md:col-span-2">• {t("BalatroSetupStickers")}</li>
            </ul>
          </div>

          {/* Goal & options */}
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 items-center">
            <Select
              label={t("BalatroGoalLabel")}
              size="sm"
              selectedKeys={[status?.config.goal_mode || "all_decks_gold"]}
              onChange={(e) => {
                if (e.target.value) {
                  void handleGoalChange(e.target.value as BotGoalMode);
                }
              }}
            >
              <SelectItem key="all_decks_gold">{t("BalatroGoalDecksGold")}</SelectItem>
              <SelectItem key="all_challenges">{t("BalatroGoalChallenges")}</SelectItem>
              <SelectItem key="all_gold_stickers">{t("BalatroGoalStickers")}</SelectItem>
              <SelectItem key="scan_progress_only">{t("BalatroGoalScan")}</SelectItem>
            </Select>

            <div className="flex flex-col gap-1">
              <Switch
                size="sm"
                isSelected={Boolean(status?.config.fast_reset.enabled)}
                onValueChange={(v) => void handleFastResetToggle(v)}
              >
                {t("BalatroFastReset")}
              </Switch>
              <span className="text-xs opacity-70">{t("BalatroFastResetHint")}</span>
            </div>
          </div>

          {/* Summary progress bars */}
          {summary ? (
            <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
              <Progress
                size="sm"
                color="warning"
                label={`${t("BalatroTabDecks")}: ${summary.decks_gold_cleared}/${summary.decks_total}`}
                value={(summary.decks_gold_cleared / Math.max(1, summary.decks_total)) * 100}
              />
              <Progress
                size="sm"
                color="secondary"
                label={`${t("BalatroTabChallenges")}: ${summary.challenges_cleared}/${summary.challenges_total}`}
                value={(summary.challenges_cleared / Math.max(1, summary.challenges_total)) * 100}
              />
              <Progress
                size="sm"
                color="success"
                label={`${t("BalatroTabJokers")}: ${summary.jokers_gold_stickered}/${summary.jokers_total}`}
                value={(summary.jokers_gold_stickered / Math.max(1, summary.jokers_total)) * 100}
              />
            </div>
          ) : null}

          {/* Live status */}
          <div className="rounded-lg border border-default-200 p-3 text-xs space-y-1">
            <div>
              <strong>{t("BalatroScreen")}:</strong> {status?.lastScreen || "unknown"} |{" "}
              <strong>{t("BalatroProfile")}:</strong> {status?.lastProfile || "-"} |{" "}
              <strong>Frames:</strong> {status?.framesProcessed ?? 0} |{" "}
              <strong>Fast Resets:</strong> {status?.stats.fast_resets ?? 0}
            </div>
            <div>
              <strong>{t("BalatroTarget")}:</strong> {status?.lastTargetLabel || "-"}
            </div>
            <div>
              <strong>{t("BalatroReason")}:</strong> {status?.lastReason || "-"}
            </div>
            {status?.humanOverridePaused ? (
              <div className="text-warning font-semibold">{t("BalatroHumanOverride")}</div>
            ) : null}
            {status?.lastError ? (
              <div className="text-danger font-semibold">{status.lastError}</div>
            ) : null}
            {actionMessage ? <div className="text-primary">{actionMessage}</div> : null}
          </div>

          {/* Progress Tabs */}
          <Tabs aria-label="Balatro Progress" size="sm">
            <Tab key="decks" title={`${t("BalatroTabDecks")} (${summary?.decks_gold_cleared ?? 0}/15)`}>
              <div className="grid grid-cols-1 gap-1.5 max-h-56 overflow-y-auto pr-1 md:grid-cols-2">
                {deckList.map((d) => (
                  <div
                    key={d.key}
                    className="flex items-center justify-between rounded border border-default-200 px-2 py-1.5 text-xs"
                  >
                    <div className="flex flex-col">
                      <span className="font-medium">{d.name}</span>
                      <span className="opacity-70">
                        {d.gold_cleared
                          ? "Gold Cleared (Auto-Skip)"
                          : d.highest_cleared_stake
                          ? `Best: ${d.highest_cleared_stake}`
                          : "Not started"}
                        {d.auto_detected ? " • Auto" : ""}
                      </span>
                    </div>
                    <Button
                      size="sm"
                      variant={d.gold_cleared ? "solid" : "flat"}
                      color={d.gold_cleared ? "warning" : "default"}
                      onPress={() => void handleToggleDeckGold(d)}
                    >
                      {d.gold_cleared ? "Gold ✓" : "Mark Gold"}
                    </Button>
                  </div>
                ))}
              </div>
            </Tab>

            <Tab
              key="challenges"
              title={`${t("BalatroTabChallenges")} (${summary?.challenges_cleared ?? 0}/20)`}
            >
              <div className="grid grid-cols-1 gap-1.5 max-h-56 overflow-y-auto pr-1 md:grid-cols-2">
                {challengeList.map((c) => (
                  <div
                    key={c.key}
                    className="flex items-center justify-between rounded border border-default-200 px-2 py-1.5 text-xs"
                  >
                    <span className="font-medium">
                      {c.name}
                      {c.auto_detected ? " • Auto" : ""}
                    </span>
                    <Button
                      size="sm"
                      variant={c.cleared ? "solid" : "flat"}
                      color={c.cleared ? "secondary" : "default"}
                      onPress={() => void handleToggleChallenge(c)}
                    >
                      {c.cleared ? "Cleared ✓" : "Mark Done"}
                    </Button>
                  </div>
                ))}
              </div>
            </Tab>

            <Tab
              key="jokers"
              title={`${t("BalatroTabJokers")} (${summary?.jokers_gold_stickered ?? 0}/150)`}
            >
              <Input
                size="sm"
                className="mb-2"
                placeholder={t("BalatroSearchJoker")}
                value={jokerSearch}
                onValueChange={setJokerSearch}
              />
              <div className="grid grid-cols-1 gap-1.5 max-h-52 overflow-y-auto pr-1 md:grid-cols-2">
                {jokerList.map((j) => (
                  <div
                    key={j.key}
                    className="flex items-center justify-between rounded border border-default-200 px-2 py-1 text-xs"
                  >
                    <span className="truncate pr-2">
                      {j.name}
                      {j.auto_detected ? " • Auto" : ""}
                    </span>
                    <Button
                      size="sm"
                      variant={j.gold_sticker ? "solid" : "flat"}
                      color={j.gold_sticker ? "success" : "default"}
                      onPress={() => void handleToggleJoker(j)}
                    >
                      {j.gold_sticker ? "Gold ✓" : "Mark Gold"}
                    </Button>
                  </div>
                ))}
              </div>
            </Tab>
          </Tabs>
        </ModalBody>

        <ModalFooter className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Button size="sm" variant="flat" onPress={() => void handleCaptureDebug()}>
              {t("BalatroSaveDebug")}
            </Button>
            <Button size="sm" variant="flat" onPress={() => void handleOpenFolder()}>
              {t("BalatroOpenData")}
            </Button>
          </div>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="flat"
              color="secondary"
              isDisabled={busy || !isFfmpeg || !status?.streamActive}
              onPress={() => void handleScan()}
            >
              {t("BalatroScanBtn")}
            </Button>
            {status?.running ? (
              <Button size="sm" color="danger" isDisabled={busy} onPress={() => void handleStop()}>
                {t("BalatroStopBtn")}
              </Button>
            ) : (
              <Button
                size="sm"
                color="primary"
                isDisabled={busy || !isFfmpeg || !status?.streamActive}
                onPress={() => void handleStart()}
              >
                {t("BalatroStartBtn")}
              </Button>
            )}
            <Button size="sm" variant="light" onPress={onClose}>
              {t("Exit")}
            </Button>
          </div>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}
