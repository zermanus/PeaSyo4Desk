export type GbfrTemplateKey =
  | "flag_battle"
  | "flag_battleresult"
  | "flag_again"
  | "flag_exit"
  | "flag_continue";

export const GBFR_TEMPLATE_KEYS: readonly GbfrTemplateKey[] = [
  "flag_battle",
  "flag_battleresult",
  "flag_again",
  "flag_exit",
  "flag_continue",
] as const;

export type GbfrPageState =
  | "unknown"
  | "battle"
  | "score"
  | "reward_exit"
  | "reward_again"
  | "pause";

export type GbfrButtonChoice = "cross" | "circle" | "square" | "triangle" | "r1" | "l1";
export type GbfrConfirmButtonChoice = "cross" | "circle";
export type GbfrRepeatButtonChoice = "square" | "triangle" | "r1" | "l1";
export type GbfrAssistTapChoice = "none" | "square" | "triangle" | "cross";

export interface GbfrAutoConfig {
  threshold: number;
  battlePollMs: number;
  menuPollMs: number;
  confirmButton: GbfrConfirmButtonChoice;
  repeatButton: GbfrRepeatButtonChoice;
  holdMoveForward: boolean;
  autoLockOn: boolean;
  relockIntervalSec: number;
  battleAssistTap: GbfrAssistTapChoice;
  maxRuns: number;
  stuckTimeoutSec: number;
  ecoMode: boolean;
  ecoMuteAudio: boolean;
}

export const DEFAULT_GBFR_AUTO_CONFIG: GbfrAutoConfig = {
  threshold: 0.78,
  battlePollMs: 2500,
  menuPollMs: 1100,
  confirmButton: "cross",
  repeatButton: "square",
  holdMoveForward: true,
  autoLockOn: true,
  relockIntervalSec: 12,
  battleAssistTap: "none",
  maxRuns: 0,
  stuckTimeoutSec: 180,
  ecoMode: false,
  ecoMuteAudio: true,
};

export interface GbfrFrameLuma {
  width: number;
  height: number;
  data: Uint8Array;
}

export interface GbfrColorSnapshot {
  width: number;
  height: number;
  dataUrl: string;
}

export interface GbfrMatchResult {
  score: number;
  x: number;
  y: number;
  w: number;
  h: number;
  scale: number;
}

export interface GbfrMatchScore extends GbfrMatchResult {
  key: GbfrTemplateKey;
  matched: boolean;
}

export interface GbfrLogEntry {
  id: number;
  time: string;
  message: string;
  level: "info" | "success" | "warn";
}

export interface GbfrTemplateAsset {
  key: GbfrTemplateKey;
  previewUrl: string;
  isCustom: boolean;
  width: number;
  height: number;
  gray: Uint8Array;
}

export const GBFR_CONFIG_STORAGE_KEY = "peasyo.gbfr_auto.config.v1";

export const GBFR_TEMPLATE_META: Record<
  GbfrTemplateKey,
  { labelKey: string; defaultLabel: string; descKey: string; defaultDesc: string }
> = {
  flag_battle: {
    labelKey: "gbfrTplBattle",
    defaultLabel: "战斗中 (跳跃HUD)",
    descKey: "gbfrTplBattleDesc",
    defaultDesc: "战斗右下角蓝色“跳跃”提示",
  },
  flag_battleresult: {
    labelKey: "gbfrTplResult",
    defaultLabel: "战斗结算标题",
    descKey: "gbfrTplResultDesc",
    defaultDesc: "金色 BATTLE RESULTS 横幅",
  },
  flag_again: {
    labelKey: "gbfrTplAgain",
    defaultLabel: "已选再次挑战",
    descKey: "gbfrTplAgainDesc",
    defaultDesc: "仅截取文字“撤销再次挑战”",
  },
  flag_exit: {
    labelKey: "gbfrTplExit",
    defaultLabel: "未选再次挑战",
    descKey: "gbfrTplExitDesc",
    defaultDesc: "仅截取文字“再次挑战”",
  },
  flag_continue: {
    labelKey: "gbfrTplContinue",
    defaultLabel: "暂停 / 继续",
    descKey: "gbfrTplContinueDesc",
    defaultDesc: "仅截取文字“继续”",
  },
};
