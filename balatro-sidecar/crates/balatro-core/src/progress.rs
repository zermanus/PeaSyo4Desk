use crate::catalog::{ALL_JOKERS, ChallengeId, DeckId, Stake};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeckProgress {
    pub key: String,
    pub name: String,
    pub highest_cleared_stake: Option<Stake>,
    pub gold_cleared: bool,
    pub unlocked_up_to: Stake,
    pub auto_detected: bool,
    pub last_verified_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChallengeProgress {
    pub key: String,
    pub name: String,
    pub cleared: bool,
    pub auto_detected: bool,
    pub last_verified_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JokerProgress {
    pub key: String,
    pub name: String,
    pub highest_sticker: Option<Stake>,
    pub gold_sticker: bool,
    pub auto_detected: bool,
    pub last_verified_ms: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct BotStats {
    pub total_runs: u64,
    pub wins: u64,
    pub losses: u64,
    pub fast_resets: u64,
    pub stickers_earned: u64,
    pub total_elapsed_sec: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProgressSummary {
    pub decks_gold_cleared: usize,
    pub decks_total: usize,
    pub challenges_cleared: usize,
    pub challenges_total: usize,
    pub jokers_gold_stickered: usize,
    pub jokers_total: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProgressStore {
    pub version: u32,
    pub decks: BTreeMap<String, DeckProgress>,
    pub challenges: BTreeMap<String, ChallengeProgress>,
    pub jokers: BTreeMap<String, JokerProgress>,
    pub stats: BotStats,
}

impl Default for ProgressStore {
    fn default() -> Self {
        let mut decks = BTreeMap::new();
        for d in DeckId::ALL {
            decks.insert(
                d.key().to_string(),
                DeckProgress {
                    key: d.key().to_string(),
                    name: d.display_name().to_string(),
                    highest_cleared_stake: None,
                    gold_cleared: false,
                    unlocked_up_to: Stake::White,
                    auto_detected: false,
                    last_verified_ms: 0,
                },
            );
        }

        let mut challenges = BTreeMap::new();
        for c in ChallengeId::ALL {
            challenges.insert(
                c.key().to_string(),
                ChallengeProgress {
                    key: c.key().to_string(),
                    name: c.display_name().to_string(),
                    cleared: false,
                    auto_detected: false,
                    last_verified_ms: 0,
                },
            );
        }

        let mut jokers = BTreeMap::new();
        for j in ALL_JOKERS {
            jokers.insert(
                j.key.to_string(),
                JokerProgress {
                    key: j.key.to_string(),
                    name: j.name.to_string(),
                    highest_sticker: None,
                    gold_sticker: false,
                    auto_detected: false,
                    last_verified_ms: 0,
                },
            );
        }

        Self {
            version: 1,
            decks,
            challenges,
            jokers,
            stats: BotStats::default(),
        }
    }
}

impl ProgressStore {
    /// Ensures any missing entries from catalog updates are backfilled cleanly.
    pub fn normalize(&mut self) {
        let defaults = Self::default();
        for (k, v) in defaults.decks {
            self.decks.entry(k).or_insert(v);
        }
        for (k, v) in defaults.challenges {
            self.challenges.entry(k).or_insert(v);
        }
        for (k, v) in defaults.jokers {
            self.jokers.entry(k).or_insert(v);
        }
    }

    pub fn merge_visual_deck_scan(
        &mut self,
        deck: DeckId,
        detected_highest_stake: Option<Stake>,
        now_ms: u64,
    ) -> bool {
        let entry = self.decks.entry(deck.key().to_string()).or_insert_with(|| DeckProgress {
            key: deck.key().to_string(),
            name: deck.display_name().to_string(),
            highest_cleared_stake: None,
            gold_cleared: false,
            unlocked_up_to: Stake::White,
            auto_detected: false,
            last_verified_ms: 0,
        });
        let mut changed = false;
        if let Some(stake) = detected_highest_stake {
            if entry.highest_cleared_stake.map(|s| stake > s).unwrap_or(true) {
                entry.highest_cleared_stake = Some(stake);
                entry.auto_detected = true;
                changed = true;
            }
            if stake == Stake::Gold && !entry.gold_cleared {
                entry.gold_cleared = true;
                changed = true;
            }
            let next_unlocked = stake.next().unwrap_or(Stake::Gold);
            if next_unlocked > entry.unlocked_up_to {
                entry.unlocked_up_to = next_unlocked;
                changed = true;
            }
        }
        entry.last_verified_ms = now_ms;
        changed
    }

    pub fn merge_visual_challenge_scan(
        &mut self,
        challenge: ChallengeId,
        cleared: bool,
        now_ms: u64,
    ) -> bool {
        let entry = self
            .challenges
            .entry(challenge.key().to_string())
            .or_insert_with(|| ChallengeProgress {
                key: challenge.key().to_string(),
                name: challenge.display_name().to_string(),
                cleared: false,
                auto_detected: false,
                last_verified_ms: 0,
            });
        let mut changed = false;
        if cleared && !entry.cleared {
            entry.cleared = true;
            entry.auto_detected = true;
            changed = true;
        }
        entry.last_verified_ms = now_ms;
        changed
    }

    pub fn merge_visual_joker_scan(
        &mut self,
        joker_key: &str,
        detected_sticker: Option<Stake>,
        now_ms: u64,
    ) -> bool {
        let Some(entry) = self.jokers.get_mut(joker_key) else {
            return false;
        };
        let mut changed = false;
        if let Some(stake) = detected_sticker {
            if entry.highest_sticker.map(|s| stake > s).unwrap_or(true) {
                entry.highest_sticker = Some(stake);
                entry.auto_detected = true;
                changed = true;
            }
            if stake == Stake::Gold && !entry.gold_sticker {
                entry.gold_sticker = true;
                changed = true;
            }
        }
        entry.last_verified_ms = now_ms;
        changed
    }

    /// Returns the next (Deck, Stake) target needed for Completionist+, skipping cleared decks/stakes.
    pub fn next_deck_goal(&self) -> Option<(DeckId, Stake)> {
        // Order easiest/fastest decks first, leave Black Deck for later or natural order
        let preferred_order = [
            DeckId::Yellow,
            DeckId::Blue,
            DeckId::Checkered,
            DeckId::Ghost,
            DeckId::Abandoned,
            DeckId::Red,
            DeckId::Green,
            DeckId::Magic,
            DeckId::Zodiac,
            DeckId::Anaglyph,
            DeckId::Plasma,
            DeckId::Nebula,
            DeckId::Painted,
            DeckId::Erratic,
            DeckId::Black,
        ];
        for deck in preferred_order {
            if let Some(p) = self.decks.get(deck.key()) {
                if !p.gold_cleared {
                    let target_stake = p
                        .highest_cleared_stake
                        .and_then(|s| s.next())
                        .unwrap_or(Stake::White);
                    return Some((deck, target_stake));
                }
            }
        }
        None
    }

    /// Returns the next uncleared Challenge (easiest tier first to clear fast).
    pub fn next_challenge_goal(&self) -> Option<ChallengeId> {
        let mut pending: Vec<ChallengeId> = ChallengeId::ALL
            .into_iter()
            .filter(|c| !self.challenges.get(c.key()).map(|p| p.cleared).unwrap_or(false))
            .collect();
        pending.sort_by_key(|c| c.def().difficulty_tier);
        pending.into_iter().next()
    }

    pub fn remaining_unstickered_jokers(&self) -> Vec<&JokerProgress> {
        self.jokers.values().filter(|j| !j.gold_sticker).collect()
    }

    pub fn summary(&self) -> ProgressSummary {
        ProgressSummary {
            decks_gold_cleared: self.decks.values().filter(|d| d.gold_cleared).count(),
            decks_total: self.decks.len(),
            challenges_cleared: self.challenges.values().filter(|c| c.cleared).count(),
            challenges_total: self.challenges.len(),
            jokers_gold_stickered: self.jokers.values().filter(|j| j.gold_sticker).count(),
            jokers_total: self.jokers.len(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skips_cleared_decks_and_advances_stake() {
        let mut store = ProgressStore::default();
        assert_eq!(store.next_deck_goal(), Some((DeckId::Yellow, Stake::White)));
        store.merge_visual_deck_scan(DeckId::Yellow, Some(Stake::Gold), 100);
        store.merge_visual_deck_scan(DeckId::Blue, Some(Stake::Purple), 100);
        assert_eq!(store.next_deck_goal(), Some((DeckId::Blue, Stake::Orange)));
        assert_eq!(store.summary().decks_gold_cleared, 1);
    }

    #[test]
    fn tracks_150_jokers_and_20_challenges() {
        let mut store = ProgressStore::default();
        assert_eq!(store.summary().jokers_total, 150);
        assert_eq!(store.summary().challenges_total, 20);
        store.merge_visual_joker_scan("j_blueprint", Some(Stake::Gold), 50);
        assert_eq!(store.summary().jokers_gold_stickered, 1);
        assert_eq!(store.remaining_unstickered_jokers().len(), 149);
    }
}
