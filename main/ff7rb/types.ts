export const FF7RB_BUTTONS = {
  CROSS: 1 << 0,
  MOON: 1 << 1,
  BOX: 1 << 2,
  PYRAMID: 1 << 3,
  DPAD_LEFT: 1 << 4,
  DPAD_RIGHT: 1 << 5,
  DPAD_UP: 1 << 6,
  DPAD_DOWN: 1 << 7,
  L1: 1 << 8,
  R1: 1 << 9,
  L3: 1 << 10,
  R3: 1 << 11,
  OPTIONS: 1 << 12,
  SHARE: 1 << 13,
  TOUCHPAD: 1 << 14,
  PS: 1 << 15,
  ANALOG_L2: 1 << 16,
  ANALOG_R2: 1 << 17,
} as const;

export interface Ff7rbControllerOutput {
  buttons: number;
  l2State: number;
  r2State: number;
  leftX: number;
  leftY: number;
  rightX: number;
  rightY: number;
  preserveTriggerButtons?: boolean;
}

export const neutralFf7rbControllerOutput = (): Ff7rbControllerOutput => ({
  buttons: 0,
  l2State: 0,
  r2State: 0,
  leftX: 0,
  leftY: 0,
  rightX: 0,
  rightY: 0,
});

// ======================== Piano Types ========================

export type PianoHand = "S" | "L" | "R" | "B";

export interface PianoNoteEvent {
  hand: PianoHand;
  note: string;
  postDelaySec: number;
  cumTimeMs: number;
}

export interface PianoSongSummary {
  id: string;
  title: string;
  isBuiltin: boolean;
  totalNotes: number;
  durationSec: number;
  startOffsetMs: number;
}

export interface PianoConfig {
  selectedSongId: string;
  leadOffsetMs: number;
  noteHoldMs: number;
  autoPressCross: boolean;
  songStartOffsetsMs: Record<string, number>;
}

export type PianoPlayState = "idle" | "starting" | "playing" | "finished" | "aborted";

export interface PianoStatus {
  state: PianoPlayState;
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
}

// ======================== Crunch-Off Types ========================

export type CrunchButton = "L2" | "R2" | "L1" | "R1";
export type CrunchMode = "auto_vision" | "gamepad_semi";
export type CrunchPathPreset =
  | "auto"
  | "hourglass_r1_l1_r2_l2"
  | "hourglass_l1_r1_l2_r2"
  | "ccw_square"
  | "cw_square";

export type CrunchPhase =
  | "IDLE"
  | "LEARNING"
  | "VISIBLE_SYNC"
  | "BLIND_PACE"
  | "QTE_YELLOW"
  | "QTE_GREEN_HOLD"
  | "QTE_GREEN_PUSH"
  | "SEMI_READY";

export type CrunchQteKind = "yellow" | "green";

export interface NormalizedRoiBox {
  button: CrunchButton;
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}

export interface CrunchRoiStats {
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
}

export interface CrunchVisionSnapshot {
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
  detectedQteKind: CrunchQteKind | null;
  activeCyanButton: CrunchButton | null;
  uiVisible: boolean;
}

export interface CrunchConfig {
  mode: CrunchMode;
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
}

export interface CrunchStatus {
  active: boolean;
  mode: CrunchMode;
  phase: CrunchPhase;
  sequence: CrunchButton[];
  sequenceLearned: boolean;
  currentIndex: number;
  currentTarget: CrunchButton;
  pendingQteButton: CrunchButton | null;
  pendingQteKind: CrunchQteKind | null;
  estBeatMs: number;
  beatCount: number;
  repCount: number;
  yellowCount: number;
  greenCount: number;
  lastPressedButton: CrunchButton | null;
  lastPressedAtMs: number;
  visionActive: boolean;
  videoInfo: {
    mode: string;
    width: number;
    height: number;
    format: string;
    isHdr: boolean;
  };
  lastTriggerEffect: {
    typeLeft?: number;
    typeRight?: number;
    left?: number[];
    right?: number[];
    atMs: number;
  } | null;
  lastVision: CrunchVisionSnapshot | null;
  lastError: string | null;
  config: CrunchConfig;
}

// ======================== Combined Status ========================

export type Ff7rbActiveTab = "piano" | "crunch";

export interface Ff7rbAssistStatus {
  activeTab: Ff7rbActiveTab;
  activeFeature: "none" | "piano" | "crunch";
  rttMs: number;
  piano: PianoStatus;
  crunch: CrunchStatus;
  recentLogs: string[];
}
