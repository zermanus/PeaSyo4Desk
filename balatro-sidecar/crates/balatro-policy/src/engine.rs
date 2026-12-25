use crate::config::{BotConfig, BotGoalMode};
use balatro_core::{
    find_joker_by_key, BossBlindId, ChallengeId, DeckId, JokerInstance, ProgressStore, Stake,
};
use balatro_vision::ScreenState;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StrategyProfile {
    PairHighCardScaling,
    PlasmaChipsThenXMult,
    BlackSurvivalFastReset,
    GreenNoInterest,
    CheckeredFlush,
    AbandonedNonFace,
    PaintedHeldHand,
    AnaglyphNegativeFarm,
    ErraticAdaptive,
    ChallengeJokerless,
    ChallengeGoldenNeedle,
    ChallengeCruelty,
    ChallengeRuleGeneric,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ControllerAction {
    WaitSettle { ms: u64 },
    Tap { button: String, hold_ms: u64, gap_ms: u64 },
    MoveCursorVerify { direction: String, steps: u8, verify_row: String },
    RestartRun,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BotDecision {
    pub screen: ScreenState,
    pub profile: StrategyProfile,
    pub target_label: String,
    pub reason: String,
    pub should_fast_reset: bool,
    pub actions: Vec<ControllerAction>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunObservation {
    pub screen: ScreenState,
    pub settled: bool,
    pub ante: u8,
    pub money: i32,
    pub hands_left: i32,
    pub discards_left: i32,
    pub blind_target: f64,
    pub estimated_max_hand_score: f64,
    pub deck: DeckId,
    pub stake: Stake,
    pub challenge: Option<ChallengeId>,
    pub upcoming_boss: BossBlindId,
    pub jokers: Vec<JokerInstance>,
    pub has_econ_joker: bool,
    pub has_scaling_joker: bool,
    pub has_blue_seal: bool,
    pub run_over_won: Option<bool>,
}

impl Default for RunObservation {
    fn default() -> Self {
        Self {
            screen: ScreenState::Unknown,
            settled: false,
            ante: 1,
            money: 4,
            hands_left: 4,
            discards_left: 2,
            blind_target: 300.0,
            estimated_max_hand_score: 0.0,
            deck: DeckId::Yellow,
            stake: Stake::Gold,
            challenge: None,
            upcoming_boss: BossBlindId::None,
            jokers: Vec::new(),
            has_econ_joker: false,
            has_scaling_joker: false,
            has_blue_seal: false,
            run_over_won: None,
        }
    }
}

pub fn resolve_strategy_profile(
    goal: BotGoalMode,
    deck: DeckId,
    challenge: Option<ChallengeId>,
    progress: &ProgressStore,
    config: &BotConfig,
) -> StrategyProfile {
    if let Some(c) = challenge {
        return match c {
            ChallengeId::Jokerless => StrategyProfile::ChallengeJokerless,
            ChallengeId::GoldenNeedle => StrategyProfile::ChallengeGoldenNeedle,
            ChallengeId::Cruelty => StrategyProfile::ChallengeCruelty,
            _ => StrategyProfile::ChallengeRuleGeneric,
        };
    }

    if goal == BotGoalMode::AllGoldStickers {
        let remaining = progress.remaining_unstickered_jokers().len();
        if remaining > config.weights.anaglyph_switch_threshold {
            return StrategyProfile::AnaglyphNegativeFarm;
        }
        return StrategyProfile::PairHighCardScaling;
    }

    match deck {
        DeckId::Plasma => StrategyProfile::PlasmaChipsThenXMult,
        DeckId::Black => StrategyProfile::BlackSurvivalFastReset,
        DeckId::Green => StrategyProfile::GreenNoInterest,
        DeckId::Checkered => StrategyProfile::CheckeredFlush,
        DeckId::Abandoned => StrategyProfile::AbandonedNonFace,
        DeckId::Painted => StrategyProfile::PaintedHeldHand,
        DeckId::Erratic => StrategyProfile::ErraticAdaptive,
        DeckId::Anaglyph => StrategyProfile::AnaglyphNegativeFarm,
        _ => StrategyProfile::PairHighCardScaling,
    }
}

/// Evaluates whether a shop Joker should be purchased under the active profile, stickers, and C++ goals.
pub fn score_shop_joker(
    candidate: &JokerInstance,
    ante: u8,
    money: i32,
    price: i32,
    profile: StrategyProfile,
    progress: &ProgressStore,
    config: &BotConfig,
    can_beat_next_blind: bool,
) -> f64 {
    if profile == StrategyProfile::ChallengeJokerless {
        return -1000.0;
    }

    let w = &config.weights;
    let mut score = 0.0;

    if let Some(def) = find_joker_by_key(&candidate.key) {
        score += match def.core_tag {
            "scaling_xmult" => w.xmult_weight * 1.4,
            "xmult" => w.xmult_weight,
            "copy" => w.xmult_weight * 1.6,
            "scaling_mult" => w.scaling_mult_weight * 1.25,
            "scaling_chips" => {
                if profile == StrategyProfile::PlasmaChipsThenXMult && ante <= 4 {
                    w.scaling_chips_weight * 1.8
                } else {
                    w.scaling_chips_weight * 1.15
                }
            }
            "econ" => {
                if ante <= 5 { w.econ_weight } else { w.econ_weight * 0.25 }
            }
            "retrigger" => 1.35,
            "chips" => {
                if profile == StrategyProfile::PlasmaChipsThenXMult && ante <= 4 {
                    w.scaling_chips_weight * 1.5
                } else {
                    0.85
                }
            }
            "mult" => 0.9,
            _ => 0.35,
        };
        if profile == StrategyProfile::AbandonedNonFace
            && matches!(candidate.key.as_str(), "j_photograph" | "j_scary_face" | "j_smiley" | "j_sock_and_buskin" | "j_baron" | "j_triboulet")
        {
            score -= 5.0;
        }
    }

    // Gold Stake Sticker constraints
    let is_core = score >= 1.7;
    if candidate.stickers.rental {
        // Only tolerate rental econ early or Ante 8 sticker pickup
        let late_passenger = config.goal_mode == BotGoalMode::AllGoldStickers && ante >= 7;
        if !late_passenger {
            score += w.rental_penalty;
        }
    }
    if candidate.stickers.eternal && !is_core && ante <= 5 {
        score += w.noncore_eternal_penalty;
    }
    if let Some(left) = candidate.stickers.perishable_rounds_left {
        let rounds_to_win = (8u8.saturating_sub(ante)) * 3;
        let is_passenger_sticker = config.goal_mode == BotGoalMode::AllGoldStickers
            && progress
                .jokers
                .get(&candidate.key)
                .map(|j| !j.gold_sticker)
                .unwrap_or(false)
            && ante >= 6;
        // Note: debuffed perishable jokers still earn Gold Stickers on win!
        if !is_passenger_sticker && left < rounds_to_win && is_core {
            score += w.expiring_perishable_penalty;
        }
    }

    // C++ passenger bonus for unstickered Jokers
    if config.goal_mode == BotGoalMode::AllGoldStickers {
        let needs_sticker = progress
            .jokers
            .get(&candidate.key)
            .map(|j| !j.gold_sticker)
            .unwrap_or(false);
        if needs_sticker && ante >= 6 && can_beat_next_blind {
            score += w.passenger_unstickered_bonus;
        }
    }

    // Respect interest floor unless surviving the next blind requires spending
    let interest_floor = if profile == StrategyProfile::GreenNoInterest {
        0
    } else {
        w.interest_floor
    };
    if can_beat_next_blind && money - price < interest_floor && ante <= 6 {
        score -= 1.6;
    }

    score
}

/// Checks whether Ante 1 ended poorly enough that Fast Reset saves net time per win/sticker.
pub fn should_fast_reset(obs: &RunObservation, config: &BotConfig) -> (bool, String) {
    if !config.fast_reset.enabled || obs.ante != 1 || obs.screen != ScreenState::Shop {
        return (false, String::new());
    }

    let is_hard_mode = obs.deck == DeckId::Black && obs.stake == Stake::Gold
        || matches!(
            obs.challenge,
            Some(ChallengeId::GoldenNeedle) | Some(ChallengeId::Jokerless) | Some(ChallengeId::Cruelty)
        );

    let has_direction = obs.has_scaling_joker || obs.has_econ_joker || obs.has_blue_seal || !obs.jokers.is_empty();

    if config.fast_reset.reset_on_dead_ante1_gold
        && obs.stake == Stake::Gold
        && obs.money < config.fast_reset.min_cash_after_ante1
        && !has_direction
    {
        return (
            true,
            format!(
                "Fast reset: Ante 1 dead start (money=${} < ${}, no econ/scaling/direction)",
                obs.money, config.fast_reset.min_cash_after_ante1
            ),
        );
    }

    if config.fast_reset.aggressive_hard_modes
        && is_hard_mode
        && obs.challenge != Some(ChallengeId::Jokerless)
        && !obs.has_econ_joker
        && !obs.has_scaling_joker
    {
        return (
            true,
            "Fast reset: hard mode Ante 1 lacks econ or scaling anchor".to_string(),
        );
    }

    (false, String::new())
}

pub fn recommended_deck_for_goal(progress: &ProgressStore, config: &BotConfig) -> (DeckId, Stake) {
    match config.goal_mode {
        BotGoalMode::AllGoldStickers => {
            if progress.remaining_unstickered_jokers().len() > config.weights.anaglyph_switch_threshold {
                (DeckId::Anaglyph, Stake::Gold)
            } else {
                (DeckId::Yellow, Stake::Gold)
            }
        }
        _ => progress.next_deck_goal().unwrap_or((DeckId::Yellow, Stake::Gold)),
    }
}

pub fn decide_action(
    obs: &RunObservation,
    progress: &ProgressStore,
    config: &BotConfig,
) -> BotDecision {
    let profile = resolve_strategy_profile(config.goal_mode, obs.deck, obs.challenge, progress, config);
    let target_label = match config.goal_mode {
        BotGoalMode::AllDecksGold => match progress.next_deck_goal() {
            Some((d, s)) => format!("{} ({:?} Stake)", d.display_name(), s),
            None => "All 15 Decks Gold Cleared!".to_string(),
        },
        BotGoalMode::AllChallenges => match progress.next_challenge_goal() {
            Some(c) => format!("Challenge: {}", c.display_name()),
            None => "All 20 Challenges Cleared!".to_string(),
        },
        BotGoalMode::AllGoldStickers => {
            let rem = progress.remaining_unstickered_jokers().len();
            let (d, _) = recommended_deck_for_goal(progress, config);
            format!("C++ ({} jokers left) via {}", rem, d.display_name())
        }
        BotGoalMode::ScanProgressOnly => "Scanning Deck / Challenge / Joker stickers".to_string(),
    };

    if !obs.settled {
        return BotDecision {
            screen: obs.screen,
            profile,
            target_label,
            reason: "Waiting for animation to settle before reading frame".to_string(),
            should_fast_reset: false,
            actions: vec![ControllerAction::WaitSettle { ms: 200 }],
        };
    }

    if config.goal_mode == BotGoalMode::ScanProgressOnly {
        return BotDecision {
            screen: obs.screen,
            profile,
            target_label,
            reason: "Progress scan mode active: inspecting visible screen & stickers".to_string(),
            should_fast_reset: false,
            actions: vec![ControllerAction::WaitSettle { ms: 350 }],
        };
    }

    let (fast_reset, reset_reason) = should_fast_reset(obs, config);
    if fast_reset {
        return BotDecision {
            screen: obs.screen,
            profile,
            target_label,
            reason: reset_reason,
            should_fast_reset: true,
            actions: vec![ControllerAction::RestartRun],
        };
    }

    let (reason, actions) = match obs.screen {
        ScreenState::MainMenu => (
            "On main menu: open Play screen".to_string(),
            vec![ControllerAction::Tap { button: "CROSS".into(), hold_ms: 80, gap_ms: 450 }],
        ),
        ScreenState::DeckSelect => {
            let (d, s) = recommended_deck_for_goal(progress, config);
            (
                format!("Skipping cleared progress -> selecting {} / {:?}", d.display_name(), s),
                vec![ControllerAction::WaitSettle { ms: 300 }],
            )
        }
        ScreenState::ChallengeSelect => (
            "Selecting next uncleared challenge".to_string(),
            vec![ControllerAction::WaitSettle { ms: 300 }],
        ),
        ScreenState::BlindSelect => (
            "Selecting blind (preserving interest / checking Ante Boss)".to_string(),
            vec![ControllerAction::Tap { button: "CROSS".into(), hold_ms: 80, gap_ms: 400 }],
        ),
        ScreenState::PlayHand => (
            format!("In play ({:?}): ready for exact hand solver", profile),
            vec![ControllerAction::WaitSettle { ms: 250 }],
        ),
        ScreenState::CashOut => (
            "Cashing out round reward".to_string(),
            vec![ControllerAction::Tap { button: "CROSS".into(), hold_ms: 80, gap_ms: 350 }],
        ),
        ScreenState::Shop => (
            format!("In shop (Ante {}, ${}): scanning slots with cursor OCR", obs.ante, obs.money),
            vec![ControllerAction::MoveCursorVerify {
                direction: "RIGHT".into(),
                steps: 1,
                verify_row: "shop".into(),
            }],
        ),
        ScreenState::BoosterPack => (
            "In booster pack: evaluating picks".to_string(),
            vec![ControllerAction::WaitSettle { ms: 300 }],
        ),
        ScreenState::GameOver | ScreenState::Victory => (
            "Run finished: starting next run".to_string(),
            vec![ControllerAction::Tap { button: "CROSS".into(), hold_ms: 90, gap_ms: 600 }],
        ),
        _ => (
            "Waiting for recognized Balatro screen".to_string(),
            vec![ControllerAction::WaitSettle { ms: 400 }],
        ),
    };

    BotDecision {
        screen: obs.screen,
        profile,
        target_label,
        reason,
        should_fast_reset: false,
        actions,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fast_reset_triggers_on_dead_ante1_gold() {
        let obs = RunObservation {
            screen: ScreenState::Shop,
            settled: true,
            ante: 1,
            money: 3,
            deck: DeckId::Black,
            stake: Stake::Gold,
            ..Default::default()
        };
        let config = BotConfig::default();
        let (reset, _) = should_fast_reset(&obs, &config);
        assert!(reset);
    }

    #[test]
    fn jokerless_rejects_all_shop_jokers() {
        let progress = ProgressStore::default();
        let config = BotConfig::default();
        let bp = JokerInstance::simple("j_blueprint", "Blueprint");
        let s = score_shop_joker(
            &bp,
            3,
            40,
            10,
            StrategyProfile::ChallengeJokerless,
            &progress,
            &config,
            true,
        );
        assert!(s < -100.0);
    }

    #[test]
    fn cpp_switches_from_anaglyph_to_yellow_for_cleanup() {
        let mut progress = ProgressStore::default();
        let config = BotConfig {
            goal_mode: BotGoalMode::AllGoldStickers,
            ..Default::default()
        };
        assert_eq!(recommended_deck_for_goal(&progress, &config).0, DeckId::Anaglyph);
        // Mark 110 jokers gold stickered -> 40 remaining <= 50 threshold -> Yellow Deck
        for (i, j) in progress.jokers.values_mut().enumerate() {
            if i < 110 {
                j.gold_sticker = true;
            }
        }
        assert_eq!(recommended_deck_for_goal(&progress, &config).0, DeckId::Yellow);
    }
}
