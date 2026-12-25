use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum BotGoalMode {
    #[default]
    AllDecksGold,
    AllChallenges,
    AllGoldStickers,
    ScanProgressOnly,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FastResetConfig {
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Minimum interest/cash target after Ante 1 boss to continue hard runs (e.g. Black Gold / Jokerless)
    #[serde(default = "default_min_cash")]
    pub min_cash_after_ante1: i32,
    /// Require at least one scaling/direction joker or strong econ after Ante 1 on Gold Stake
    #[serde(default = "default_true")]
    pub reset_on_dead_ante1_gold: bool,
    /// Aggressive reset on Black Deck Gold / Golden Needle / Jokerless when start lacks key pieces
    #[serde(default = "default_true")]
    pub aggressive_hard_modes: bool,
}

fn default_true() -> bool {
    true
}

fn default_min_cash() -> i32 {
    8
}

impl Default for FastResetConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            min_cash_after_ante1: 8,
            reset_on_dead_ante1_gold: true,
            aggressive_hard_modes: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PolicyWeights {
    pub interest_floor: i32,
    pub scaling_chips_weight: f64,
    pub scaling_mult_weight: f64,
    pub xmult_weight: f64,
    pub econ_weight: f64,
    pub blue_seal_weight: f64,
    pub rental_penalty: f64,
    pub noncore_eternal_penalty: f64,
    pub expiring_perishable_penalty: f64,
    pub passenger_unstickered_bonus: f64,
    pub safety_score_margin: f64,
    pub anaglyph_switch_threshold: usize,
}

impl Default for PolicyWeights {
    fn default() -> Self {
        Self {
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
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BotConfig {
    #[serde(default)]
    pub goal_mode: BotGoalMode,
    #[serde(default)]
    pub fast_reset: FastResetConfig,
    #[serde(default)]
    pub weights: PolicyWeights,
    #[serde(default = "default_true")]
    pub skip_cleared_automatically: bool,
    #[serde(default = "default_true")]
    pub save_debug_frames: bool,
}

impl Default for BotConfig {
    fn default() -> Self {
        Self {
            goal_mode: BotGoalMode::default(),
            fast_reset: FastResetConfig::default(),
            weights: PolicyWeights::default(),
            skip_cleared_automatically: true,
            save_debug_frames: true,
        }
    }
}
