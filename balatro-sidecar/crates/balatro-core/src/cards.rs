use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Suit {
    Spades,
    Hearts,
    Clubs,
    Diamonds,
}

impl Suit {
    pub const ALL: [Suit; 4] = [Suit::Spades, Suit::Hearts, Suit::Clubs, Suit::Diamonds];
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub enum Rank {
    Two = 2,
    Three = 3,
    Four = 4,
    Five = 5,
    Six = 6,
    Seven = 7,
    Eight = 8,
    Nine = 9,
    Ten = 10,
    Jack = 11,
    Queen = 12,
    King = 13,
    Ace = 14,
}

impl Rank {
    pub const ALL: [Rank; 13] = [
        Rank::Two,
        Rank::Three,
        Rank::Four,
        Rank::Five,
        Rank::Six,
        Rank::Seven,
        Rank::Eight,
        Rank::Nine,
        Rank::Ten,
        Rank::Jack,
        Rank::Queen,
        Rank::King,
        Rank::Ace,
    ];

    pub fn value(self) -> u8 {
        self as u8
    }

    pub fn base_chips(self) -> f64 {
        match self {
            Rank::Two => 2.0,
            Rank::Three => 3.0,
            Rank::Four => 4.0,
            Rank::Five => 5.0,
            Rank::Six => 6.0,
            Rank::Seven => 7.0,
            Rank::Eight => 8.0,
            Rank::Nine => 9.0,
            Rank::Ten | Rank::Jack | Rank::Queen | Rank::King => 10.0,
            Rank::Ace => 11.0,
        }
    }

    pub fn is_face(self) -> bool {
        matches!(self, Rank::Jack | Rank::Queen | Rank::King)
    }

    pub fn is_even(self) -> bool {
        matches!(self, Rank::Two | Rank::Four | Rank::Six | Rank::Eight | Rank::Ten)
    }

    pub fn is_odd(self) -> bool {
        matches!(self, Rank::Three | Rank::Five | Rank::Seven | Rank::Nine | Rank::Ace)
    }

    pub fn is_hack_target(self) -> bool {
        matches!(self, Rank::Two | Rank::Three | Rank::Four | Rank::Five)
    }

    pub fn is_fibonacci_target(self) -> bool {
        matches!(self, Rank::Ace | Rank::Two | Rank::Three | Rank::Five | Rank::Eight)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Enhancement {
    #[default]
    None,
    Bonus,
    Mult,
    Wild,
    Glass,
    Steel,
    Stone,
    Gold,
    Lucky,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Edition {
    #[default]
    Base,
    Foil,
    Holographic,
    Polychrome,
    Negative,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Seal {
    #[default]
    None,
    Gold,
    Red,
    Blue,
    Purple,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct StickerFlags {
    #[serde(default)]
    pub eternal: bool,
    #[serde(default)]
    pub perishable_rounds_left: Option<u8>,
    #[serde(default)]
    pub rental: bool,
    #[serde(default)]
    pub gold_sticker: bool,
}

impl StickerFlags {
    pub fn is_perishable_debuffed(self) -> bool {
        matches!(self.perishable_rounds_left, Some(0))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlayingCard {
    pub rank: Rank,
    pub suit: Suit,
    #[serde(default)]
    pub enhancement: Enhancement,
    #[serde(default)]
    pub edition: Edition,
    #[serde(default)]
    pub seal: Seal,
    #[serde(default)]
    pub debuffed: bool,
    #[serde(default)]
    pub face_down: bool,
    #[serde(default)]
    pub extra_chips: i32,
}

impl PlayingCard {
    pub fn new(rank: Rank, suit: Suit) -> Self {
        Self {
            rank,
            suit,
            enhancement: Enhancement::None,
            edition: Edition::Base,
            seal: Seal::None,
            debuffed: false,
            face_down: false,
            extra_chips: 0,
        }
    }

    pub fn is_stone(&self) -> bool {
        self.enhancement == Enhancement::Stone
    }

    pub fn matches_suit(&self, target: Suit) -> bool {
        if self.is_stone() {
            return false;
        }
        self.enhancement == Enhancement::Wild || self.suit == target
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JokerInstance {
    pub key: String,
    pub name: String,
    #[serde(default)]
    pub edition: Edition,
    #[serde(default)]
    pub stickers: StickerFlags,
    #[serde(default)]
    pub extra_chips: f64,
    #[serde(default)]
    pub extra_mult: f64,
    #[serde(default = "default_one")]
    pub extra_xmult: f64,
    #[serde(default)]
    pub sell_value: i32,
    #[serde(default)]
    pub debuffed: bool,
}

fn default_one() -> f64 {
    1.0
}

impl JokerInstance {
    pub fn simple(key: &str, name: &str) -> Self {
        Self {
            key: key.to_string(),
            name: name.to_string(),
            edition: Edition::Base,
            stickers: StickerFlags::default(),
            extra_chips: 0.0,
            extra_mult: 0.0,
            extra_xmult: 1.0,
            sell_value: 2,
            debuffed: false,
        }
    }

    pub fn is_active(&self) -> bool {
        !self.debuffed && !self.stickers.is_perishable_debuffed()
    }
}

pub fn standard_52_deck() -> Vec<PlayingCard> {
    let mut cards = Vec::with_capacity(52);
    for suit in Suit::ALL {
        for rank in Rank::ALL {
            cards.push(PlayingCard::new(rank, suit));
        }
    }
    cards
}

pub fn abandoned_deck() -> Vec<PlayingCard> {
    standard_52_deck()
        .into_iter()
        .filter(|c| !c.rank.is_face())
        .collect()
}

pub fn checkered_deck() -> Vec<PlayingCard> {
    let mut cards = Vec::with_capacity(52);
    for suit in [Suit::Spades, Suit::Hearts] {
        for _ in 0..2 {
            for rank in Rank::ALL {
                cards.push(PlayingCard::new(rank, suit));
            }
        }
    }
    cards
}
