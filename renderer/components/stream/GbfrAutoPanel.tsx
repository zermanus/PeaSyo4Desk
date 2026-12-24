import { useEffect, useRef } from "react";
import {
  Button,
  Chip,
  Modal,
  ModalBody,
  ModalContent,
  ModalFooter,
  ModalHeader,
  Radio,
  RadioGroup,
  Slider,
  Switch,
  Tab,
  Tabs,
} from "@heroui/react";
import { useTranslation } from "next-i18next";
import {
  GBFR_TEMPLATE_KEYS,
  GBFR_TEMPLATE_META,
  type GbfrAssistTapChoice,
  type GbfrAutoConfig,
  type GbfrConfirmButtonChoice,
  type GbfrLogEntry,
  type GbfrMatchScore,
  type GbfrPageState,
  type GbfrRepeatButtonChoice,
  type GbfrTemplateAsset,
  type GbfrTemplateKey,
} from "../../lib/gbfr/types";
import { formatGbfrDuration, getGbfrPageBadgeInfo } from "./GbfrAutoHud";

type GbfrAutoPanelProps = {
  isOpen: boolean;
  onClose: () => void;
  connected: boolean;
  running: boolean;
  templatesReady: boolean;
  currentPage: GbfrPageState;
  loopCount: number;
  elapsedSec: number;
  runsPerHour: number;
  config: GbfrAutoConfig;
  lastScores: Partial<Record<GbfrTemplateKey, GbfrMatchScore | null>>;
  logs: GbfrLogEntry[];
  templateAssets: Partial<Record<GbfrTemplateKey, GbfrTemplateAsset>>;
  onStart: () => void;
  onStop: () => void;
  onUpdateConfig: (partial: Partial<GbfrAutoConfig>) => void;
  onTestFrame: () => void;
  onClearLogs: () => void;
  onCaptureTemplate: (key: GbfrTemplateKey) => void;
  onResetTemplate: (key: GbfrTemplateKey) => void;
  onResetAllTemplates: () => void;
};

const MAX_RUN_PRESETS = [0, 10, 30, 50, 100];
const STUCK_TIMEOUT_PRESETS = [0, 120, 180, 300];

export default function GbfrAutoPanel({
  isOpen,
  onClose,
  connected,
  running,
  templatesReady,
  currentPage,
  loopCount,
  elapsedSec,
  runsPerHour,
  config,
  lastScores,
  logs,
  templateAssets,
  onStart,
  onStop,
  onUpdateConfig,
  onTestFrame,
  onClearLogs,
  onCaptureTemplate,
  onResetTemplate,
  onResetAllTemplates,
}: GbfrAutoPanelProps) {
  const { t } = useTranslation("stream");
  const logEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (isOpen) {
      logEndRef.current?.scrollIntoView({ block: "end" });
    }
  }, [isOpen, logs.length]);

  const pageBadge = getGbfrPageBadgeInfo(currentPage, t);

  return (
    <Modal
      isOpen={isOpen}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      size="2xl"
      scrollBehavior="inside"
      placement="center"
      classNames={{
        base: "max-h-[88vh] bg-content1 text-foreground",
      }}
    >
      <ModalContent>
        <>
          <ModalHeader className="flex items-center justify-between gap-2 pb-2">
            <div className="flex items-center gap-2">
              <span className="text-base font-bold">
                {t("gbfrPanelTitle", { defaultValue: "GBFR 自动挂机" })}
              </span>
              <Chip size="sm" color={running ? "success" : "default"} variant="flat">
                {running
                  ? t("gbfrStatusRunning", { defaultValue: "运行中" })
                  : t("gbfrStatusStopped", { defaultValue: "已停止" })}
              </Chip>
              <Chip size="sm" color={pageBadge.color} variant="dot">
                {pageBadge.label}
              </Chip>
            </div>
            <span className="hidden text-xs font-normal text-default-400 sm:inline">
              F1 / F2 · LB+RB+Menu
            </span>
          </ModalHeader>

          <ModalBody className="gap-3 pt-1">
            <Tabs
              aria-label="GBFR Auto Tabs"
              size="md"
              fullWidth
              variant="solid"
              color="primary"
            >
              {/* Tab 1: Run & Log */}
              <Tab key="run" title={t("gbfrTabRun", { defaultValue: "运行与日志" })}>
                <div className="flex flex-col gap-3 pt-1">
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <Button
                      size="lg"
                      color={running ? "danger" : "success"}
                      className="min-h-[46px] flex-1 font-semibold"
                      isDisabled={!running && (!connected || !templatesReady)}
                      onPress={running ? onStop : onStart}
                    >
                      {running
                        ? t("gbfrStopAuto", { defaultValue: "停止自动战斗" })
                        : t("gbfrStartAuto", { defaultValue: "启动自动循环" })}
                    </Button>
                    <Button
                      size="lg"
                      variant="flat"
                      className="min-h-[46px]"
                      isDisabled={!connected || !templatesReady}
                      onPress={onTestFrame}
                    >
                      {t("gbfrTestNow", { defaultValue: "立即检测当前画面" })}
                    </Button>
                  </div>

                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                    <div className="rounded-lg border border-default-200 p-2.5 text-center">
                      <div className="text-xs text-default-500">
                        {t("gbfrCurrentState", { defaultValue: "当前状态" })}
                      </div>
                      <div className="mt-0.5 text-sm font-semibold">{pageBadge.label}</div>
                    </div>
                    <div className="rounded-lg border border-default-200 p-2.5 text-center">
                      <div className="text-xs text-default-500">
                        {t("gbfrCompletedRuns", { defaultValue: "完成次数" })}
                      </div>
                      <div className="mt-0.5 text-sm font-semibold tabular-nums text-success">
                        {config.maxRuns > 0 ? `${loopCount} / ${config.maxRuns}` : loopCount}
                      </div>
                    </div>
                    <div className="rounded-lg border border-default-200 p-2.5 text-center">
                      <div className="text-xs text-default-500">
                        {t("gbfrElapsedTime", { defaultValue: "运行时长" })}
                      </div>
                      <div className="mt-0.5 text-sm font-semibold tabular-nums">
                        {formatGbfrDuration(elapsedSec)}
                      </div>
                    </div>
                    <div className="rounded-lg border border-default-200 p-2.5 text-center">
                      <div className="text-xs text-default-500">
                        {t("gbfrRunsPerHour", { defaultValue: "效率" })}
                      </div>
                      <div className="mt-0.5 text-sm font-semibold tabular-nums text-warning">
                        {runsPerHour}/h
                      </div>
                    </div>
                  </div>

                  {/* ROG Ally AFK Eco Mode */}
                  <div className="flex flex-col gap-2 rounded-lg border border-default-200 p-3 sm:flex-row sm:items-center sm:justify-between">
                    <Switch
                      size="sm"
                      isSelected={config.ecoMode}
                      onValueChange={(v) => onUpdateConfig({ ecoMode: v })}
                    >
                      <span className="text-sm font-medium">
                        {t("gbfrEcoModeLabel", { defaultValue: "ROG Ally 挂机省电模式" })}
                      </span>
                    </Switch>
                    <Switch
                      size="sm"
                      isSelected={config.ecoMuteAudio}
                      onValueChange={(v) => onUpdateConfig({ ecoMuteAudio: v })}
                    >
                      <span className="text-xs text-default-500">
                        {t("gbfrEcoMuteLabel", { defaultValue: "省电时静音" })}
                      </span>
                    </Switch>
                  </div>

                  {/* Live template confidence strip */}
                  <div className="rounded-lg border border-default-200 p-2.5">
                    <div className="mb-1.5 text-xs font-medium text-default-500">
                      {t("gbfrLiveScores", { defaultValue: "最近识别置信度" })} (
                      {t("gbfrThreshold", { defaultValue: "阈值" })} {config.threshold.toFixed(2)})
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {GBFR_TEMPLATE_KEYS.map((key) => {
                        const s = lastScores[key];
                        const scoreVal = s ? s.score : null;
                        const matched = Boolean(s?.matched);
                        const meta = GBFR_TEMPLATE_META[key];
                        return (
                          <Chip
                            key={key}
                            size="sm"
                            variant={matched ? "solid" : "flat"}
                            color={matched ? "success" : "default"}
                          >
                            {t(meta.labelKey, { defaultValue: meta.defaultLabel })}:{" "}
                            {scoreVal === null ? "--" : `${Math.round(scoreVal * 100)}%`}
                          </Chip>
                        );
                      })}
                    </div>
                  </div>

                  {/* Logs */}
                  <div className="rounded-lg border border-default-200">
                    <div className="flex items-center justify-between border-b border-default-200 px-3 py-1.5">
                      <span className="text-xs font-medium text-default-500">
                        {t("gbfrLogs", { defaultValue: "运行日志" })} ({logs.length})
                      </span>
                      <Button
                        size="sm"
                        variant="light"
                        className="h-6 min-w-0 px-2 text-xs"
                        onPress={onClearLogs}
                      >
                        {t("gbfrClearLogs", { defaultValue: "清空" })}
                      </Button>
                    </div>
                    <div className="max-h-40 overflow-y-auto bg-black/30 p-2 font-mono text-xs">
                      {logs.length === 0 ? (
                        <div className="py-4 text-center text-default-400">
                          {t("gbfrNoLogs", { defaultValue: "暂无日志" })}
                        </div>
                      ) : (
                        logs.map((entry) => (
                          <div
                            key={entry.id}
                            className={
                              entry.level === "success"
                                ? "py-0.5 text-emerald-400"
                                : entry.level === "warn"
                                  ? "py-0.5 text-amber-400"
                                  : "py-0.5 text-default-300"
                            }
                          >
                            <span className="text-default-500">[{entry.time}]</span> {entry.message}
                          </div>
                        ))
                      )}
                      <div ref={logEndRef} />
                    </div>
                  </div>
                </div>
              </Tab>

              {/* Tab 2: Controls & Tuning */}
              <Tab key="config" title={t("gbfrTabConfig", { defaultValue: "按键与参数" })}>
                <div className="flex flex-col gap-3 pt-1">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="rounded-lg border border-default-200 p-3">
                      <RadioGroup
                        label={t("gbfrConfirmButton", { defaultValue: "PS5 确认键" })}
                        orientation="horizontal"
                        size="sm"
                        value={config.confirmButton}
                        onValueChange={(v) =>
                          onUpdateConfig({ confirmButton: v as GbfrConfirmButtonChoice })
                        }
                      >
                        <Radio value="cross">× Cross</Radio>
                        <Radio value="circle">○ Circle</Radio>
                      </RadioGroup>
                    </div>

                    <div className="rounded-lg border border-default-200 p-3">
                      <RadioGroup
                        label={t("gbfrRepeatButton", { defaultValue: "再次挑战键" })}
                        orientation="horizontal"
                        size="sm"
                        value={config.repeatButton}
                        onValueChange={(v) =>
                          onUpdateConfig({ repeatButton: v as GbfrRepeatButtonChoice })
                        }
                      >
                        <Radio value="square">□</Radio>
                        <Radio value="triangle">△</Radio>
                        <Radio value="r1">R1</Radio>
                        <Radio value="l1">L1</Radio>
                      </RadioGroup>
                    </div>
                  </div>

                  <div className="flex flex-col gap-2.5 rounded-lg border border-default-200 p-3">
                    <div className="flex flex-wrap gap-x-6 gap-y-2">
                      <Switch
                        size="sm"
                        isSelected={config.holdMoveForward}
                        onValueChange={(v) => onUpdateConfig({ holdMoveForward: v })}
                      >
                        {t("gbfrHoldForward", { defaultValue: "战斗中前推左摇杆" })}
                      </Switch>
                      <Switch
                        size="sm"
                        isSelected={config.autoLockOn}
                        onValueChange={(v) => onUpdateConfig({ autoLockOn: v })}
                      >
                        {t("gbfrAutoLock", { defaultValue: "自动锁定目标 (R3)" })}
                      </Switch>
                    </div>

                    {config.autoLockOn && (
                      <div className="pt-1">
                        <Slider
                          size="sm"
                          label={t("gbfrRelockInterval", {
                            sec: config.relockIntervalSec,
                            defaultValue: `重新锁定间隔: ${
                              config.relockIntervalSec === 0
                                ? "仅进战"
                                : `${config.relockIntervalSec}s`
                            }`,
                          })}
                          minValue={0}
                          maxValue={30}
                          step={3}
                          value={config.relockIntervalSec}
                          onChange={(v) =>
                            onUpdateConfig({
                              relockIntervalSec: Array.isArray(v) ? v[0] : v,
                            })
                          }
                        />
                      </div>
                    )}

                    <RadioGroup
                      label={t("gbfrAssistTap", {
                        defaultValue: "战斗中辅助连按 (全托管选无)",
                      })}
                      orientation="horizontal"
                      size="sm"
                      value={config.battleAssistTap}
                      onValueChange={(v) =>
                        onUpdateConfig({ battleAssistTap: v as GbfrAssistTapChoice })
                      }
                    >
                      <Radio value="none">{t("gbfrNone", { defaultValue: "无" })}</Radio>
                      <Radio value="square">□</Radio>
                      <Radio value="triangle">△</Radio>
                      <Radio value="cross">×</Radio>
                    </RadioGroup>
                  </div>

                  <div className="grid grid-cols-1 gap-3 rounded-lg border border-default-200 p-3 sm:grid-cols-3">
                    <Slider
                      size="sm"
                      label={`${t("gbfrThreshold", { defaultValue: "匹配阈值" })}: ${config.threshold.toFixed(2)}`}
                      minValue={0.55}
                      maxValue={0.95}
                      step={0.01}
                      value={config.threshold}
                      onChange={(v) =>
                        onUpdateConfig({ threshold: Array.isArray(v) ? v[0] : v })
                      }
                    />
                    <Slider
                      size="sm"
                      label={`${t("gbfrBattlePoll", { defaultValue: "战斗检测" })}: ${config.battlePollMs}ms`}
                      minValue={800}
                      maxValue={5000}
                      step={100}
                      value={config.battlePollMs}
                      onChange={(v) =>
                        onUpdateConfig({ battlePollMs: Array.isArray(v) ? v[0] : v })
                      }
                    />
                    <Slider
                      size="sm"
                      label={`${t("gbfrMenuPoll", { defaultValue: "菜单检测" })}: ${config.menuPollMs}ms`}
                      minValue={500}
                      maxValue={4000}
                      step={100}
                      value={config.menuPollMs}
                      onChange={(v) =>
                        onUpdateConfig({ menuPollMs: Array.isArray(v) ? v[0] : v })
                      }
                    />
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="rounded-lg border border-default-200 p-3">
                      <div className="mb-2 text-xs font-medium text-default-500">
                        {t("gbfrMaxRuns", { defaultValue: "最大挂机次数 (0 = 无限)" })}
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {MAX_RUN_PRESETS.map((val) => (
                          <Button
                            key={val}
                            size="sm"
                            variant={config.maxRuns === val ? "solid" : "flat"}
                            color={config.maxRuns === val ? "primary" : "default"}
                            className="min-w-[44px]"
                            onPress={() => onUpdateConfig({ maxRuns: val })}
                          >
                            {val === 0 ? "∞" : val}
                          </Button>
                        ))}
                      </div>
                    </div>

                    <div className="rounded-lg border border-default-200 p-3">
                      <div className="mb-2 text-xs font-medium text-default-500">
                        {t("gbfrStuckTimeout", { defaultValue: "卡死保护超时 (0 = 关闭)" })}
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {STUCK_TIMEOUT_PRESETS.map((val) => (
                          <Button
                            key={val}
                            size="sm"
                            variant={config.stuckTimeoutSec === val ? "solid" : "flat"}
                            color={config.stuckTimeoutSec === val ? "primary" : "default"}
                            className="min-w-[48px]"
                            onPress={() => onUpdateConfig({ stuckTimeoutSec: val })}
                          >
                            {val === 0 ? t("gbfrOff", { defaultValue: "关" }) : `${val}s`}
                          </Button>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>
              </Tab>

              {/* Tab 3: Templates */}
              <Tab key="templates" title={t("gbfrTabTemplates", { defaultValue: "模板管理" })}>
                <div className="flex flex-col gap-2.5 pt-1">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-xs text-default-500">
                      {t("gbfrTemplateTip", {
                        defaultValue:
                          "已内置适配 PS5 的去图标模板。若因语言/HDR/分辨率导致未匹配，可从当前串流截图自定义裁剪。",
                      })}
                    </p>
                    <Button
                      size="sm"
                      variant="flat"
                      color="warning"
                      className="shrink-0"
                      onPress={onResetAllTemplates}
                    >
                      {t("gbfrResetAllTemplates", { defaultValue: "全部恢复默认" })}
                    </Button>
                  </div>

                  <div className="flex flex-col gap-2">
                    {GBFR_TEMPLATE_KEYS.map((key) => {
                      const asset = templateAssets[key];
                      const meta = GBFR_TEMPLATE_META[key];
                      const score = lastScores[key];
                      const pct = score ? Math.round(score.score * 100) : null;
                      return (
                        <div
                          key={key}
                          className="flex flex-col gap-2 rounded-lg border border-default-200 p-2.5 sm:flex-row sm:items-center sm:justify-between"
                        >
                          <div className="flex items-center gap-3">
                            <div className="flex h-12 w-28 shrink-0 items-center justify-center overflow-hidden rounded bg-black/50 p-1">
                              {asset?.previewUrl ? (
                                <img
                                  src={asset.previewUrl}
                                  alt={key}
                                  className="max-h-full max-w-full object-contain"
                                />
                              ) : (
                                <span className="text-[10px] text-default-400">...</span>
                              )}
                            </div>
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="text-sm font-medium">
                                  {t(meta.labelKey, { defaultValue: meta.defaultLabel })}
                                </span>
                                <Chip
                                  size="sm"
                                  variant="flat"
                                  color={asset?.isCustom ? "warning" : "default"}
                                >
                                  {asset?.isCustom
                                    ? t("gbfrCustom", { defaultValue: "自定义" })
                                    : t("gbfrBuiltin", { defaultValue: "内置" })}
                                </Chip>
                                {pct !== null && (
                                  <Chip
                                    size="sm"
                                    variant="flat"
                                    color={score?.matched ? "success" : "default"}
                                  >
                                    {pct}%
                                  </Chip>
                                )}
                              </div>
                              <div className="text-xs text-default-400">
                                {t(meta.descKey, { defaultValue: meta.defaultDesc })}
                                {asset ? ` · ${asset.width}x${asset.height}` : ""}
                              </div>
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-1.5">
                            <Button
                              size="sm"
                              color="primary"
                              variant="flat"
                              isDisabled={!connected}
                              onPress={() => onCaptureTemplate(key)}
                            >
                              {t("gbfrCaptureBtn", { defaultValue: "从串流截取" })}
                            </Button>
                            {asset?.isCustom && (
                              <Button
                                size="sm"
                                variant="light"
                                onPress={() => onResetTemplate(key)}
                              >
                                {t("Reset", { defaultValue: "重置" })}
                              </Button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </Tab>
            </Tabs>
          </ModalBody>

          <ModalFooter className="pt-2">
            <Button variant="flat" onPress={onClose}>
              {t("gbfrClose", { defaultValue: "关闭" })}
            </Button>
          </ModalFooter>
        </>
      </ModalContent>
    </Modal>
  );
}
