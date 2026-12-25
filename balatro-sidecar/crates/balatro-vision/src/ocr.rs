use crate::nv12::{NormRect, Nv12Frame};
use balatro_core::{find_joker_by_name, Edition, StickerFlags};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ParsedTooltip {
    pub raw_text: String,
    pub joker_key: Option<String>,
    pub joker_name: Option<String>,
    pub edition: Edition,
    pub stickers: StickerFlags,
    pub extra_chips: f64,
    pub extra_mult: f64,
    pub extra_xmult: f64,
    pub price: Option<i32>,
}

/// Extension point for plugging in an ONNX PP-OCRv4 English recognizer when assets are bundled.
pub trait OcrEngine {
    fn read_region(&self, frame: &Nv12Frame<'_>, rect: NormRect) -> Option<String>;
}

/// Default lightweight OCR engine stub (returns None until PP-OCRv4 ONNX weights are configured),
/// while keeping tooltip parsing fully active and tested for injected/OCR text.
#[derive(Debug, Default)]
pub struct NullOcrEngine;

impl OcrEngine for NullOcrEngine {
    fn read_region(&self, _frame: &Nv12Frame<'_>, _rect: NormRect) -> Option<String> {
        None
    }
}

/// Parses an English Balatro tooltip string into structured Joker stats, stickers, and modifiers.
pub fn parse_joker_tooltip_text(text: &str) -> ParsedTooltip {
    let mut out = ParsedTooltip {
        raw_text: text.to_string(),
        extra_xmult: 1.0,
        ..Default::default()
    };
    let lower = text.to_ascii_lowercase();

    // Match known canonical Joker names (longest first prevents "Joker" overshadowing "Blueprint")
    let mut candidates: Vec<_> = balatro_core::ALL_JOKERS.iter().collect();
    candidates.sort_by_key(|j| std::cmp::Reverse(j.name.len()));
    for j in candidates {
        if lower.contains(&j.name.to_ascii_lowercase()) {
            out.joker_key = Some(j.key.to_string());
            out.joker_name = Some(j.name.to_string());
            break;
        }
    }

    if lower.contains("eternal") {
        out.stickers.eternal = true;
    }
    if lower.contains("rental") {
        out.stickers.rental = true;
    }
    if lower.contains("perishable") {
        out.stickers.perishable_rounds_left = parse_perishable_rounds(&lower).or(Some(5));
    }
    if lower.contains("negative") {
        out.edition = Edition::Negative;
    } else if lower.contains("polychrome") {
        out.edition = Edition::Polychrome;
    } else if lower.contains("holographic") {
        out.edition = Edition::Holographic;
    } else if lower.contains("foil") {
        out.edition = Edition::Foil;
    }

    // Parse common dynamic "Currently +18 Mult" / "Currently +120 Chips" / "Currently X2.5 Mult"
    if let Some(pos) = lower.find("currently") {
        let tail = &lower[pos..];
        if let Some(v) = parse_signed_number_after(tail, "+") {
            if tail.contains("chips") {
                out.extra_chips = v;
            } else if tail.contains("mult") {
                out.extra_mult = v;
            }
        }
        if let Some(v) = parse_signed_number_after(tail, "x") {
            if v >= 1.0 {
                out.extra_xmult = v;
            }
        }
    }

    if let Some(p) = parse_dollar_amount(&lower) {
        out.price = Some(p);
    }

    // Ensure key matches name helper
    if out.joker_key.is_none() {
        if let Some(name) = text.lines().next() {
            if let Some(def) = find_joker_by_name(name) {
                out.joker_key = Some(def.key.to_string());
                out.joker_name = Some(def.name.to_string());
            }
        }
    }

    out
}

fn parse_perishable_rounds(lower: &str) -> Option<u8> {
    if lower.contains("debuffed") && !lower.contains("remaining") {
        return Some(0);
    }
    for token in lower.split_whitespace() {
        if let Ok(v) = token.trim_matches(|c: char| !c.is_ascii_digit()).parse::<u8>() {
            if (1..=5).contains(&v) {
                return Some(v);
            }
        }
    }
    None
}

fn parse_signed_number_after(s: &str, marker: &str) -> Option<f64> {
    let idx = s.find(marker)?;
    let rest = &s[idx + marker.len()..];
    let num: String = rest
        .chars()
        .skip_while(|c| c.is_whitespace())
        .take_while(|c| c.is_ascii_digit() || *c == '.')
        .collect();
    num.parse::<f64>().ok()
}

fn parse_dollar_amount(s: &str) -> Option<i32> {
    let idx = s.find('$')?;
    let rest = &s[idx + 1..];
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse::<i32>().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_eternal_polychrome_scaling_joker() {
        let tip = parse_joker_tooltip_text(
            "Ride the Bus\nEternal\nPolychrome\nCurrently +18 Mult\n$7",
        );
        assert_eq!(tip.joker_key.as_deref(), Some("j_ride_the_bus"));
        assert!(tip.stickers.eternal);
        assert_eq!(tip.edition, Edition::Polychrome);
        assert!((tip.extra_mult - 18.0).abs() < 1e-6);
        assert_eq!(tip.price, Some(7));
    }

    #[test]
    fn parses_perishable_rental_xmult() {
        let tip = parse_joker_tooltip_text(
            "Constellation\nPerishable 3 remaining\nRental\nCurrently X2.3 Mult",
        );
        assert_eq!(tip.joker_key.as_deref(), Some("j_constellation"));
        assert_eq!(tip.stickers.perishable_rounds_left, Some(3));
        assert!(tip.stickers.rental);
        assert!((tip.extra_xmult - 2.3).abs() < 1e-6);
    }
}
