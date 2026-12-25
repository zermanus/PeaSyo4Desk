use balatro_core::{DeckId, Stake};
use balatro_sim::run_deck_simulation;

fn main() {
    for deck in [DeckId::Yellow, DeckId::Blue, DeckId::Checkered, DeckId::Plasma, DeckId::Black] {
        let s = run_deck_simulation(deck, Stake::Gold, 500, 12345);
        println!("{}", serde_json::to_string(&s).unwrap_or_default());
    }
}
