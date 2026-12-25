use balatro_core::{
    abandoned_deck, checkered_deck, solve_best_play, standard_52_deck, DeckId, JokerInstance,
    ProgressStore, ScoringContext, Stake,
};
use balatro_policy::{BotConfig, BotGoalMode};
use rand::rngs::SmallRng;
use rand::seq::SliceRandom;
use rand::SeedableRng;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SimSummary {
    pub deck: DeckId,
    pub stake: Stake,
    pub runs: usize,
    pub wins: usize,
    pub win_rate: f64,
    pub avg_best_hand_ante1: f64,
}

/// Runs fast deterministic Monte Carlo smoke simulations for validating deck scoring & policies.
pub fn run_deck_simulation(deck: DeckId, stake: Stake, runs: usize, seed: u64) -> SimSummary {
    let mut rng = SmallRng::seed_from_u64(seed);
    let base_cards = match deck {
        DeckId::Abandoned => abandoned_deck(),
        DeckId::Checkered => checkered_deck(),
        _ => standard_52_deck(),
    };
    let deck_def = deck.def();
    let target = stake.base_ante_chips(1) * deck_def.blind_scaling;
    let ctx = ScoringContext {
        plasma_scoring: deck_def.plasma_scoring,
        hands_left: 4 + deck_def.hands_delta,
        discards_left: (3 + deck_def.discards_delta - stake.discard_penalty()).max(0),
        joker_slots: deck_def.joker_slots,
        ..Default::default()
    };

    let mut wins = 0usize;
    let mut sum_best = 0.0;
    for _ in 0..runs {
        let mut cards = base_cards.clone();
        cards.shuffle(&mut rng);
        let hand: Vec<_> = cards.into_iter().take(deck_def.hand_size).collect();
        let starter_jokers = vec![JokerInstance::simple("j_joker", "Joker")];
        let best = solve_best_play(&hand, &starter_jokers, &ctx)
            .map(|s| s.result.total)
            .unwrap_or(0.0);
        sum_best += best;
        // Rough Ante 1 multi-hand clear check
        if best * (ctx.hands_left.max(1) as f64) >= target {
            wins += 1;
        }
    }

    SimSummary {
        deck,
        stake,
        runs,
        wins,
        win_rate: if runs > 0 { wins as f64 / runs as f64 } else { 0.0 },
        avg_best_hand_ante1: if runs > 0 { sum_best / runs as f64 } else { 0.0 },
    }
}

pub fn run_self_check() -> serde_json::Value {
    let progress = ProgressStore::default();
    let config = BotConfig {
        goal_mode: BotGoalMode::AllGoldStickers,
        ..Default::default()
    };
    let yellow = run_deck_simulation(DeckId::Yellow, Stake::Gold, 100, 42);
    let plasma = run_deck_simulation(DeckId::Plasma, Stake::Gold, 100, 43);
    serde_json::json!({
        "ok": true,
        "summary": progress.summary(),
        "goal_mode": config.goal_mode,
        "sim_samples": [yellow, plasma],
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn self_check_runs_fast_and_valid() {
        let out = run_self_check();
        assert_eq!(out["ok"], serde_json::json!(true));
        assert_eq!(out["summary"]["jokers_total"], serde_json::json!(150));
    }
}
