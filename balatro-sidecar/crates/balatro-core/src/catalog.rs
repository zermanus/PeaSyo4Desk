use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Stake {
    White = 1,
    Red = 2,
    Green = 3,
    Black = 4,
    Blue = 5,
    Purple = 6,
    Orange = 7,
    Gold = 8,
}

impl Stake {
    pub const ALL: [Stake; 8] = [
        Stake::White,
        Stake::Red,
        Stake::Green,
        Stake::Black,
        Stake::Blue,
        Stake::Purple,
        Stake::Orange,
        Stake::Gold,
    ];

    pub fn index(self) -> u8 {
        self as u8
    }

    pub fn next(self) -> Option<Stake> {
        match self {
            Stake::White => Some(Stake::Red),
            Stake::Red => Some(Stake::Green),
            Stake::Green => Some(Stake::Black),
            Stake::Black => Some(Stake::Blue),
            Stake::Blue => Some(Stake::Purple),
            Stake::Purple => Some(Stake::Orange),
            Stake::Orange => Some(Stake::Gold),
            Stake::Gold => None,
        }
    }

    pub fn small_blind_reward(self) -> bool {
        self == Stake::White
    }

    pub fn has_eternals(self) -> bool {
        self >= Stake::Black
    }

    pub fn discard_penalty(self) -> i32 {
        if self >= Stake::Blue { 1 } else { 0 }
    }

    pub fn has_perishables(self) -> bool {
        self >= Stake::Orange
    }

    pub fn has_rentals(self) -> bool {
        self >= Stake::Gold
    }

    pub fn base_ante_chips(self, ante: u8) -> f64 {
        let table: [f64; 9] = if self >= Stake::Purple {
            [100.0, 300.0, 1000.0, 3200.0, 9000.0, 25000.0, 60000.0, 110000.0, 200000.0]
        } else if self >= Stake::Green {
            [100.0, 300.0, 900.0, 2600.0, 8000.0, 20000.0, 36000.0, 60000.0, 100000.0]
        } else {
            [100.0, 300.0, 800.0, 2000.0, 5000.0, 11000.0, 20000.0, 35000.0, 50000.0]
        };
        let idx = (ante as usize).min(8);
        table[idx]
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeckId {
    Red,
    Blue,
    Yellow,
    Green,
    Black,
    Magic,
    Nebula,
    Ghost,
    Abandoned,
    Checkered,
    Zodiac,
    Painted,
    Anaglyph,
    Plasma,
    Erratic,
}

impl DeckId {
    pub const ALL: [DeckId; 15] = [
        DeckId::Red,
        DeckId::Blue,
        DeckId::Yellow,
        DeckId::Green,
        DeckId::Black,
        DeckId::Magic,
        DeckId::Nebula,
        DeckId::Ghost,
        DeckId::Abandoned,
        DeckId::Checkered,
        DeckId::Zodiac,
        DeckId::Painted,
        DeckId::Anaglyph,
        DeckId::Plasma,
        DeckId::Erratic,
    ];

    pub fn key(self) -> &'static str {
        match self {
            DeckId::Red => "red",
            DeckId::Blue => "blue",
            DeckId::Yellow => "yellow",
            DeckId::Green => "green",
            DeckId::Black => "black",
            DeckId::Magic => "magic",
            DeckId::Nebula => "nebula",
            DeckId::Ghost => "ghost",
            DeckId::Abandoned => "abandoned",
            DeckId::Checkered => "checkered",
            DeckId::Zodiac => "zodiac",
            DeckId::Painted => "painted",
            DeckId::Anaglyph => "anaglyph",
            DeckId::Plasma => "plasma",
            DeckId::Erratic => "erratic",
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            DeckId::Red => "Red Deck",
            DeckId::Blue => "Blue Deck",
            DeckId::Yellow => "Yellow Deck",
            DeckId::Green => "Green Deck",
            DeckId::Black => "Black Deck",
            DeckId::Magic => "Magic Deck",
            DeckId::Nebula => "Nebula Deck",
            DeckId::Ghost => "Ghost Deck",
            DeckId::Abandoned => "Abandoned Deck",
            DeckId::Checkered => "Checkered Deck",
            DeckId::Zodiac => "Zodiac Deck",
            DeckId::Painted => "Painted Deck",
            DeckId::Anaglyph => "Anaglyph Deck",
            DeckId::Plasma => "Plasma Deck",
            DeckId::Erratic => "Erratic Deck",
        }
    }

    pub fn menu_index(self) -> usize {
        Self::ALL.iter().position(|d| *d == self).unwrap_or(0)
    }

    pub fn def(self) -> DeckDef {
        match self {
            DeckId::Red => DeckDef { id: self, hands_delta: 0, discards_delta: 1, joker_slots: 5, consumable_slots: 2, hand_size: 8, starting_money: 4, earns_interest: true, plasma_scoring: false, blind_scaling: 1.0 },
            DeckId::Blue => DeckDef { id: self, hands_delta: 1, discards_delta: 0, joker_slots: 5, consumable_slots: 2, hand_size: 8, starting_money: 4, earns_interest: true, plasma_scoring: false, blind_scaling: 1.0 },
            DeckId::Yellow => DeckDef { id: self, hands_delta: 0, discards_delta: 0, joker_slots: 5, consumable_slots: 2, hand_size: 8, starting_money: 14, earns_interest: true, plasma_scoring: false, blind_scaling: 1.0 },
            DeckId::Green => DeckDef { id: self, hands_delta: 0, discards_delta: 0, joker_slots: 5, consumable_slots: 2, hand_size: 8, starting_money: 4, earns_interest: false, plasma_scoring: false, blind_scaling: 1.0 },
            DeckId::Black => DeckDef { id: self, hands_delta: -1, discards_delta: 0, joker_slots: 6, consumable_slots: 2, hand_size: 8, starting_money: 4, earns_interest: true, plasma_scoring: false, blind_scaling: 1.0 },
            DeckId::Magic => DeckDef { id: self, hands_delta: 0, discards_delta: 0, joker_slots: 5, consumable_slots: 2, hand_size: 8, starting_money: 4, earns_interest: true, plasma_scoring: false, blind_scaling: 1.0 },
            DeckId::Nebula => DeckDef { id: self, hands_delta: 0, discards_delta: 0, joker_slots: 5, consumable_slots: 1, hand_size: 8, starting_money: 4, earns_interest: true, plasma_scoring: false, blind_scaling: 1.0 },
            DeckId::Ghost => DeckDef { id: self, hands_delta: 0, discards_delta: 0, joker_slots: 5, consumable_slots: 2, hand_size: 8, starting_money: 4, earns_interest: true, plasma_scoring: false, blind_scaling: 1.0 },
            DeckId::Abandoned => DeckDef { id: self, hands_delta: 0, discards_delta: 0, joker_slots: 5, consumable_slots: 2, hand_size: 8, starting_money: 4, earns_interest: true, plasma_scoring: false, blind_scaling: 1.0 },
            DeckId::Checkered => DeckDef { id: self, hands_delta: 0, discards_delta: 0, joker_slots: 5, consumable_slots: 2, hand_size: 8, starting_money: 4, earns_interest: true, plasma_scoring: false, blind_scaling: 1.0 },
            DeckId::Zodiac => DeckDef { id: self, hands_delta: 0, discards_delta: 0, joker_slots: 5, consumable_slots: 2, hand_size: 8, starting_money: 4, earns_interest: true, plasma_scoring: false, blind_scaling: 1.0 },
            DeckId::Painted => DeckDef { id: self, hands_delta: 0, discards_delta: 0, joker_slots: 4, consumable_slots: 2, hand_size: 10, starting_money: 4, earns_interest: true, plasma_scoring: false, blind_scaling: 1.0 },
            DeckId::Anaglyph => DeckDef { id: self, hands_delta: 0, discards_delta: 0, joker_slots: 5, consumable_slots: 2, hand_size: 8, starting_money: 4, earns_interest: true, plasma_scoring: false, blind_scaling: 1.0 },
            DeckId::Plasma => DeckDef { id: self, hands_delta: 0, discards_delta: 0, joker_slots: 5, consumable_slots: 2, hand_size: 8, starting_money: 4, earns_interest: true, plasma_scoring: true, blind_scaling: 2.0 },
            DeckId::Erratic => DeckDef { id: self, hands_delta: 0, discards_delta: 0, joker_slots: 5, consumable_slots: 2, hand_size: 8, starting_money: 4, earns_interest: true, plasma_scoring: false, blind_scaling: 1.0 },
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct DeckDef {
    pub id: DeckId,
    pub hands_delta: i32,
    pub discards_delta: i32,
    pub joker_slots: usize,
    pub consumable_slots: usize,
    pub hand_size: usize,
    pub starting_money: i32,
    pub earns_interest: bool,
    pub plasma_scoring: bool,
    pub blind_scaling: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChallengeId {
    TheOmelette,
    FifteenMinuteCity,
    RichGetRicher,
    OnAKnifesEdge,
    XRayVision,
    MadWorld,
    LuxuryTax,
    NonPerishable,
    Medusa,
    DoubleOrNothing,
    Typecast,
    Inflation,
    BramPoker,
    Fragile,
    Monolith,
    BlastOff,
    FiveCardDraw,
    GoldenNeedle,
    Cruelty,
    Jokerless,
}

impl ChallengeId {
    pub const ALL: [ChallengeId; 20] = [
        ChallengeId::TheOmelette,
        ChallengeId::FifteenMinuteCity,
        ChallengeId::RichGetRicher,
        ChallengeId::OnAKnifesEdge,
        ChallengeId::XRayVision,
        ChallengeId::MadWorld,
        ChallengeId::LuxuryTax,
        ChallengeId::NonPerishable,
        ChallengeId::Medusa,
        ChallengeId::DoubleOrNothing,
        ChallengeId::Typecast,
        ChallengeId::Inflation,
        ChallengeId::BramPoker,
        ChallengeId::Fragile,
        ChallengeId::Monolith,
        ChallengeId::BlastOff,
        ChallengeId::FiveCardDraw,
        ChallengeId::GoldenNeedle,
        ChallengeId::Cruelty,
        ChallengeId::Jokerless,
    ];

    pub fn key(self) -> &'static str {
        match self {
            ChallengeId::TheOmelette => "the_omelette",
            ChallengeId::FifteenMinuteCity => "15_minute_city",
            ChallengeId::RichGetRicher => "rich_get_richer",
            ChallengeId::OnAKnifesEdge => "on_a_knifes_edge",
            ChallengeId::XRayVision => "x_ray_vision",
            ChallengeId::MadWorld => "mad_world",
            ChallengeId::LuxuryTax => "luxury_tax",
            ChallengeId::NonPerishable => "non_perishable",
            ChallengeId::Medusa => "medusa",
            ChallengeId::DoubleOrNothing => "double_or_nothing",
            ChallengeId::Typecast => "typecast",
            ChallengeId::Inflation => "inflation",
            ChallengeId::BramPoker => "bram_poker",
            ChallengeId::Fragile => "fragile",
            ChallengeId::Monolith => "monolith",
            ChallengeId::BlastOff => "blast_off",
            ChallengeId::FiveCardDraw => "five_card_draw",
            ChallengeId::GoldenNeedle => "golden_needle",
            ChallengeId::Cruelty => "cruelty",
            ChallengeId::Jokerless => "jokerless",
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            ChallengeId::TheOmelette => "The Omelette",
            ChallengeId::FifteenMinuteCity => "15 Minute City",
            ChallengeId::RichGetRicher => "Rich get Richer",
            ChallengeId::OnAKnifesEdge => "On a Knife's Edge",
            ChallengeId::XRayVision => "X-ray Vision",
            ChallengeId::MadWorld => "Mad World",
            ChallengeId::LuxuryTax => "Luxury Tax",
            ChallengeId::NonPerishable => "Non-Perishable",
            ChallengeId::Medusa => "Medusa",
            ChallengeId::DoubleOrNothing => "Double or Nothing",
            ChallengeId::Typecast => "Typecast",
            ChallengeId::Inflation => "Inflation",
            ChallengeId::BramPoker => "Bram Poker",
            ChallengeId::Fragile => "Fragile",
            ChallengeId::Monolith => "Monolith",
            ChallengeId::BlastOff => "Blast Off",
            ChallengeId::FiveCardDraw => "Five-Card Draw",
            ChallengeId::GoldenNeedle => "Golden Needle",
            ChallengeId::Cruelty => "Cruelty",
            ChallengeId::Jokerless => "Jokerless",
        }
    }

    pub fn def(self) -> ChallengeDef {
        let mut d = ChallengeDef {
            id: self,
            joker_slots: 5,
            hands_override: None,
            discards_override: None,
            hand_size_override: None,
            no_blind_rewards: false,
            no_interest: false,
            discard_cost: 0,
            no_jokers: false,
            all_eternal: false,
            inflation: false,
            difficulty_tier: 1,
        };
        match self {
            ChallengeId::TheOmelette => { d.no_blind_rewards = true; d.no_interest = true; d.difficulty_tier = 1; }
            ChallengeId::FifteenMinuteCity => { d.difficulty_tier = 1; }
            ChallengeId::RichGetRicher => { d.difficulty_tier = 1; }
            ChallengeId::OnAKnifesEdge => { d.difficulty_tier = 2; }
            ChallengeId::XRayVision => { d.difficulty_tier = 1; }
            ChallengeId::MadWorld => { d.no_interest = true; d.difficulty_tier = 2; }
            ChallengeId::LuxuryTax => { d.difficulty_tier = 2; }
            ChallengeId::NonPerishable => { d.all_eternal = true; d.difficulty_tier = 2; }
            ChallengeId::Medusa => { d.difficulty_tier = 1; }
            ChallengeId::DoubleOrNothing => { d.difficulty_tier = 2; }
            ChallengeId::Typecast => { d.difficulty_tier = 2; }
            ChallengeId::Inflation => { d.inflation = true; d.difficulty_tier = 2; }
            ChallengeId::BramPoker => { d.difficulty_tier = 2; }
            ChallengeId::Fragile => { d.difficulty_tier = 2; }
            ChallengeId::Monolith => { d.difficulty_tier = 2; }
            ChallengeId::BlastOff => { d.hands_override = Some(2); d.discards_override = Some(2); d.joker_slots = 4; d.difficulty_tier = 3; }
            ChallengeId::FiveCardDraw => { d.hand_size_override = Some(5); d.discards_override = Some(6); d.joker_slots = 7; d.difficulty_tier = 2; }
            ChallengeId::GoldenNeedle => { d.hands_override = Some(1); d.discards_override = Some(6); d.discard_cost = 1; d.no_blind_rewards = true; d.difficulty_tier = 4; }
            ChallengeId::Cruelty => { d.joker_slots = 3; d.no_blind_rewards = true; d.difficulty_tier = 4; }
            ChallengeId::Jokerless => { d.joker_slots = 0; d.no_jokers = true; d.difficulty_tier = 5; }
        }
        d
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct ChallengeDef {
    pub id: ChallengeId,
    pub joker_slots: usize,
    pub hands_override: Option<i32>,
    pub discards_override: Option<i32>,
    pub hand_size_override: Option<usize>,
    pub no_blind_rewards: bool,
    pub no_interest: bool,
    pub discard_cost: i32,
    pub no_jokers: bool,
    pub all_eternal: bool,
    pub inflation: bool,
    pub difficulty_tier: u8,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BossBlindId {
    #[default]
    None,
    TheHook,
    TheOx,
    TheHouse,
    TheWall,
    TheWheel,
    TheArm,
    TheClub,
    TheFish,
    ThePsychic,
    TheGoad,
    TheWater,
    TheWindow,
    TheManacle,
    TheEye,
    TheMouth,
    ThePlant,
    TheSerpent,
    ThePillar,
    TheNeedle,
    TheHead,
    TheTooth,
    TheFlint,
    TheMark,
    AmberAcorn,
    VerdantLeaf,
    VioletVessel,
    CrimsonHeart,
    CeruleanBell,
}

impl BossBlindId {
    pub fn chip_multiplier(self) -> f64 {
        match self {
            BossBlindId::TheWall => 4.0,
            BossBlindId::VioletVessel => 6.0,
            BossBlindId::TheNeedle => 1.0,
            _ => 2.0,
        }
    }

    pub fn debuffs_face_cards(self) -> bool {
        self == BossBlindId::ThePlant
    }

    pub fn halves_base_hand(self) -> bool {
        self == BossBlindId::TheFlint
    }

    pub fn must_play_five(self) -> bool {
        self == BossBlindId::ThePsychic
    }

    pub fn has_flipped_cards(self) -> bool {
        matches!(
            self,
            BossBlindId::TheHouse | BossBlindId::TheMark | BossBlindId::TheFish | BossBlindId::TheWheel
        )
    }

    pub fn is_finisher(self) -> bool {
        matches!(
            self,
            BossBlindId::AmberAcorn
                | BossBlindId::VerdantLeaf
                | BossBlindId::VioletVessel
                | BossBlindId::CrimsonHeart
                | BossBlindId::CeruleanBell
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JokerRarity {
    Common,
    Uncommon,
    Rare,
    Legendary,
}

#[derive(Debug, Clone, Copy, Serialize)]
pub struct JokerDef {
    pub key: &'static str,
    pub name: &'static str,
    pub rarity: JokerRarity,
    pub base_cost: i32,
    pub core_tag: &'static str,
}

/// Complete catalog of all 150 Balatro Jokers (in canonical collection order).
pub const ALL_JOKERS: [JokerDef; 150] = [
    JokerDef { key: "j_joker", name: "Joker", rarity: JokerRarity::Common, base_cost: 2, core_tag: "mult" },
    JokerDef { key: "j_greedy_joker", name: "Greedy Joker", rarity: JokerRarity::Common, base_cost: 5, core_tag: "suit_mult" },
    JokerDef { key: "j_lusty_joker", name: "Lusty Joker", rarity: JokerRarity::Common, base_cost: 5, core_tag: "suit_mult" },
    JokerDef { key: "j_wrathful_joker", name: "Wrathful Joker", rarity: JokerRarity::Common, base_cost: 5, core_tag: "suit_mult" },
    JokerDef { key: "j_gluttenous_joker", name: "Gluttonous Joker", rarity: JokerRarity::Common, base_cost: 5, core_tag: "suit_mult" },
    JokerDef { key: "j_jolly", name: "Jolly Joker", rarity: JokerRarity::Common, base_cost: 3, core_tag: "hand_mult" },
    JokerDef { key: "j_zany", name: "Zany Joker", rarity: JokerRarity::Common, base_cost: 4, core_tag: "hand_mult" },
    JokerDef { key: "j_mad", name: "Mad Joker", rarity: JokerRarity::Common, base_cost: 4, core_tag: "hand_mult" },
    JokerDef { key: "j_crazy", name: "Crazy Joker", rarity: JokerRarity::Common, base_cost: 4, core_tag: "hand_mult" },
    JokerDef { key: "j_droll", name: "Droll Joker", rarity: JokerRarity::Common, base_cost: 4, core_tag: "hand_mult" },
    JokerDef { key: "j_sly", name: "Sly Joker", rarity: JokerRarity::Common, base_cost: 3, core_tag: "hand_chips" },
    JokerDef { key: "j_wily", name: "Wily Joker", rarity: JokerRarity::Common, base_cost: 4, core_tag: "hand_chips" },
    JokerDef { key: "j_clever", name: "Clever Joker", rarity: JokerRarity::Common, base_cost: 4, core_tag: "hand_chips" },
    JokerDef { key: "j_devious", name: "Devious Joker", rarity: JokerRarity::Common, base_cost: 4, core_tag: "hand_chips" },
    JokerDef { key: "j_crafty", name: "Crafty Joker", rarity: JokerRarity::Common, base_cost: 4, core_tag: "hand_chips" },
    JokerDef { key: "j_half", name: "Half Joker", rarity: JokerRarity::Common, base_cost: 5, core_tag: "mult" },
    JokerDef { key: "j_stencil", name: "Joker Stencil", rarity: JokerRarity::Uncommon, base_cost: 8, core_tag: "xmult" },
    JokerDef { key: "j_four_fingers", name: "Four Fingers", rarity: JokerRarity::Uncommon, base_cost: 7, core_tag: "utility" },
    JokerDef { key: "j_mime", name: "Mime", rarity: JokerRarity::Uncommon, base_cost: 5, core_tag: "retrigger" },
    JokerDef { key: "j_credit_card", name: "Credit Card", rarity: JokerRarity::Common, base_cost: 1, core_tag: "econ" },
    JokerDef { key: "j_ceremonial", name: "Ceremonial Dagger", rarity: JokerRarity::Uncommon, base_cost: 6, core_tag: "scaling_mult" },
    JokerDef { key: "j_banner", name: "Banner", rarity: JokerRarity::Common, base_cost: 5, core_tag: "chips" },
    JokerDef { key: "j_mystic_summit", name: "Mystic Summit", rarity: JokerRarity::Common, base_cost: 5, core_tag: "mult" },
    JokerDef { key: "j_marble", name: "Marble Joker", rarity: JokerRarity::Uncommon, base_cost: 6, core_tag: "utility" },
    JokerDef { key: "j_loyalty_card", name: "Loyalty Card", rarity: JokerRarity::Uncommon, base_cost: 5, core_tag: "xmult" },
    JokerDef { key: "j_8_ball", name: "8 Ball", rarity: JokerRarity::Common, base_cost: 5, core_tag: "tarot" },
    JokerDef { key: "j_misprint", name: "Misprint", rarity: JokerRarity::Common, base_cost: 4, core_tag: "mult" },
    JokerDef { key: "j_dusk", name: "Dusk", rarity: JokerRarity::Uncommon, base_cost: 5, core_tag: "retrigger" },
    JokerDef { key: "j_raised_fist", name: "Raised Fist", rarity: JokerRarity::Common, base_cost: 5, core_tag: "mult" },
    JokerDef { key: "j_chaos", name: "Chaos the Clown", rarity: JokerRarity::Common, base_cost: 4, core_tag: "econ" },
    JokerDef { key: "j_fibonacci", name: "Fibonacci", rarity: JokerRarity::Uncommon, base_cost: 8, core_tag: "mult" },
    JokerDef { key: "j_steel_joker", name: "Steel Joker", rarity: JokerRarity::Uncommon, base_cost: 7, core_tag: "xmult" },
    JokerDef { key: "j_scary_face", name: "Scary Face", rarity: JokerRarity::Common, base_cost: 4, core_tag: "chips" },
    JokerDef { key: "j_abstract", name: "Abstract Joker", rarity: JokerRarity::Common, base_cost: 4, core_tag: "mult" },
    JokerDef { key: "j_delayed_grat", name: "Delayed Gratification", rarity: JokerRarity::Common, base_cost: 4, core_tag: "econ" },
    JokerDef { key: "j_hack", name: "Hack", rarity: JokerRarity::Uncommon, base_cost: 6, core_tag: "retrigger" },
    JokerDef { key: "j_pareidolia", name: "Pareidolia", rarity: JokerRarity::Uncommon, base_cost: 5, core_tag: "utility" },
    JokerDef { key: "j_gros_michel", name: "Gros Michel", rarity: JokerRarity::Common, base_cost: 5, core_tag: "mult" },
    JokerDef { key: "j_even_steven", name: "Even Steven", rarity: JokerRarity::Common, base_cost: 4, core_tag: "mult" },
    JokerDef { key: "j_odd_todd", name: "Odd Todd", rarity: JokerRarity::Common, base_cost: 4, core_tag: "chips" },
    JokerDef { key: "j_scholar", name: "Scholar", rarity: JokerRarity::Common, base_cost: 4, core_tag: "chips_mult" },
    JokerDef { key: "j_business", name: "Business Card", rarity: JokerRarity::Common, base_cost: 4, core_tag: "econ" },
    JokerDef { key: "j_supernova", name: "Supernova", rarity: JokerRarity::Common, base_cost: 5, core_tag: "scaling_mult" },
    JokerDef { key: "j_ride_the_bus", name: "Ride the Bus", rarity: JokerRarity::Common, base_cost: 6, core_tag: "scaling_mult" },
    JokerDef { key: "j_space", name: "Space Joker", rarity: JokerRarity::Uncommon, base_cost: 5, core_tag: "scaling" },
    JokerDef { key: "j_egg", name: "Egg", rarity: JokerRarity::Common, base_cost: 4, core_tag: "econ" },
    JokerDef { key: "j_burglar", name: "Burglar", rarity: JokerRarity::Uncommon, base_cost: 6, core_tag: "utility" },
    JokerDef { key: "j_blackboard", name: "Blackboard", rarity: JokerRarity::Uncommon, base_cost: 6, core_tag: "xmult" },
    JokerDef { key: "j_runner", name: "Runner", rarity: JokerRarity::Common, base_cost: 5, core_tag: "scaling_chips" },
    JokerDef { key: "j_ice_cream", name: "Ice Cream", rarity: JokerRarity::Common, base_cost: 5, core_tag: "chips" },
    JokerDef { key: "j_dna", name: "DNA", rarity: JokerRarity::Rare, base_cost: 8, core_tag: "utility" },
    JokerDef { key: "j_splash", name: "Splash", rarity: JokerRarity::Common, base_cost: 3, core_tag: "utility" },
    JokerDef { key: "j_blue_joker", name: "Blue Joker", rarity: JokerRarity::Common, base_cost: 5, core_tag: "chips" },
    JokerDef { key: "j_sixth_sense", name: "Sixth Sense", rarity: JokerRarity::Uncommon, base_cost: 6, core_tag: "spectral" },
    JokerDef { key: "j_constellation", name: "Constellation", rarity: JokerRarity::Uncommon, base_cost: 6, core_tag: "scaling_xmult" },
    JokerDef { key: "j_hiker", name: "Hiker", rarity: JokerRarity::Uncommon, base_cost: 5, core_tag: "scaling_chips" },
    JokerDef { key: "j_faceless", name: "Faceless Joker", rarity: JokerRarity::Common, base_cost: 4, core_tag: "econ" },
    JokerDef { key: "j_green_joker", name: "Green Joker", rarity: JokerRarity::Common, base_cost: 4, core_tag: "scaling_mult" },
    JokerDef { key: "j_superposition", name: "Superposition", rarity: JokerRarity::Common, base_cost: 4, core_tag: "tarot" },
    JokerDef { key: "j_todo_list", name: "To Do List", rarity: JokerRarity::Common, base_cost: 4, core_tag: "econ" },
    JokerDef { key: "j_cavendish", name: "Cavendish", rarity: JokerRarity::Common, base_cost: 4, core_tag: "xmult" },
    JokerDef { key: "j_card_sharp", name: "Card Sharp", rarity: JokerRarity::Uncommon, base_cost: 6, core_tag: "xmult" },
    JokerDef { key: "j_red_card", name: "Red Card", rarity: JokerRarity::Common, base_cost: 5, core_tag: "scaling_mult" },
    JokerDef { key: "j_madness", name: "Madness", rarity: JokerRarity::Uncommon, base_cost: 7, core_tag: "scaling_xmult" },
    JokerDef { key: "j_square", name: "Square Joker", rarity: JokerRarity::Common, base_cost: 4, core_tag: "scaling_chips" },
    JokerDef { key: "j_seance", name: "Seance", rarity: JokerRarity::Uncommon, base_cost: 6, core_tag: "spectral" },
    JokerDef { key: "j_riff_raff", name: "Riff-Raff", rarity: JokerRarity::Common, base_cost: 6, core_tag: "econ" },
    JokerDef { key: "j_vampire", name: "Vampire", rarity: JokerRarity::Uncommon, base_cost: 7, core_tag: "scaling_xmult" },
    JokerDef { key: "j_shortcut", name: "Shortcut", rarity: JokerRarity::Uncommon, base_cost: 7, core_tag: "utility" },
    JokerDef { key: "j_hologram", name: "Hologram", rarity: JokerRarity::Uncommon, base_cost: 7, core_tag: "scaling_xmult" },
    JokerDef { key: "j_vagabond", name: "Vagabond", rarity: JokerRarity::Rare, base_cost: 8, core_tag: "tarot" },
    JokerDef { key: "j_baron", name: "Baron", rarity: JokerRarity::Rare, base_cost: 8, core_tag: "xmult" },
    JokerDef { key: "j_cloud_9", name: "Cloud 9", rarity: JokerRarity::Uncommon, base_cost: 7, core_tag: "econ" },
    JokerDef { key: "j_rocket", name: "Rocket", rarity: JokerRarity::Uncommon, base_cost: 6, core_tag: "econ" },
    JokerDef { key: "j_obelisk", name: "Obelisk", rarity: JokerRarity::Rare, base_cost: 8, core_tag: "scaling_xmult" },
    JokerDef { key: "j_midas_mask", name: "Midas Mask", rarity: JokerRarity::Uncommon, base_cost: 7, core_tag: "econ" },
    JokerDef { key: "j_luchador", name: "Luchador", rarity: JokerRarity::Uncommon, base_cost: 5, core_tag: "utility" },
    JokerDef { key: "j_photograph", name: "Photograph", rarity: JokerRarity::Common, base_cost: 5, core_tag: "xmult" },
    JokerDef { key: "j_gift", name: "Gift Card", rarity: JokerRarity::Uncommon, base_cost: 6, core_tag: "econ" },
    JokerDef { key: "j_turtle_bean", name: "Turtle Bean", rarity: JokerRarity::Uncommon, base_cost: 6, core_tag: "utility" },
    JokerDef { key: "j_erosion", name: "Erosion", rarity: JokerRarity::Uncommon, base_cost: 6, core_tag: "mult" },
    JokerDef { key: "j_reserved_parking", name: "Reserved Parking", rarity: JokerRarity::Common, base_cost: 6, core_tag: "econ" },
    JokerDef { key: "j_mail", name: "Mail-In Rebate", rarity: JokerRarity::Common, base_cost: 4, core_tag: "econ" },
    JokerDef { key: "j_to_the_moon", name: "To the Moon", rarity: JokerRarity::Uncommon, base_cost: 5, core_tag: "econ" },
    JokerDef { key: "j_hallucination", name: "Hallucination", rarity: JokerRarity::Common, base_cost: 4, core_tag: "tarot" },
    JokerDef { key: "j_fortune_teller", name: "Fortune Teller", rarity: JokerRarity::Common, base_cost: 6, core_tag: "scaling_mult" },
    JokerDef { key: "j_juggler", name: "Juggler", rarity: JokerRarity::Common, base_cost: 4, core_tag: "utility" },
    JokerDef { key: "j_drunkard", name: "Drunkard", rarity: JokerRarity::Common, base_cost: 4, core_tag: "utility" },
    JokerDef { key: "j_stone", name: "Stone Joker", rarity: JokerRarity::Uncommon, base_cost: 6, core_tag: "chips" },
    JokerDef { key: "j_golden", name: "Golden Joker", rarity: JokerRarity::Common, base_cost: 6, core_tag: "econ" },
    JokerDef { key: "j_lucky_cat", name: "Lucky Cat", rarity: JokerRarity::Uncommon, base_cost: 6, core_tag: "scaling_xmult" },
    JokerDef { key: "j_baseball", name: "Baseball Card", rarity: JokerRarity::Rare, base_cost: 8, core_tag: "xmult" },
    JokerDef { key: "j_bull", name: "Bull", rarity: JokerRarity::Uncommon, base_cost: 6, core_tag: "chips" },
    JokerDef { key: "j_diet_cola", name: "Diet Cola", rarity: JokerRarity::Uncommon, base_cost: 6, core_tag: "utility" },
    JokerDef { key: "j_trading", name: "Trading Card", rarity: JokerRarity::Uncommon, base_cost: 6, core_tag: "econ" },
    JokerDef { key: "j_flash", name: "Flash Card", rarity: JokerRarity::Uncommon, base_cost: 5, core_tag: "scaling_mult" },
    JokerDef { key: "j_popcorn", name: "Popcorn", rarity: JokerRarity::Common, base_cost: 5, core_tag: "mult" },
    JokerDef { key: "j_trousers", name: "Spare Trousers", rarity: JokerRarity::Uncommon, base_cost: 6, core_tag: "scaling_mult" },
    JokerDef { key: "j_ancient", name: "Ancient Joker", rarity: JokerRarity::Rare, base_cost: 8, core_tag: "xmult" },
    JokerDef { key: "j_ramen", name: "Ramen", rarity: JokerRarity::Uncommon, base_cost: 6, core_tag: "xmult" },
    JokerDef { key: "j_walkie_talkie", name: "Walkie Talkie", rarity: JokerRarity::Common, base_cost: 4, core_tag: "chips_mult" },
    JokerDef { key: "j_selzer", name: "Seltzer", rarity: JokerRarity::Uncommon, base_cost: 6, core_tag: "retrigger" },
    JokerDef { key: "j_castle", name: "Castle", rarity: JokerRarity::Uncommon, base_cost: 6, core_tag: "scaling_chips" },
    JokerDef { key: "j_smiley", name: "Smiley Face", rarity: JokerRarity::Common, base_cost: 4, core_tag: "mult" },
    JokerDef { key: "j_campfire", name: "Campfire", rarity: JokerRarity::Rare, base_cost: 9, core_tag: "scaling_xmult" },
    JokerDef { key: "j_ticket", name: "Golden Ticket", rarity: JokerRarity::Common, base_cost: 5, core_tag: "econ" },
    JokerDef { key: "j_mr_bones", name: "Mr. Bones", rarity: JokerRarity::Uncommon, base_cost: 5, core_tag: "utility" },
    JokerDef { key: "j_acrobat", name: "Acrobat", rarity: JokerRarity::Uncommon, base_cost: 6, core_tag: "xmult" },
    JokerDef { key: "j_sock_and_buskin", name: "Sock and Buskin", rarity: JokerRarity::Uncommon, base_cost: 6, core_tag: "retrigger" },
    JokerDef { key: "j_swashbuckler", name: "Swashbuckler", rarity: JokerRarity::Common, base_cost: 4, core_tag: "mult" },
    JokerDef { key: "j_troubadour", name: "Troubadour", rarity: JokerRarity::Uncommon, base_cost: 6, core_tag: "utility" },
    JokerDef { key: "j_certificate", name: "Certificate", rarity: JokerRarity::Uncommon, base_cost: 6, core_tag: "utility" },
    JokerDef { key: "j_smeared", name: "Smeared Joker", rarity: JokerRarity::Uncommon, base_cost: 7, core_tag: "utility" },
    JokerDef { key: "j_throwback", name: "Throwback", rarity: JokerRarity::Uncommon, base_cost: 6, core_tag: "scaling_xmult" },
    JokerDef { key: "j_hanging_chad", name: "Hanging Chad", rarity: JokerRarity::Common, base_cost: 4, core_tag: "retrigger" },
    JokerDef { key: "j_rough_gem", name: "Rough Gem", rarity: JokerRarity::Uncommon, base_cost: 7, core_tag: "econ" },
    JokerDef { key: "j_bloodstone", name: "Bloodstone", rarity: JokerRarity::Uncommon, base_cost: 7, core_tag: "xmult" },
    JokerDef { key: "j_arrowhead", name: "Arrowhead", rarity: JokerRarity::Uncommon, base_cost: 7, core_tag: "chips" },
    JokerDef { key: "j_onyx_agate", name: "Onyx Agate", rarity: JokerRarity::Uncommon, base_cost: 7, core_tag: "mult" },
    JokerDef { key: "j_glass", name: "Glass Joker", rarity: JokerRarity::Uncommon, base_cost: 6, core_tag: "scaling_xmult" },
    JokerDef { key: "j_ring_master", name: "Showman", rarity: JokerRarity::Uncommon, base_cost: 5, core_tag: "utility" },
    JokerDef { key: "j_flower_pot", name: "Flower Pot", rarity: JokerRarity::Uncommon, base_cost: 6, core_tag: "xmult" },
    JokerDef { key: "j_blueprint", name: "Blueprint", rarity: JokerRarity::Rare, base_cost: 10, core_tag: "copy" },
    JokerDef { key: "j_wee", name: "Wee Joker", rarity: JokerRarity::Rare, base_cost: 8, core_tag: "scaling_chips" },
    JokerDef { key: "j_merry_andy", name: "Merry Andy", rarity: JokerRarity::Uncommon, base_cost: 7, core_tag: "utility" },
    JokerDef { key: "j_oops", name: "Oops! All 6s", rarity: JokerRarity::Uncommon, base_cost: 4, core_tag: "utility" },
    JokerDef { key: "j_idol", name: "The Idol", rarity: JokerRarity::Uncommon, base_cost: 6, core_tag: "xmult" },
    JokerDef { key: "j_seeing_double", name: "Seeing Double", rarity: JokerRarity::Uncommon, base_cost: 6, core_tag: "xmult" },
    JokerDef { key: "j_matador", name: "Matador", rarity: JokerRarity::Uncommon, base_cost: 7, core_tag: "econ" },
    JokerDef { key: "j_hit_the_road", name: "Hit the Road", rarity: JokerRarity::Rare, base_cost: 8, core_tag: "xmult" },
    JokerDef { key: "j_duo", name: "The Duo", rarity: JokerRarity::Rare, base_cost: 8, core_tag: "xmult" },
    JokerDef { key: "j_trio", name: "The Trio", rarity: JokerRarity::Rare, base_cost: 8, core_tag: "xmult" },
    JokerDef { key: "j_family", name: "The Family", rarity: JokerRarity::Rare, base_cost: 8, core_tag: "xmult" },
    JokerDef { key: "j_order", name: "The Order", rarity: JokerRarity::Rare, base_cost: 8, core_tag: "xmult" },
    JokerDef { key: "j_tribe", name: "The Tribe", rarity: JokerRarity::Rare, base_cost: 8, core_tag: "xmult" },
    JokerDef { key: "j_stuntman", name: "Stuntman", rarity: JokerRarity::Rare, base_cost: 7, core_tag: "chips" },
    JokerDef { key: "j_invisible", name: "Invisible Joker", rarity: JokerRarity::Rare, base_cost: 8, core_tag: "utility" },
    JokerDef { key: "j_brainstorm", name: "Brainstorm", rarity: JokerRarity::Rare, base_cost: 10, core_tag: "copy" },
    JokerDef { key: "j_satellite", name: "Satellite", rarity: JokerRarity::Uncommon, base_cost: 6, core_tag: "econ" },
    JokerDef { key: "j_shoot_the_moon", name: "Shoot the Moon", rarity: JokerRarity::Common, base_cost: 5, core_tag: "mult" },
    JokerDef { key: "j_drivers_license", name: "Driver's License", rarity: JokerRarity::Rare, base_cost: 7, core_tag: "xmult" },
    JokerDef { key: "j_cartomancer", name: "Cartomancer", rarity: JokerRarity::Uncommon, base_cost: 6, core_tag: "tarot" },
    JokerDef { key: "j_astronomer", name: "Astronomer", rarity: JokerRarity::Uncommon, base_cost: 8, core_tag: "econ" },
    JokerDef { key: "j_burnt", name: "Burnt Joker", rarity: JokerRarity::Rare, base_cost: 8, core_tag: "scaling" },
    JokerDef { key: "j_bootstraps", name: "Bootstraps", rarity: JokerRarity::Uncommon, base_cost: 7, core_tag: "mult" },
    JokerDef { key: "j_caino", name: "Canio", rarity: JokerRarity::Legendary, base_cost: 20, core_tag: "scaling_xmult" },
    JokerDef { key: "j_triboulet", name: "Triboulet", rarity: JokerRarity::Legendary, base_cost: 20, core_tag: "xmult" },
    JokerDef { key: "j_yorick", name: "Yorick", rarity: JokerRarity::Legendary, base_cost: 20, core_tag: "scaling_xmult" },
    JokerDef { key: "j_chicot", name: "Chicot", rarity: JokerRarity::Legendary, base_cost: 20, core_tag: "utility" },
    JokerDef { key: "j_perkeo", name: "Perkeo", rarity: JokerRarity::Legendary, base_cost: 20, core_tag: "utility" },
];

pub fn find_joker_by_name(name: &str) -> Option<&'static JokerDef> {
    let lower = name.trim().to_ascii_lowercase();
    ALL_JOKERS.iter().find(|j| j.name.to_ascii_lowercase() == lower)
}

pub fn find_joker_by_key(key: &str) -> Option<&'static JokerDef> {
    ALL_JOKERS.iter().find(|j| j.key == key)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn catalog_counts_match_balatro() {
        assert_eq!(DeckId::ALL.len(), 15);
        assert_eq!(Stake::ALL.len(), 8);
        assert_eq!(ChallengeId::ALL.len(), 20);
        assert_eq!(ALL_JOKERS.len(), 150);

        let keys: HashSet<&str> = ALL_JOKERS.iter().map(|j| j.key).collect();
        assert_eq!(keys.len(), 150, "joker keys must be unique");
    }
}
