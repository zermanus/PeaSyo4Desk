import { Button } from "@heroui/react";
import { useTranslation } from "next-i18next";
import type { GbfrLogEntry, GbfrPageState } from "../../lib/gbfr/types";

export const formatGbfrDuration = (totalSeconds: number) => {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
};

export const getGbfrPageBadgeInfo = (
  page: GbfrPageState,
  t: (key: string, opts?: Record<string, any>) => string
): { label: string; color: "success" | "primary" | "warning" | "secondary" | "default" } => {
  switch (page) {
    case "battle":
      return { label: t("gbfrPageBattle", { defaultValue: "战斗中" }), color: "success" };
    case "score":
      return { label: t("gbfrPageScore", { defaultValue: "结算画面" }), color: "primary" };
    case "reward_again":
      return { label: t("gbfrPageRewardAgain", { defaultValue: "已选再战" }), color: "primary" };
    case "reward_exit":
      return { label: t("gbfrPageRewardExit", { defaultValue: "切换再战" }), color: "warning" };
    case "pause":
      return { label: t("gbfrPagePause", { defaultValue: "暂停/继续" }), color: "secondary" };
    default:
      return { label: t("gbfrPageUnknown", { defaultValue: "识别中..." }), color: "default" };
  }
};

type GbfrAutoHudProps = {
  running: boolean;
  currentPage: GbfrPageState;
  loopCount: number;
  maxRuns: number;
  elapsedSec: number;
  runsPerHour: number;
  ecoCurtainActive: boolean;
  logs: GbfrLogEntry[];
  onToggleEcoCurtain: (active: boolean) => void;
  onOpenPanel: () => void;
  onStop: () => void;
};

export default function GbfrAutoHud({
  running,
  currentPage,
  loopCount,
  maxRuns,
  elapsedSec,
  runsPerHour,
  ecoCurtainActive,
  logs,
  onToggleEcoCurtain,
  onOpenPanel,
  onStop,
}: GbfrAutoHudProps) {
  const { t } = useTranslation("stream");

  if (!running) {
    return null;
  }

  const pageBadge = getGbfrPageBadgeInfo(currentPage, t);
  const runText = maxRuns > 0 ? `${loopCount}/${maxRuns}` : `${loopCount}`;
  const elapsedText = formatGbfrDuration(elapsedSec);
  const recentLogs = logs.slice(-3);

  return (
    <>
      {/* Top-left compact floating status pill */}
      {!ecoCurtainActive && (
        <div className="fixed left-3 top-3 z-[85] flex flex-wrap items-center gap-2 rounded-xl border border-emerald-500/40 bg-black/75 px-3 py-1.5 text-xs text-white shadow-lg backdrop-blur-md">
          <span className="inline-flex items-center gap-1.5 font-semibold text-emerald-400">
            <span className="h-2.5 w-2.5 animate-pulse rounded-full bg-emerald-400" />
            GBFR
          </span>
          <span className="rounded bg-white/10 px-1.5 py-0.5 font-medium text-white">
            {pageBadge.label}
          </span>
          <span className="text-zinc-200">
            {t("gbfrHudRuns", { runs: runText, defaultValue: `第 ${runText} 次` })}
          </span>
          <span className="tabular-nums text-zinc-300">{elapsedText}</span>
          {runsPerHour > 0 ? (
            <span className="tabular-nums text-emerald-300">{runsPerHour}/h</span>
          ) : null}

          <div className="ml-1 flex items-center gap-1.5">
            <Button
              size="sm"
              variant="flat"
              className="h-8 min-w-0 px-2.5 text-xs text-white"
              onPress={() => onToggleEcoCurtain(true)}
            >
              {t("gbfrEcoBtn", { defaultValue: "省电" })}
            </Button>
            <Button
              size="sm"
              variant="flat"
              className="h-8 min-w-0 px-2.5 text-xs text-white"
              onPress={onOpenPanel}
            >
              {t("gbfrPanelBtn", { defaultValue: "面板" })}
            </Button>
            <Button
              size="sm"
              color="danger"
              className="h-8 min-w-0 px-2.5 text-xs font-semibold"
              onPress={onStop}
            >
              {t("gbfrStopBtn", { defaultValue: "停止" })}
            </Button>
          </div>
        </div>
      )}

      {/* Full-screen ROG Ally AFK Eco Power-Saving Curtain */}
      {ecoCurtainActive && (
        <div
          className="fixed inset-0 z-[95] flex flex-col items-center justify-center bg-black/92 px-6 text-white"
          role="dialog"
          aria-modal="true"
          aria-label="GBFR Eco Mode"
        >
          <div className="flex w-full max-w-lg flex-col items-center gap-5 rounded-2xl border border-emerald-500/30 bg-zinc-950/90 p-6 shadow-2xl">
            <div className="flex items-center gap-2.5 text-lg font-semibold text-emerald-400">
              <span className="h-3 w-3 animate-pulse rounded-full bg-emerald-400" />
              {t("gbfrEcoTitle", { defaultValue: "GBFR 省电挂机中" })}
            </div>

            <div className="grid w-full grid-cols-2 gap-3 text-center sm:grid-cols-4">
              <div className="rounded-xl bg-white/5 p-3">
                <div className="text-[11px] text-zinc-400">
                  {t("gbfrCurrentState", { defaultValue: "当前状态" })}
                </div>
                <div className="mt-1 text-base font-semibold text-white">{pageBadge.label}</div>
              </div>
              <div className="rounded-xl bg-white/5 p-3">
                <div className="text-[11px] text-zinc-400">
                  {t("gbfrCompletedRuns", { defaultValue: "完成次数" })}
                </div>
                <div className="mt-1 text-base font-semibold tabular-nums text-emerald-400">
                  {runText}
                </div>
              </div>
              <div className="rounded-xl bg-white/5 p-3">
                <div className="text-[11px] text-zinc-400">
                  {t("gbfrElapsedTime", { defaultValue: "运行时长" })}
                </div>
                <div className="mt-1 text-base font-semibold tabular-nums text-white">
                  {elapsedText}
                </div>
              </div>
              <div className="rounded-xl bg-white/5 p-3">
                <div className="text-[11px] text-zinc-400">
                  {t("gbfrRunsPerHour", { defaultValue: "效率" })}
                </div>
                <div className="mt-1 text-base font-semibold tabular-nums text-amber-300">
                  {runsPerHour}/h
                </div>
              </div>
            </div>

            {recentLogs.length > 0 && (
              <div className="w-full rounded-xl border border-white/10 bg-black/60 p-3 font-mono text-xs text-zinc-300">
                {recentLogs.map((entry) => (
                  <div key={entry.id} className="truncate py-0.5">
                    <span className="text-zinc-500">[{entry.time}]</span> {entry.message}
                  </div>
                ))}
              </div>
            )}

            <p className="text-center text-xs text-zinc-400">
              {t("gbfrEcoHint", {
                defaultValue: "渲染已降频至 ~2 FPS 节省掌机电量 · 按 LB+RB+Menu 或 F2 随时停止",
              })}
            </p>

            <div className="flex w-full flex-col gap-3 sm:flex-row">
              <Button
                size="lg"
                variant="flat"
                className="min-h-[48px] flex-1 font-semibold text-white"
                onPress={() => onToggleEcoCurtain(false)}
              >
                {t("gbfrExitEcoCurtain", { defaultValue: "退出省电遮罩" })}
              </Button>
              <Button
                size="lg"
                color="danger"
                className="min-h-[48px] flex-1 font-semibold"
                onPress={onStop}
              >
                {t("gbfrStopAuto", { defaultValue: "停止自动战斗" })}
              </Button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
