import { useCallback, useEffect, useRef, useState } from "react";
import { CONTROLLER_BUTTONS } from "../../common/streamEnums";
import Ipc from "../ipc";
import {
  classifyGbfrPage,
  evaluateAllTemplates,
  GbfrPreparedTemplate,
  loadTemplateImageToGray,
} from "./matcher";
import {
  DEFAULT_GBFR_AUTO_CONFIG,
  GBFR_CONFIG_STORAGE_KEY,
  GBFR_TEMPLATE_KEYS,
  type GbfrAutoConfig,
  type GbfrButtonChoice,
  type GbfrColorSnapshot,
  type GbfrFrameLuma,
  type GbfrLogEntry,
  type GbfrMatchScore,
  type GbfrPageState,
  type GbfrTemplateAsset,
  type GbfrTemplateKey,
} from "./types";

const BUTTON_CHOICE_TO_MASK: Record<GbfrButtonChoice, number> = {
  cross: CONTROLLER_BUTTONS.CROSS,
  circle: CONTROLLER_BUTTONS.MOON,
  square: CONTROLLER_BUTTONS.BOX,
  triangle: CONTROLLER_BUTTONS.PYRAMID,
  r1: CONTROLLER_BUTTONS.R1,
  l1: CONTROLLER_BUTTONS.L1,
};

const MAX_LOGS = 160;

const formatLogTime = () => {
  const now = new Date();
  const h = String(now.getHours()).padStart(2, "0");
  const m = String(now.getMinutes()).padStart(2, "0");
  const s = String(now.getSeconds()).padStart(2, "0");
  return `${h}:${m}:${s}`;
};

const clampNumber = (val: unknown, min: number, max: number, fallback: number) => {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, num));
};

const loadPersistedConfig = (): GbfrAutoConfig => {
  if (typeof window === "undefined") {
    return { ...DEFAULT_GBFR_AUTO_CONFIG };
  }
  try {
    const raw = window.localStorage.getItem(GBFR_CONFIG_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_GBFR_AUTO_CONFIG };
    const parsed = JSON.parse(raw);
    return {
      threshold: clampNumber(parsed?.threshold, 0.55, 0.95, DEFAULT_GBFR_AUTO_CONFIG.threshold),
      battlePollMs: Math.round(
        clampNumber(parsed?.battlePollMs, 800, 5000, DEFAULT_GBFR_AUTO_CONFIG.battlePollMs)
      ),
      menuPollMs: Math.round(
        clampNumber(parsed?.menuPollMs, 500, 4000, DEFAULT_GBFR_AUTO_CONFIG.menuPollMs)
      ),
      confirmButton: parsed?.confirmButton === "circle" ? "circle" : "cross",
      repeatButton: ["square", "triangle", "r1", "l1"].includes(parsed?.repeatButton)
        ? parsed.repeatButton
        : "square",
      holdMoveForward:
        typeof parsed?.holdMoveForward === "boolean"
          ? parsed.holdMoveForward
          : DEFAULT_GBFR_AUTO_CONFIG.holdMoveForward,
      autoLockOn:
        typeof parsed?.autoLockOn === "boolean"
          ? parsed.autoLockOn
          : DEFAULT_GBFR_AUTO_CONFIG.autoLockOn,
      relockIntervalSec: Math.round(
        clampNumber(parsed?.relockIntervalSec, 0, 60, DEFAULT_GBFR_AUTO_CONFIG.relockIntervalSec)
      ),
      battleAssistTap: ["none", "square", "triangle", "cross"].includes(parsed?.battleAssistTap)
        ? parsed.battleAssistTap
        : "none",
      maxRuns: Math.round(clampNumber(parsed?.maxRuns, 0, 9999, 0)),
      stuckTimeoutSec: Math.round(clampNumber(parsed?.stuckTimeoutSec, 0, 1800, 180)),
      ecoMode: Boolean(parsed?.ecoMode),
      ecoMuteAudio:
        typeof parsed?.ecoMuteAudio === "boolean"
          ? parsed.ecoMuteAudio
          : DEFAULT_GBFR_AUTO_CONFIG.ecoMuteAudio,
    };
  } catch {
    return { ...DEFAULT_GBFR_AUTO_CONFIG };
  }
};

export interface UseGbfrAutoOptions {
  connected: boolean;
  captureLuma: () => GbfrFrameLuma | null;
  captureColorSnapshot: () => GbfrColorSnapshot | null;
  onEcoAudioOverride?: (shouldMute: boolean | null) => void;
  onNotify?: (message: string, color?: "success" | "warning" | "danger" | "default") => void;
}

export function useGbfrAuto(options: UseGbfrAutoOptions) {
  const { connected, captureLuma, captureColorSnapshot, onEcoAudioOverride, onNotify } = options;

  const [config, setConfig] = useState<GbfrAutoConfig>(() => loadPersistedConfig());
  const [running, setRunning] = useState(false);
  const [currentPage, setCurrentPage] = useState<GbfrPageState>("unknown");
  const [loopCount, setLoopCount] = useState(0);
  const [startedAtMs, setStartedAtMs] = useState<number | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [lastScores, setLastScores] = useState<Partial<Record<GbfrTemplateKey, GbfrMatchScore | null>>>({});
  const [logs, setLogs] = useState<GbfrLogEntry[]>([]);
  const [templatesReady, setTemplatesReady] = useState(false);
  const [templateAssets, setTemplateAssets] = useState<Partial<Record<GbfrTemplateKey, GbfrTemplateAsset>>>({});
  const [customTemplateKeys, setCustomTemplateKeys] = useState<GbfrTemplateKey[]>([]);
  const [ecoCurtainActive, setEcoCurtainActive] = useState(false);

  const configRef = useRef<GbfrAutoConfig>(config);
  const runningRef = useRef(false);
  const templatesRef = useRef<Partial<Record<GbfrTemplateKey, GbfrPreparedTemplate>>>({});
  const captureLumaRef = useRef(captureLuma);
  const captureColorSnapshotRef = useRef(captureColorSnapshot);
  const onNotifyRef = useRef(onNotify);
  const onEcoAudioOverrideRef = useRef(onEcoAudioOverride);

  const loopTimerRef = useRef<number | null>(null);
  const pulseTimerRef = useRef<number | null>(null);
  const hasBattleRef = useRef(false);
  const lastPageRef = useRef<GbfrPageState>("unknown");
  const lastRelockAtMsRef = useRef(0);
  const unknownSinceMsRef = useRef<number | null>(null);
  const loopCountRef = useRef(0);
  const logSeqRef = useRef(1);

  useEffect(() => {
    configRef.current = config;
    if (typeof window !== "undefined") {
      try {
        window.localStorage.setItem(GBFR_CONFIG_STORAGE_KEY, JSON.stringify(config));
      } catch {
        // ignore quota errors
      }
    }
  }, [config]);

  useEffect(() => {
    captureLumaRef.current = captureLuma;
    captureColorSnapshotRef.current = captureColorSnapshot;
    onNotifyRef.current = onNotify;
    onEcoAudioOverrideRef.current = onEcoAudioOverride;
  }, [captureLuma, captureColorSnapshot, onNotify, onEcoAudioOverride]);

  const appendLog = useCallback((message: string, level: GbfrLogEntry["level"] = "info") => {
    const entry: GbfrLogEntry = {
      id: logSeqRef.current++,
      time: formatLogTime(),
      message,
      level,
    };
    setLogs((prev) => {
      const next = [...prev, entry];
      return next.length > MAX_LOGS ? next.slice(next.length - MAX_LOGS) : next;
    });
  }, []);

  const clearLogs = useCallback(() => {
    setLogs([]);
  }, []);

  const clearTimers = useCallback(() => {
    if (loopTimerRef.current !== null) {
      window.clearTimeout(loopTimerRef.current);
      loopTimerRef.current = null;
    }
    if (pulseTimerRef.current !== null) {
      window.clearTimeout(pulseTimerRef.current);
      pulseTimerRef.current = null;
    }
  }, []);

  const sendAutomationState = useCallback(
    (payload: {
      active: boolean;
      buttons?: number;
      leftX?: number;
      leftY?: number;
      rightX?: number;
      rightY?: number;
      l2State?: number;
      r2State?: number;
    }) => {
      Ipc.sendStreamAutomationState({
        active: payload.active,
        buttons: payload.buttons ?? 0,
        leftX: payload.leftX ?? 0,
        leftY: payload.leftY ?? 0,
        rightX: payload.rightX ?? 0,
        rightY: payload.rightY ?? 0,
        l2State: payload.l2State ?? 0,
        r2State: payload.r2State ?? 0,
      });
    },
    []
  );

  const pulseButton = useCallback(
    (buttonMask: number, holdMs: number, baseLeftY = 0) => {
      if (pulseTimerRef.current !== null) {
        window.clearTimeout(pulseTimerRef.current);
        pulseTimerRef.current = null;
      }
      sendAutomationState({
        active: true,
        buttons: buttonMask,
        leftY: baseLeftY,
      });
      pulseTimerRef.current = window.setTimeout(() => {
        pulseTimerRef.current = null;
        if (!runningRef.current) {
          sendAutomationState({ active: false });
          return;
        }
        sendAutomationState({
          active: true,
          buttons: 0,
          leftY: baseLeftY,
        });
      }, holdMs);
    },
    [sendAutomationState]
  );

  const loadTemplates = useCallback(async () => {
    let customMap: Record<string, string> = {};
    try {
      const result = await Ipc.send("app", "gbfrListCustomTemplates");
      if (result && typeof result === "object") {
        customMap = result as Record<string, string>;
      }
    } catch {
      customMap = {};
    }

    const nextPrepared: Partial<Record<GbfrTemplateKey, GbfrPreparedTemplate>> = {};
    const nextAssets: Partial<Record<GbfrTemplateKey, GbfrTemplateAsset>> = {};
    const customKeys: GbfrTemplateKey[] = [];

    for (const key of GBFR_TEMPLATE_KEYS) {
      const customUrl = customMap[key];
      const url = customUrl || `/gbfr-templates/${key}.png`;
      try {
        const gray = await loadTemplateImageToGray(url);
        nextPrepared[key] = new GbfrPreparedTemplate(key, gray);
        nextAssets[key] = {
          key,
          previewUrl: url,
          isCustom: Boolean(customUrl),
          width: gray.width,
          height: gray.height,
          gray: gray.data,
        };
        if (customUrl) {
          customKeys.push(key);
        }
      } catch (err) {
        appendLog(`加载模板 ${key} 失败: ${err instanceof Error ? err.message : String(err)}`, "warn");
      }
    }

    templatesRef.current = nextPrepared;
    setTemplateAssets(nextAssets);
    setCustomTemplateKeys(customKeys);
    setTemplatesReady(Object.keys(nextPrepared).length > 0);
  }, [appendLog]);

  useEffect(() => {
    void loadTemplates();
  }, [loadTemplates]);

  const stop = useCallback(
    (reason?: string, notifyColor: "default" | "success" | "warning" = "default") => {
      const wasRunning = runningRef.current;
      runningRef.current = false;
      clearTimers();
      sendAutomationState({ active: false });
      setRunning(false);
      setEcoCurtainActive(false);
      onEcoAudioOverrideRef.current?.(null);

      if (wasRunning) {
        const total = loopCountRef.current;
        const msg = reason || `已停止自动战斗，共完成 ${total} 次`;
        appendLog(msg, notifyColor === "warning" ? "warn" : notifyColor === "success" ? "success" : "info");
        onNotifyRef.current?.(msg, notifyColor);
      }
    },
    [appendLog, clearTimers, sendAutomationState]
  );

  const runTickRef = useRef<() => void>(() => undefined);

  runTickRef.current = () => {
    if (!runningRef.current) {
      return;
    }

    const cfg = configRef.current;
    const luma = captureLumaRef.current();
    if (!luma) {
      loopTimerRef.current = window.setTimeout(() => runTickRef.current(), cfg.menuPollMs);
      return;
    }

    const classification = classifyGbfrPage(luma, templatesRef.current, cfg.threshold);
    const page = classification.page;
    setCurrentPage(page);
    setLastScores((prev) => ({ ...prev, ...classification.scores }));

    const now = Date.now();
    const prevPage = lastPageRef.current;
    lastPageRef.current = page;

    if (page === "unknown") {
      if (unknownSinceMsRef.current === null) {
        unknownSinceMsRef.current = now;
      } else if (
        cfg.stuckTimeoutSec > 0 &&
        now - unknownSinceMsRef.current >= cfg.stuckTimeoutSec * 1000
      ) {
        stop(`连续 ${cfg.stuckTimeoutSec} 秒未识别到页面，已自动停止保护`, "warning");
        return;
      }
    } else {
      unknownSinceMsRef.current = null;
    }

    if (page === "battle") {
      hasBattleRef.current = true;
      const baseLeftY = cfg.holdMoveForward ? -32767 : 0;

      if (prevPage !== "battle") {
        appendLog("检测到战斗中，开始自动托管", "info");
      }

      const needLockOn =
        cfg.autoLockOn &&
        (prevPage !== "battle" ||
          (cfg.relockIntervalSec > 0 && now - lastRelockAtMsRef.current >= cfg.relockIntervalSec * 1000));

      if (needLockOn) {
        lastRelockAtMsRef.current = now;
        pulseButton(CONTROLLER_BUTTONS.R3, 140, baseLeftY);
      } else if (cfg.battleAssistTap !== "none") {
        pulseButton(BUTTON_CHOICE_TO_MASK[cfg.battleAssistTap], 120, baseLeftY);
      } else {
        sendAutomationState({
          active: true,
          buttons: 0,
          leftY: baseLeftY,
        });
      }

      loopTimerRef.current = window.setTimeout(() => runTickRef.current(), cfg.battlePollMs);
      return;
    }

    // Non-battle states: release battle stick hold and act on settlement/menu
    if (
      (page === "score" || page === "reward_again" || page === "reward_exit") &&
      hasBattleRef.current
    ) {
      hasBattleRef.current = false;
      loopCountRef.current += 1;
      setLoopCount(loopCountRef.current);
      appendLog(`完成第 ${loopCountRef.current} 次战斗`, "success");

      if (cfg.maxRuns > 0 && loopCountRef.current >= cfg.maxRuns) {
        stop(`已达到目标次数 (${cfg.maxRuns} 次)，自动停止`, "success");
        return;
      }
    }

    if (page === "reward_exit") {
      const repeatMask = BUTTON_CHOICE_TO_MASK[cfg.repeatButton];
      if (prevPage !== "reward_exit") {
        appendLog(`结算界面切换再次挑战 (${cfg.repeatButton.toUpperCase()})`, "info");
      }
      pulseButton(repeatMask, 180, 0);
    } else if (page === "reward_again") {
      const confirmMask = BUTTON_CHOICE_TO_MASK[cfg.confirmButton];
      if (prevPage !== "reward_again") {
        appendLog(`确认再次挑战 (${cfg.confirmButton.toUpperCase()})`, "info");
      }
      pulseButton(confirmMask, 160, 0);
    } else if (page === "pause") {
      const confirmMask = BUTTON_CHOICE_TO_MASK[cfg.confirmButton];
      pulseButton(confirmMask, 160, 0);
    } else {
      const confirmMask = BUTTON_CHOICE_TO_MASK[cfg.confirmButton];
      pulseButton(confirmMask, 150, 0);
    }

    loopTimerRef.current = window.setTimeout(() => runTickRef.current(), cfg.menuPollMs);
  };

  const start = useCallback(() => {
    if (runningRef.current) return;
    if (!connected) {
      onNotifyRef.current?.("请先连接 PS5 串流后再启动挂机", "warning");
      return;
    }
    if (!templatesReady) {
      onNotifyRef.current?.("GBFR 模板尚未加载完成，请稍候", "warning");
      return;
    }

    clearTimers();
    runningRef.current = true;
    hasBattleRef.current = false;
    lastPageRef.current = "unknown";
    lastRelockAtMsRef.current = 0;
    unknownSinceMsRef.current = null;
    loopCountRef.current = 0;

    setRunning(true);
    setLoopCount(0);
    setCurrentPage("unknown");
    setStartedAtMs(Date.now());
    setElapsedSec(0);

    const cfg = configRef.current;
    if (cfg.ecoMode) {
      setEcoCurtainActive(true);
      onEcoAudioOverrideRef.current?.(cfg.ecoMuteAudio ? true : null);
    } else {
      setEcoCurtainActive(false);
      onEcoAudioOverrideRef.current?.(null);
    }

    appendLog("启动 GBFR 自动循环", "success");
    onNotifyRef.current?.("GBFR 自动循环已启动 (F2 或 LB+RB+Menu 停止)", "success");
    loopTimerRef.current = window.setTimeout(() => runTickRef.current(), 80);
  }, [appendLog, clearTimers, connected, templatesReady]);

  const toggle = useCallback(() => {
    if (runningRef.current) {
      stop();
    } else {
      start();
    }
  }, [start, stop]);

  const updateConfig = useCallback((partial: Partial<GbfrAutoConfig>) => {
    setConfig((prev) => {
      const next = { ...prev, ...partial };
      configRef.current = next;
      if (runningRef.current && "ecoMuteAudio" in partial) {
        onEcoAudioOverrideRef.current?.(next.ecoMode && next.ecoMuteAudio ? true : null);
      }
      return next;
    });
  }, []);

  const setEcoCurtain = useCallback((active: boolean) => {
    setEcoCurtainActive(active);
    if (active && configRef.current.ecoMuteAudio) {
      onEcoAudioOverrideRef.current?.(true);
    } else {
      onEcoAudioOverrideRef.current?.(null);
    }
  }, []);

  const testCurrentFrame = useCallback(() => {
    const luma = captureLumaRef.current();
    if (!luma) {
      appendLog("当前无可用串流画面帧，无法检测", "warn");
      return null;
    }
    const allScores = evaluateAllTemplates(luma, templatesRef.current, configRef.current.threshold);
    setLastScores(allScores);
    const classified = classifyGbfrPage(luma, templatesRef.current, configRef.current.threshold);
    setCurrentPage(classified.page);
    appendLog(`单次检测结果: ${classified.page}`, "info");
    return allScores;
  }, [appendLog]);

  const saveCustomTemplate = useCallback(
    async (key: GbfrTemplateKey, dataUrl: string) => {
      await Ipc.send("app", "gbfrSaveCustomTemplate", { key, dataUrl });
      await loadTemplates();
      appendLog(`已保存自定义模板: ${key}`, "success");
      onNotifyRef.current?.(`已保存自定义模板: ${key}`, "success");
    },
    [appendLog, loadTemplates]
  );

  const resetTemplate = useCallback(
    async (key: GbfrTemplateKey) => {
      await Ipc.send("app", "gbfrResetCustomTemplate", { key });
      await loadTemplates();
      appendLog(`已恢复默认模板: ${key}`, "info");
    },
    [appendLog, loadTemplates]
  );

  const resetAllTemplates = useCallback(async () => {
    await Ipc.send("app", "gbfrResetAllCustomTemplates");
    await loadTemplates();
    appendLog("已全部恢复默认模板", "info");
  }, [appendLog, loadTemplates]);

  // Elapsed timer when running
  useEffect(() => {
    if (!running || startedAtMs === null) {
      return;
    }
    const id = window.setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - startedAtMs) / 1000));
    }, 1000);
    return () => window.clearInterval(id);
  }, [running, startedAtMs]);

  // Stop safely on disconnect
  useEffect(() => {
    if (!connected && runningRef.current) {
      stop("串流已断开，自动停止挂机", "warning");
    }
  }, [connected, stop]);

  // Ensure automation controller state is released on unmount
  useEffect(() => {
    return () => {
      runningRef.current = false;
      clearTimers();
      Ipc.sendStreamAutomationState({ active: false });
      onEcoAudioOverrideRef.current?.(null);
    };
  }, [clearTimers]);

  const runsPerHour = elapsedSec >= 10 ? Math.round((loopCount / elapsedSec) * 3600) : 0;

  return {
    config,
    updateConfig,
    running,
    currentPage,
    loopCount,
    elapsedSec,
    runsPerHour,
    lastScores,
    logs,
    clearLogs,
    templatesReady,
    templateAssets,
    customTemplateKeys,
    ecoCurtainActive,
    setEcoCurtain,
    start,
    stop,
    toggle,
    testCurrentFrame,
    captureSnapshot: () => captureColorSnapshotRef.current(),
    saveCustomTemplate,
    resetTemplate,
    resetAllTemplates,
    reloadTemplates: loadTemplates,
  };
}
