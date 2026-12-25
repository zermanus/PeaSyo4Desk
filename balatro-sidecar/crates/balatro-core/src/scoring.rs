use crate::cards::{Edition, Enhancement, JokerInstance, PlayingCard, Rank, Seal, Suit};
use crate::catalog::BossBlindId;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HandType {
    HighCard,
    Pair,
    TwoPair,
    ThreeOfAKind,
    Straight,
    Flush,
    FullHouse,
    FourOfAKind,
    StraightFlush,
    FiveOfAKind,
    FlushHouse,
    FlushFive,
}

impl HandType {
    pub fn base_and_scale(self) -> (f64, f64, f64, f64) {
        // (base_chips, base_mult, chips_per_lvl, mult_per_lvl)
        match self {
            HandType::HighCard => (5.0, 1.0, 10.0, 1.0),
            HandType::Pair => (10.0, 2.0, 15.0, 1.0),
            HandType::TwoPair => (20.0, 2.0, 20.0, 1.0),
            HandType::ThreeOfAKind => (30.0, 3.0, 20.0, 2.0),
            HandType::Straight => (30.0, 4.0, 30.0, 3.0),
            HandType::Flush => (35.0, 4.0, 15.0, 2.0),
            HandType::FullHouse => (40.0, 4.0, 25.0, 2.0),
            HandType::FourOfAKind => (60.0, 7.0, 30.0, 3.0),
            HandType::StraightFlush => (100.0, 8.0, 40.0, 4.0),
            HandType::FiveOfAKind => (120.0, 12.0, 35.0, 3.0),
            HandType::FlushHouse => (140.0, 14.0, 40.0, 4.0),
            HandType::FlushFive => (160.0, 16.0, 50.0, 3.0),
        }
    }

    pub fn chips_mult_at_level(self, level: u32) -> (f64, f64) {
        let (bc, bm, sc, sm) = self.base_and_scale();
        let extra = level.saturating_sub(1) as f64;
        (bc + sc * extra, bm + sm * extra)
    }

    pub fn contains_pair(self) -> bool {
        !matches!(self, HandType::HighCard | HandType::Straight | HandType::Flush | HandType::StraightFlush)
    }

    pub fn contains_three_of_a_kind(self) -> bool {
        matches!(
            self,
            HandType::ThreeOfAKind
                | HandType::FullHouse
                | HandType::FourOfAKind
                | HandType::FiveOfAKind
                | HandType::FlushHouse
                | HandType::FlushFive
        )
    }

    pub fn contains_two_pair(self) -> bool {
        matches!(self, HandType::TwoPair | HandType::FullHouse | HandType::FlushHouse)
    }

    pub fn contains_four_of_a_kind(self) -> bool {
        matches!(self, HandType::FourOfAKind | HandType::FiveOfAKind | HandType::FlushFive)
    }

    pub fn contains_straight(self) -> bool {
        matches!(self, HandType::Straight | HandType::StraightFlush)
    }

    pub fn contains_flush(self) -> bool {
        matches!(
            self,
            HandType::Flush | HandType::StraightFlush | HandType::FlushHouse | HandType::FlushFive
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScoringContext {
    #[serde(default)]
    pub hand_levels: BTreeMap<HandType, u32>,
    #[serde(default)]
    pub boss: BossBlindId,
    #[serde(default)]
    pub plasma_scoring: bool,
    #[serde(default = "default_hands_left")]
    pub hands_left: i32,
    #[serde(default)]
    pub discards_left: i32,
    #[serde(default)]
    pub money: i32,
    #[serde(default = "default_joker_slots")]
    pub joker_slots: usize,
    #[serde(default)]
    pub deck_remaining: usize,
    #[serde(default)]
    pub cards_below_52: i32,
    #[serde(default)]
    pub is_final_hand: bool,
    #[serde(default)]
    pub last_hand_type: Option<HandType>,
    #[serde(default)]
    pub times_hand_played: u32,
    #[serde(default)]
    pub has_four_fingers: bool,
    #[serde(default)]
    pub has_shortcut: bool,
    #[serde(default)]
    pub has_smeared: bool,
    #[serde(default)]
    pub has_splash: bool,
    #[serde(default)]
    pub has_pareidolia: bool,
}

fn default_hands_left() -> i32 {
    4
}

fn default_joker_slots() -> usize {
    5
}

impl Default for ScoringContext {
    fn default() -> Self {
        Self {
            hand_levels: BTreeMap::new(),
            boss: BossBlindId::None,
            plasma_scoring: false,
            hands_left: 4,
            discards_left: 3,
            money: 4,
            joker_slots: 5,
            deck_remaining: 44,
            cards_below_52: 0,
            is_final_hand: false,
            last_hand_type: None,
            times_hand_played: 0,
            has_four_fingers: false,
            has_shortcut: false,
            has_smeared: false,
            has_splash: false,
            has_pareidolia: false,
        }
    }
}

impl ScoringContext {
    pub fn level_of(&self, ht: HandType) -> u32 {
        *self.hand_levels.get(&ht).unwrap_or(&1)
    }

    pub fn is_face_card(&self, card: &PlayingCard) -> bool {
        !card.is_stone() && (self.has_pareidolia || card.rank.is_face())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HandEvaluation {
    pub hand_type: HandType,
    pub scoring_indices: Vec<usize>,
}

fn effective_suit_group(suit: Suit, smeared: bool) -> u8 {
    if smeared {
        match suit {
            Suit::Spades | Suit::Clubs => 0,
            Suit::Hearts | Suit::Diamonds => 1,
        }
    } else {
        suit as u8
    }
}

fn is_flush(played: &[PlayingCard], needed: usize, smeared: bool) -> bool {
    if played.len() < needed {
        return false;
    }
    for suit in Suit::ALL {
        let target_group = effective_suit_group(suit, smeared);
        let count = played
            .iter()
            .filter(|c| {
                !c.is_stone()
                    && (c.enhancement == Enhancement::Wild
                        || effective_suit_group(c.suit, smeared) == target_group)
            })
            .count();
        if count >= needed {
            return true;
        }
    }
    false
}

fn is_straight(played: &[PlayingCard], needed: usize, shortcut: bool) -> bool {
    let mut vals: Vec<u8> = played
        .iter()
        .filter(|c| !c.is_stone())
        .map(|c| c.rank.value())
        .collect();
    if vals.len() < needed {
        return false;
    }
    if vals.contains(&14) {
        vals.push(1);
    }
    vals.sort_unstable();
    vals.dedup();
    if vals.len() < needed {
        return false;
    }
    let max_gap = if shortcut { 2 } else { 1 };
    let mut run = 1usize;
    for w in vals.windows(2) {
        if w[1] - w[0] <= max_gap {
            run += 1;
            if run >= needed {
                return true;
            }
        } else {
            run = 1;
        }
    }
    false
}

pub fn evaluate_hand(played: &[PlayingCard], ctx: &ScoringContext) -> HandEvaluation {
    if played.is_empty() {
        return HandEvaluation {
            hand_type: HandType::HighCard,
            scoring_indices: vec![],
        };
    }

    let needed = if ctx.has_four_fingers { 4 } else { 5 };
    let flush = is_flush(played, needed, ctx.has_smeared);
    let straight = is_straight(played, needed, ctx.has_shortcut);

    let mut counts: BTreeMap<Rank, Vec<usize>> = BTreeMap::new();
    let mut stone_indices = Vec::new();
    for (i, c) in played.iter().enumerate() {
        if c.is_stone() {
            stone_indices.push(i);
        } else {
            counts.entry(c.rank).or_default().push(i);
        }
    }

    let mut groups: Vec<(usize, Rank, Vec<usize>)> = counts
        .into_iter()
        .map(|(r, idxs)| (idxs.len(), r, idxs))
        .collect();
    groups.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));

    let top = groups.first().map(|g| g.0).unwrap_or(0);
    let second = groups.get(1).map(|g| g.0).unwrap_or(0);

    let (hand_type, mut scoring_indices) = if top == 5 && flush {
        (HandType::FlushFive, (0..played.len()).collect())
    } else if top == 3 && second == 2 && flush {
        (HandType::FlushHouse, (0..played.len()).collect())
    } else if top == 5 {
        (HandType::FiveOfAKind, groups[0].2.clone())
    } else if straight && flush {
        (HandType::StraightFlush, (0..played.len()).collect())
    } else if top == 4 {
        (HandType::FourOfAKind, groups[0].2.clone())
    } else if top == 3 && second == 2 {
        let mut idxs = groups[0].2.clone();
        idxs.extend_from_slice(&groups[1].2);
        (HandType::FullHouse, idxs)
    } else if flush {
        (HandType::Flush, (0..played.len()).collect())
    } else if straight {
        (HandType::Straight, (0..played.len()).collect())
    } else if top == 3 {
        (HandType::ThreeOfAKind, groups[0].2.clone())
    } else if top == 2 && second == 2 {
        let mut idxs = groups[0].2.clone();
        idxs.extend_from_slice(&groups[1].2);
        (HandType::TwoPair, idxs)
    } else if top == 2 {
        (HandType::Pair, groups[0].2.clone())
    } else if let Some(first) = groups.first() {
        (HandType::HighCard, vec![first.2[0]])
    } else {
        (HandType::HighCard, vec![])
    };

    if ctx.has_splash {
        scoring_indices = (0..played.len()).collect();
    } else {
        for s in stone_indices {
            if !scoring_indices.contains(&s) {
                scoring_indices.push(s);
            }
        }
        scoring_indices.sort_unstable();
    }

    HandEvaluation {
        hand_type,
        scoring_indices,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScoreResult {
    pub hand_type: HandType,
    pub chips: f64,
    pub mult: f64,
    pub total: f64,
    pub scoring_indices: Vec<usize>,
}

fn is_card_debuffed(card: &PlayingCard, ctx: &ScoringContext) -> bool {
    if card.debuffed {
        return true;
    }
    if ctx.boss.debuffs_face_cards() && ctx.is_face_card(card) {
        return true;
    }
    match ctx.boss {
        BossBlindId::TheClub => card.matches_suit(Suit::Clubs),
        BossBlindId::TheGoad => card.matches_suit(Suit::Spades),
        BossBlindId::TheWindow => card.matches_suit(Suit::Diamonds),
        BossBlindId::TheHead => card.matches_suit(Suit::Hearts),
        _ => false,
    }
}

fn resolve_joker_effect_key<'a>(jokers: &'a [JokerInstance], idx: usize) -> Option<&'a JokerInstance> {
    let mut current = idx;
    for _ in 0..8 {
        let j = jokers.get(current)?;
        if !j.is_active() {
            return None;
        }
        match j.key.as_str() {
            "j_blueprint" => {
                if current + 1 < jokers.len() {
                    current += 1;
                } else {
                    return None;
                }
            }
            "j_brainstorm" => {
                if current > 0 {
                    current = 0;
                } else {
                    return None;
                }
            }
            _ => return Some(j),
        }
    }
    None
}

fn count_active_copies(jokers: &[JokerInstance], key: &str) -> usize {
    (0..jokers.len())
        .filter(|&i| resolve_joker_effect_key(jokers, i).map(|j| j.key.as_str()) == Some(key))
        .count()
}

pub fn score_hand(
    played: &[PlayingCard],
    held: &[PlayingCard],
    jokers: &[JokerInstance],
    base_ctx: &ScoringContext,
) -> ScoreResult {
    let mut ctx = base_ctx.clone();
    ctx.has_four_fingers |= count_active_copies(jokers, "j_four_fingers") > 0;
    ctx.has_shortcut |= count_active_copies(jokers, "j_shortcut") > 0;
    ctx.has_smeared |= count_active_copies(jokers, "j_smeared") > 0;
    ctx.has_splash |= count_active_copies(jokers, "j_splash") > 0;
    ctx.has_pareidolia |= count_active_copies(jokers, "j_pareidolia") > 0;

    let eval = evaluate_hand(played, &ctx);
    let (mut chips, mut mult) = eval.hand_type.chips_mult_at_level(ctx.level_of(eval.hand_type));
    if ctx.boss.halves_base_hand() {
        chips = (chips * 0.5).floor();
        mult = (mult * 0.5).floor().max(1.0);
    }

    let chad_copies = count_active_copies(jokers, "j_hanging_chad");
    let sock_copies = count_active_copies(jokers, "j_sock_and_buskin");
    let hack_copies = count_active_copies(jokers, "j_hack");
    let dusk_copies = if ctx.is_final_hand {
        count_active_copies(jokers, "j_dusk")
    } else {
        0
    };
    let seltzer_copies = count_active_copies(jokers, "j_selzer");
    let mime_copies = count_active_copies(jokers, "j_mime");

    // 1. Played scoring cards left-to-right
    let mut first_face_scored = false;
    for (pos, &card_idx) in eval.scoring_indices.iter().enumerate() {
        let card = &played[card_idx];
        if is_card_debuffed(card, &ctx) {
            continue;
        }
        let mut triggers = 1usize;
        if card.seal == Seal::Red {
            triggers += 1;
        }
        if pos == 0 {
            triggers += chad_copies * 2;
        }
        if ctx.is_face_card(card) {
            triggers += sock_copies;
        }
        if card.rank.is_hack_target() {
            triggers += hack_copies;
        }
        triggers += dusk_copies + seltzer_copies;

        for _ in 0..triggers {
            if card.is_stone() {
                chips += 50.0;
            } else {
                chips += card.rank.base_chips() + card.extra_chips as f64;
            }
            match card.enhancement {
                Enhancement::Bonus => chips += 30.0,
                Enhancement::Mult => mult += 4.0,
                Enhancement::Glass => mult *= 2.0,
                Enhancement::Lucky => {
                    // Expected value approximation (1/5 for +20 Mult)
                    mult += 4.0;
                }
                _ => {}
            }
            match card.edition {
                Edition::Foil => chips += 50.0,
                Edition::Holographic => mult += 10.0,
                Edition::Polychrome => mult *= 1.5,
                _ => {}
            }

            // On-card-scored Joker triggers
            for ji in 0..jokers.len() {
                let Some(j) = resolve_joker_effect_key(jokers, ji) else {
                    continue;
                };
                match j.key.as_str() {
                    "j_greedy_joker" if card.matches_suit(Suit::Diamonds) => mult += 3.0,
                    "j_lusty_joker" if card.matches_suit(Suit::Hearts) => mult += 3.0,
                    "j_wrathful_joker" if card.matches_suit(Suit::Spades) => mult += 3.0,
                    "j_gluttenous_joker" if card.matches_suit(Suit::Clubs) => mult += 3.0,
                    "j_scary_face" if ctx.is_face_card(card) => chips += 30.0,
                    "j_smiley" if ctx.is_face_card(card) => mult += 5.0,
                    "j_even_steven" if card.rank.is_even() => mult += 4.0,
                    "j_odd_todd" if card.rank.is_odd() => chips += 31.0,
                    "j_fibonacci" if card.rank.is_fibonacci_target() => mult += 8.0,
                    "j_scholar" if card.rank == Rank::Ace => {
                        chips += 20.0;
                        mult += 4.0;
                    }
                    "j_walkie_talkie" if matches!(card.rank, Rank::Ten | Rank::Four) => {
                        chips += 10.0;
                        mult += 4.0;
                    }
                    "j_arrowhead" if card.matches_suit(Suit::Spades) => chips += 50.0,
                    "j_onyx_agate" if card.matches_suit(Suit::Clubs) => mult += 7.0,
                    "j_bloodstone" if card.matches_suit(Suit::Hearts) => {
                        // EV of 1 in 2 for 1.5x -> sqrt(1.5) ≈ 1.2247
                        mult *= 1.2247;
                    }
                    "j_photograph" if !first_face_scored && ctx.is_face_card(card) => {
                        mult *= 2.0;
                    }
                    "j_triboulet" if matches!(card.rank, Rank::King | Rank::Queen) => {
                        mult *= 2.0;
                    }
                    _ => {}
                }
            }
            if ctx.is_face_card(card) {
                // Photograph triggers on every retrigger of the first scored face card
            }
        }
        if ctx.is_face_card(card) {
            first_face_scored = true;
        }
    }

    // 2. Held-in-hand card triggers
    let baron_copies = count_active_copies(jokers, "j_baron");
    let shoot_moon_copies = count_active_copies(jokers, "j_shoot_the_moon");
    let has_raised_fist = count_active_copies(jokers, "j_raised_fist");
    if has_raised_fist > 0 {
        if let Some(lowest) = held
            .iter()
            .filter(|c| !c.is_stone() && !is_card_debuffed(c, &ctx))
            .map(|c| c.rank.base_chips())
            .min_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal))
        {
            mult += lowest * 2.0 * has_raised_fist as f64;
        }
    }
    for card in held {
        if is_card_debuffed(card, &ctx) {
            continue;
        }
        let mut triggers = 1usize;
        if card.seal == Seal::Red {
            triggers += 1;
        }
        triggers += mime_copies;
        for _ in 0..triggers {
            if card.enhancement == Enhancement::Steel {
                mult *= 1.5;
            }
            if card.rank == Rank::King && baron_copies > 0 {
                mult *= 1.5_f64.powi(baron_copies as i32);
            }
            if card.rank == Rank::Queen && shoot_moon_copies > 0 {
                mult += 13.0 * shoot_moon_copies as f64;
            }
        }
    }

    // 3. Independent Jokers left-to-right (including Editions)
    let empty_slots = ctx.joker_slots.saturating_sub(
        jokers.iter().filter(|j| j.edition != Edition::Negative).count(),
    );
    let uncommon_count = jokers
        .iter()
        .filter(|j| {
            crate::catalog::find_joker_by_key(&j.key)
                .map(|d| d.rarity == crate::catalog::JokerRarity::Uncommon)
                .unwrap_or(false)
        })
        .count();

    for ji in 0..jokers.len() {
        let j_self = &jokers[ji];
        if !j_self.is_active() {
            continue;
        }
        // Own edition always triggers in place (even for Blueprint/Brainstorm)
        if j_self.edition == Edition::Foil {
            chips += 50.0;
        } else if j_self.edition == Edition::Holographic {
            mult += 10.0;
        }

        if let Some(j) = resolve_joker_effect_key(jokers, ji) {
            // Scaling accumulators stored on joker instance
            chips += j.extra_chips;
            mult += j.extra_mult;
            if j.extra_xmult > 1.0 {
                mult *= j.extra_xmult;
            }

            match j.key.as_str() {
                "j_joker" => mult += 4.0,
                "j_jolly" if eval.hand_type.contains_pair() => mult += 8.0,
                "j_zany" if eval.hand_type.contains_three_of_a_kind() => mult += 12.0,
                "j_mad" if eval.hand_type.contains_two_pair() => mult += 10.0,
                "j_crazy" if eval.hand_type.contains_straight() => mult += 12.0,
                "j_droll" if eval.hand_type.contains_flush() => mult += 10.0,
                "j_sly" if eval.hand_type.contains_pair() => chips += 50.0,
                "j_wily" if eval.hand_type.contains_three_of_a_kind() => chips += 100.0,
                "j_clever" if eval.hand_type.contains_two_pair() => chips += 80.0,
                "j_devious" if eval.hand_type.contains_straight() => chips += 100.0,
                "j_crafty" if eval.hand_type.contains_flush() => chips += 80.0,
                "j_half" if played.len() <= 3 => mult += 20.0,
                "j_banner" => chips += (ctx.discards_left.max(0) as f64) * 30.0,
                "j_mystic_summit" if ctx.discards_left == 0 => mult += 15.0,
                "j_misprint" => mult += 11.5,
                "j_abstract" => mult += (jokers.len() as f64) * 3.0,
                "j_gros_michel" => mult += 15.0,
                "j_supernova" => mult += (ctx.times_hand_played as f64).max(1.0),
                "j_blue_joker" => chips += (ctx.deck_remaining as f64) * 2.0,
                "j_erosion" => mult += (ctx.cards_below_52.max(0) as f64) * 4.0,
                "j_bull" => chips += (ctx.money.max(0) as f64) * 2.0,
                "j_bootstraps" => mult += ((ctx.money.max(0) / 5) as f64) * 2.0,
                "j_stuntman" => chips += 250.0,
                "j_swashbuckler" => {
                    let sum: i32 = jokers
                        .iter()
                        .enumerate()
                        .filter(|(k, _)| *k != ji)
                        .map(|(_, other)| other.sell_value)
                        .sum();
                    mult += sum.max(0) as f64;
                }
                "j_stencil" => {
                    let stencils = jokers.iter().filter(|x| x.key == "j_stencil").count();
                    let factor = (empty_slots + stencils).max(1) as f64;
                    mult *= factor;
                }
                "j_blackboard" => {
                    let all_black = held.iter().all(|c| {
                        c.is_stone()
                            || c.enhancement == Enhancement::Wild
                            || matches!(c.suit, Suit::Spades | Suit::Clubs)
                    });
                    if all_black {
                        mult *= 3.0;
                    }
                }
                "j_cavendish" => mult *= 3.0,
                "j_card_sharp" if ctx.last_hand_type == Some(eval.hand_type) => mult *= 3.0,
                "j_acrobat" if ctx.is_final_hand => mult *= 3.0,
                "j_duo" if eval.hand_type.contains_pair() => mult *= 2.0,
                "j_trio" if eval.hand_type.contains_three_of_a_kind() => mult *= 3.0,
                "j_family" if eval.hand_type.contains_four_of_a_kind() => mult *= 4.0,
                "j_order" if eval.hand_type.contains_straight() => mult *= 3.0,
                "j_tribe" if eval.hand_type.contains_flush() => mult *= 2.0,
                "j_baseball" => {
                    if uncommon_count > 0 {
                        mult *= 1.5_f64.powi(uncommon_count as i32);
                    }
                }
                "j_seeing_double" => {
                    let has_club = eval
                        .scoring_indices
                        .iter()
                        .any(|&i| !is_card_debuffed(&played[i], &ctx) && played[i].matches_suit(Suit::Clubs));
                    let has_other = eval.scoring_indices.iter().any(|&i| {
                        !is_card_debuffed(&played[i], &ctx)
                            && !played[i].is_stone()
                            && (played[i].enhancement == Enhancement::Wild || played[i].suit != Suit::Clubs)
                    });
                    if has_club && has_other {
                        mult *= 2.0;
                    }
                }
                _ => {}
            }
        }

        if j_self.edition == Edition::Polychrome {
            mult *= 1.5;
        }
    }

    let total = if ctx.plasma_scoring {
        let balanced = ((chips + mult) * 0.5).floor();
        balanced * balanced
    } else {
        (chips * mult).floor()
    };

    ScoreResult {
        hand_type: eval.hand_type,
        chips,
        mult,
        total,
        scoring_indices: eval.scoring_indices,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlaySolution {
    pub hand_indices: Vec<usize>,
    pub result: ScoreResult,
}

fn joker_order_bucket(j: &JokerInstance) -> u8 {
    if j.edition == Edition::Polychrome && j.extra_mult == 0.0 {
        return 3;
    }
    match j.key.as_str() {
        "j_blueprint" | "j_brainstorm" => 4,
        k if k.contains("stencil")
            || k.contains("cavendish")
            || k.contains("blackboard")
            || k.contains("card_sharp")
            || k.contains("duo")
            || k.contains("trio")
            || k.contains("family")
            || k.contains("order")
            || k.contains("tribe")
            || k.contains("acrobat")
            || k.contains("baseball")
            || k.contains("hologram")
            || k.contains("constellation")
            || k.contains("vampire")
            || k.contains("madness")
            || k.contains("obelisk")
            || k.contains("campfire")
            || k.contains("ramen")
            || k.contains("throwback")
            || k.contains("glass")
            || k.contains("steel")
            || k.contains("lucky_cat")
            || k.contains("drivers_license")
            || k.contains("canio")
            || k.contains("yorick") => 2,
        _ => {
            if j.extra_xmult > 1.0 && j.extra_mult <= 0.0 {
                2
            } else {
                1
            }
        }
    }
}

/// Computes an optimal Joker ordering (moves +Mult left of xMult and positions Blueprint/Brainstorm).
pub fn optimize_joker_order(
    sample_played: &[PlayingCard],
    sample_held: &[PlayingCard],
    jokers: &[JokerInstance],
    ctx: &ScoringContext,
) -> (Vec<usize>, f64) {
    let n = jokers.len();
    if n <= 1 {
        let s = score_hand(sample_played, sample_held, jokers, ctx).total;
        return ((0..n).collect(), s);
    }

    // Start with heuristic bucket ordering (+Chips/+Mult before xMult)
    let mut order: Vec<usize> = (0..n).collect();
    order.sort_by_key(|&i| joker_order_bucket(&jokers[i]));

    let eval_order = |ord: &[usize]| -> f64 {
        let arranged: Vec<JokerInstance> = ord.iter().map(|&i| jokers[i].clone()).collect();
        score_hand(sample_played, sample_held, &arranged, ctx).total
    };

    let mut best_order = order.clone();
    let mut best_score = eval_order(&best_order);

    // Local swap search handles Blueprint / Brainstorm placement accurately
    let mut improved = true;
    while improved {
        improved = false;
        for i in 0..n {
            for j in (i + 1)..n {
                let mut cand = best_order.clone();
                cand.swap(i, j);
                let s = eval_order(&cand);
                if s > best_score + 1e-6 {
                    best_score = s;
                    best_order = cand;
                    improved = true;
                }
            }
        }
    }

    (best_order, best_score)
}

/// Exhaustively solves the best 1..=5 card play from the current hand (218 combos for 8 cards).
pub fn solve_best_play(
    hand: &[PlayingCard],
    jokers: &[JokerInstance],
    ctx: &ScoringContext,
) -> Option<PlaySolution> {
    let n = hand.len();
    if n == 0 {
        return None;
    }

    let min_cards = if ctx.boss.must_play_five() && n >= 5 { 5 } else { 1 };
    let max_cards = n.min(5);
    let mut best: Option<PlaySolution> = None;

    let mut chosen = Vec::with_capacity(max_cards);
    fn dfs(
        start: usize,
        target_len: usize,
        hand: &[PlayingCard],
        jokers: &[JokerInstance],
        ctx: &ScoringContext,
        chosen: &mut Vec<usize>,
        best: &mut Option<PlaySolution>,
    ) {
        if chosen.len() == target_len {
            let played: Vec<PlayingCard> = chosen.iter().map(|&i| hand[i].clone()).collect();
            let held: Vec<PlayingCard> = (0..hand.len())
                .filter(|i| !chosen.contains(i))
                .map(|i| hand[i].clone())
                .collect();
            let mut result = score_hand(&played, &held, jokers, ctx);

            // Bonus: check placing a Glass/Polychrome face card first when Photograph or Hanging Chad is active
            let has_order_sensitive = jokers
                .iter()
                .any(|j| matches!(j.key.as_str(), "j_hanging_chad" | "j_photograph"));
            let mut hand_indices = chosen.clone();
            if has_order_sensitive && hand_indices.len() > 1 {
                for first_pos in 1..hand_indices.len() {
                    let mut perm = hand_indices.clone();
                    perm.swap(0, first_pos);
                    let perm_played: Vec<PlayingCard> = perm.iter().map(|&i| hand[i].clone()).collect();
                    let perm_res = score_hand(&perm_played, &held, jokers, ctx);
                    if perm_res.total > result.total + 1e-6 {
                        result = perm_res;
                        hand_indices = perm;
                    }
                }
            }

            let replace = match best {
                None => true,
                Some(b) => {
                    result.total > b.result.total + 1e-6
                        || ((result.total - b.result.total).abs() <= 1e-6
                            && hand_indices.len() < b.hand_indices.len())
                }
            };
            if replace {
                *best = Some(PlaySolution {
                    hand_indices,
                    result,
                });
            }
            return;
        }
        let remain = target_len - chosen.len();
        if hand.len() - start < remain {
            return;
        }
        for i in start..hand.len() {
            chosen.push(i);
            dfs(i + 1, target_len, hand, jokers, ctx, chosen, best);
            chosen.pop();
        }
    }

    for k in min_cards..=max_cards {
        dfs(0, k, hand, jokers, ctx, &mut chosen, &mut best);
    }

    best
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn photochad_pair_scores_expected() {
        let hand = vec![
            PlayingCard::new(Rank::King, Suit::Spades),
            PlayingCard::new(Rank::King, Suit::Hearts),
            PlayingCard::new(Rank::Two, Suit::Clubs),
        ];
        let jokers = vec![
            JokerInstance::simple("j_photograph", "Photograph"),
            JokerInstance::simple("j_hanging_chad", "Hanging Chad"),
        ];
        let ctx = ScoringContext::default();
        let sol = solve_best_play(&hand, &jokers, &ctx).expect("must find play");
        assert_eq!(sol.result.hand_type, HandType::Pair);
        // Pair base 10x2 + K(10)*3 + K(10) = 50 chips; mult = 2 * 2^3 = 16 => 800
        assert!((sol.result.total - 800.0).abs() < 1e-3, "got {}", sol.result.total);
    }

    #[test]
    fn plasma_scoring_balances_and_squares() {
        let played = vec![PlayingCard::new(Rank::Ace, Suit::Spades)];
        let jokers = vec![JokerInstance::simple("j_stuntman", "Stuntman")];
        let ctx = ScoringContext {
            plasma_scoring: true,
            ..Default::default()
        };
        let res = score_hand(&played, &[], &jokers, &ctx);
        // Chips = 5 + 11 + 250 = 266, Mult = 1 => avg = floor(133.5)=133 => 133^2 = 17689
        assert!((res.total - 17689.0).abs() < 1e-3, "got {}", res.total);
    }

    #[test]
    fn optimize_joker_order_puts_mult_left_of_xmult() {
        let played = vec![PlayingCard::new(Rank::Ace, Suit::Spades)];
        let jokers = vec![
            JokerInstance::simple("j_cavendish", "Cavendish"), // x3
            JokerInstance::simple("j_joker", "Joker"),         // +4
        ];
        let ctx = ScoringContext::default();
        let (ord, score) = optimize_joker_order(&played, &[], &jokers, &ctx);
        assert_eq!(ord, vec![1, 0]);
        // (5+11) * ((1+4)*3) = 16 * 15 = 240
        assert!((score - 240.0).abs() < 1e-3, "got {}", score);
    }
}
