export type BotGoalMode =
  | "all_decks_gold"
  | "all_challenges"
  | "all_gold_stickers"
  | "scan_progress_only";

export type StakeName =
  | "white"
  | "red"
  | "green"
  | "black"
  | "blue"
  | "purple"
  | "orange"
  | "gold";

export interface FastResetConfig {
  enabled: boolean;
  min_cash_after_ante1: number;
  reset_on_dead_ante1_gold: boolean;
  aggressive_hard_modes: boolean;
}

export interface PolicyWeights {
  interest_floor: number;
  scaling_chips_weight: number;
  scaling_mult_weight: number;
  xmult_weight: number;
  econ_weight: number;
  blue_seal_weight: number;
  rental_penalty: number;
  noncore_eternal_penalty: number;
  expiring_perishable_penalty: number;
  passenger_unstickered_bonus: number;
  safety_score_margin: number;
  anaglyph_switch_threshold: number;
}

export interface BotConfig {
  goal_mode: BotGoalMode;
  fast_reset: FastResetConfig;
  weights: PolicyWeights;
  skip_cleared_automatically: boolean;
  save_debug_frames: boolean;
}

export interface DeckProgressEntry {
  key: string;
  name: string;
  highest_cleared_stake: StakeName | null;
  gold_cleared: boolean;
  unlocked_up_to: StakeName;
  auto_detected: boolean;
  last_verified_ms: number;
}

export interface ChallengeProgressEntry {
  key: string;
  name: string;
  cleared: boolean;
  auto_detected: boolean;
  last_verified_ms: number;
}

export interface JokerProgressEntry {
  key: string;
  name: string;
  highest_sticker: StakeName | null;
  gold_sticker: boolean;
  auto_detected: boolean;
  last_verified_ms: number;
}

export interface BotStats {
  total_runs: number;
  wins: number;
  losses: number;
  fast_resets: number;
  stickers_earned: number;
  total_elapsed_sec: number;
}

export interface ProgressSummary {
  decks_gold_cleared: number;
  decks_total: number;
  challenges_cleared: number;
  challenges_total: number;
  jokers_gold_stickered: number;
  jokers_total: number;
}

export interface ProgressStore {
  version: number;
  decks: Record<string, DeckProgressEntry>;
  challenges: Record<string, ChallengeProgressEntry>;
  jokers: Record<string, JokerProgressEntry>;
  stats: BotStats;
}

export type ControllerAction =
  | { kind: "wait_settle"; ms: number }
  | { kind: "tap"; button: string; hold_ms: number; gap_ms: number }
  | { kind: "move_cursor_verify"; direction: string; steps: number; verify_row: string }
  | { kind: "restart_run" };

export interface BotStatusSnapshot {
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
  config: BotConfig;
  summary: ProgressSummary;
  stats: BotStats;
  dataDir: string;
}

export const DEFAULT_BOT_CONFIG: BotConfig = {
  goal_mode: "all_decks_gold",
  fast_reset: {
    enabled: true,
    min_cash_after_ante1: 8,
    reset_on_dead_ante1_gold: true,
    aggressive_hard_modes: true,
  },
  weights: {
    interest_floor: 25,
    scaling_chips_weight: 1.35,
    scaling_mult_weight: 1.55,
    xmult_weight: 2.1,
    econ_weight: 1.25,
    blue_seal_weight: 1.8,
    rental_penalty: -2.4,
    noncore_eternal_penalty: -3.0,
    expiring_perishable_penalty: -1.9,
    passenger_unstickered_bonus: 2.6,
    safety_score_margin: 1.25,
    anaglyph_switch_threshold: 50,
  },
  skip_cleared_automatically: true,
  save_debug_frames: true,
};

export const EMPTY_SUMMARY: ProgressSummary = {
  decks_gold_cleared: 0,
  decks_total: 15,
  challenges_cleared: 0,
  challenges_total: 20,
  jokers_gold_stickered: 0,
  jokers_total: 150,
};
