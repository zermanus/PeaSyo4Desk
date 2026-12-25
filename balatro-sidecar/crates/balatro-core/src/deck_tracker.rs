use crate::cards::{standard_52_deck, JokerInstance, PlayingCard, Rank, Seal, Suit};
use crate::scoring::{solve_best_play, ScoringContext};
use rand::rngs::SmallRng;
use rand::seq::SliceRandom;
use rand::SeedableRng;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeckTracker {
    pub full_deck: Vec<PlayingCard>,
    pub remaining: Vec<PlayingCard>,
}

impl Default for DeckTracker {
    fn default() -> Self {
        let cards = standard_52_deck();
        Self {
            remaining: cards.clone(),
            full_deck: cards,
        }
    }
}

impl DeckTracker {
    pub fn from_deck(cards: Vec<PlayingCard>) -> Self {
        Self {
            remaining: cards.clone(),
            full_deck: cards,
        }
    }

    pub fn reset_round(&mut self) {
        self.remaining = self.full_deck.clone();
    }

    pub fn mark_seen(&mut self, seen: &[PlayingCard]) {
        for c in seen {
            if c.face_down {
                continue;
            }
            if let Some(pos) = self
                .remaining
                .iter()
                .position(|r| r.rank == c.rank && r.suit == c.suit && r.enhancement == c.enhancement)
            {
                self.remaining.remove(pos);
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscardRecommendation {
    pub discard_indices: Vec<usize>,
    pub expected_score: f64,
    pub keep_blue_seal: bool,
}

/// Evaluates candidate discard subsets via Monte Carlo draw simulation against the tracked deck.
pub fn solve_best_discard(
    hand: &[PlayingCard],
    jokers: &[JokerInstance],
    remaining: &[PlayingCard],
    ctx: &ScoringContext,
    samples: usize,
    seed: u64,
) -> Option<DiscardRecommendation> {
    if hand.is_empty() || remaining.is_empty() || ctx.discards_left <= 0 {
        return None;
    }

    // Protect Blue Seal and Steel cards unless discarding yields drastically higher score
    let mut rng = SmallRng::seed_from_u64(seed);
    let current_best = solve_best_play(hand, jokers, ctx)
        .map(|s| s.result.total)
        .unwrap_or(0.0);

    let mut candidates: Vec<Vec<usize>> = Vec::new();
    // Candidate 1: keep highest pair / rank group, discard everything else
    let mut rank_counts = [0usize; 15];
    for c in hand {
        if !c.face_down && !c.is_stone() {
            rank_counts[c.rank.value() as usize] += 1;
        }
    }
    let best_rank = (2..=14)
        .max_by_key(|&r| (rank_counts[r], r))
        .unwrap_or(14);
    let pair_disc: Vec<usize> = (0..hand.len())
        .filter(|&i| {
            hand[i].seal != Seal::Blue
                && (hand[i].face_down || hand[i].rank.value() as usize != best_rank)
        })
        .take(5)
        .collect();
    if !pair_disc.is_empty() {
        candidates.push(pair_disc);
    }

    // Candidate 2: chase majority suit flush
    let majority_suit = Suit::ALL
        .into_iter()
        .max_by_key(|&s| hand.iter().filter(|c| !c.face_down && c.matches_suit(s)).count())
        .unwrap_or(Suit::Spades);
    let flush_disc: Vec<usize> = (0..hand.len())
        .filter(|&i| hand[i].seal != Seal::Blue && (hand[i].face_down || !hand[i].matches_suit(majority_suit)))
        .take(5)
        .collect();
    if !flush_disc.is_empty() && flush_disc.len() <= 4 {
        candidates.push(flush_disc);
    }

    // Candidate 3: discard up to 5 lowest rank cards (excluding seals)
    let mut order: Vec<usize> = (0..hand.len())
        .filter(|&i| hand[i].seal != Seal::Blue)
        .collect();
    order.sort_by_key(|&i| hand[i].rank.value());
    let low_disc: Vec<usize> = order.into_iter().take(5.min(hand.len())).collect();
    if !low_disc.is_empty() {
        candidates.push(low_disc);
    }

    let mut best_rec: Option<DiscardRecommendation> = None;
    let sim_count = samples.max(8);
    let mut pool = remaining.to_vec();

    for disc in candidates {
        let mut sum = 0.0;
        let k = disc.len().min(pool.len());
        for _ in 0..sim_count {
            pool.shuffle(&mut rng);
            let mut next_hand = Vec::with_capacity(hand.len());
            for (i, c) in hand.iter().enumerate() {
                if !disc.contains(&i) {
                    next_hand.push(c.clone());
                }
            }
            for c in pool.iter().take(k) {
                next_hand.push(c.clone());
            }
            sum += solve_best_play(&next_hand, jokers, ctx)
                .map(|s| s.result.total)
                .unwrap_or(0.0);
        }
        let ev = sum / sim_count as f64;
        if ev > current_best
            && best_rec
                .as_ref()
                .map(|b| ev > b.expected_score)
                .unwrap_or(true)
        {
            best_rec = Some(DiscardRecommendation {
                keep_blue_seal: hand.iter().any(|c| c.seal == Seal::Blue),
                discard_indices: disc,
                expected_score: ev,
            });
        }
    }

    best_rec
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FlippedDeduction {
    pub hand_index: usize,
    pub min_rank: Rank,
    pub max_rank: Rank,
    pub inferred_suit: Option<Suit>,
}

/// Uses neighbor clamping after toggling Rank-sort to bound face-down card ranks
/// (standard Balatro high-skill boss counter for The House / The Mark / The Fish / The Wheel).
pub fn deduce_flipped_cards(rank_sorted_hand: &[PlayingCard]) -> Vec<FlippedDeduction> {
    let mut out = Vec::new();
    let n = rank_sorted_hand.len();
    for (i, card) in rank_sorted_hand.iter().enumerate() {
        if !card.face_down {
            continue;
        }
        // In Balatro default rank sort, left cards are >= right cards (Ace..Two).
        let max_rank = rank_sorted_hand[..i]
            .iter()
            .rev()
            .find(|c| !c.face_down)
            .map(|c| c.rank)
            .unwrap_or(Rank::Ace);
        let min_rank = rank_sorted_hand[i + 1..]
            .iter()
            .find(|c| !c.face_down)
            .map(|c| c.rank)
            .unwrap_or(Rank::Two);

        out.push(FlippedDeduction {
            hand_index: i,
            min_rank,
            max_rank,
            inferred_suit: None,
        });
    }
    if n > 0 {
        out.sort_by_key(|d| d.hand_index);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deduce_flipped_clamps_rank_between_neighbors() {
        let mut hidden = PlayingCard::new(Rank::Ten, Suit::Spades);
        hidden.face_down = true;
        let hand = vec![
            PlayingCard::new(Rank::Queen, Suit::Hearts),
            hidden,
            PlayingCard::new(Rank::Nine, Suit::Clubs),
        ];
        let res = deduce_flipped_cards(&hand);
        assert_eq!(res.len(), 1);
        assert_eq!(res[0].max_rank, Rank::Queen);
        assert_eq!(res[0].min_rank, Rank::Nine);
    }
}
