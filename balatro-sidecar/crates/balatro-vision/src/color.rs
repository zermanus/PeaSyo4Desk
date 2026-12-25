use crate::nv12::Rgb;
use balatro_core::{Stake, Suit};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct Hsv {
    pub h: f32, // 0..360
    pub s: f32, // 0..1
    pub v: f32, // 0..1
}

pub fn rgb_to_hsv(rgb: Rgb) -> Hsv {
    let r = rgb.r as f32 / 255.0;
    let g = rgb.g as f32 / 255.0;
    let b = rgb.b as f32 / 255.0;
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let delta = max - min;

    let h = if delta <= 1e-5 {
        0.0
    } else if (max - r).abs() < 1e-5 {
        60.0 * (((g - b) / delta).rem_euclid(6.0))
    } else if (max - g).abs() < 1e-5 {
        60.0 * (((b - r) / delta) + 2.0)
    } else {
        60.0 * (((r - g) / delta) + 4.0)
    };
    let s = if max <= 1e-5 { 0.0 } else { delta / max };
    Hsv { h, s, v: max }
}

/// High-Contrast Cards suit classification (Black Spades, Red Hearts, Blue Clubs, Orange Diamonds).
pub fn classify_high_contrast_suit(rgb: Rgb) -> Option<Suit> {
    let hsv = rgb_to_hsv(rgb);
    if hsv.v < 0.15 {
        return None;
    }
    // Near-black / dark gray -> Spades
    if hsv.s < 0.25 && hsv.v < 0.45 {
        return Some(Suit::Spades);
    }
    // Orange/Yellow-Orange -> Diamonds (High Contrast)
    if (20.0..=55.0).contains(&hsv.h) && hsv.s > 0.45 {
        return Some(Suit::Diamonds);
    }
    // Blue/Cyan -> Clubs (High Contrast)
    if (185.0..=245.0).contains(&hsv.h) && hsv.s > 0.35 {
        return Some(Suit::Clubs);
    }
    // Red -> Hearts
    if (hsv.h <= 18.0 || hsv.h >= 340.0) && hsv.s > 0.40 {
        return Some(Suit::Hearts);
    }
    None
}

/// Classifies Balatro stake/completion sticker color (used for Decks and Joker top-right Gold stickers).
pub fn classify_stake_sticker_color(rgb: Rgb) -> Option<Stake> {
    let hsv = rgb_to_hsv(rgb);
    // Gold sticker: bright warm yellow-gold
    if (40.0..=58.0).contains(&hsv.h) && hsv.s > 0.45 && hsv.v > 0.65 {
        return Some(Stake::Gold);
    }
    // Orange sticker
    if (18.0..40.0).contains(&hsv.h) && hsv.s > 0.55 && hsv.v > 0.55 {
        return Some(Stake::Orange);
    }
    // Red sticker
    if (hsv.h < 16.0 || hsv.h > 344.0) && hsv.s > 0.55 && hsv.v > 0.45 {
        return Some(Stake::Red);
    }
    // Green sticker
    if (95.0..=165.0).contains(&hsv.h) && hsv.s > 0.40 && hsv.v > 0.40 {
        return Some(Stake::Green);
    }
    // Blue sticker
    if (195.0..=245.0).contains(&hsv.h) && hsv.s > 0.45 && hsv.v > 0.45 {
        return Some(Stake::Blue);
    }
    // Purple sticker
    if (255.0..=315.0).contains(&hsv.h) && hsv.s > 0.35 && hsv.v > 0.35 {
        return Some(Stake::Purple);
    }
    // White sticker
    if hsv.s < 0.18 && hsv.v > 0.78 {
        return Some(Stake::White);
    }
    // Black sticker
    if hsv.s < 0.20 && hsv.v < 0.22 {
        return Some(Stake::Black);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn high_contrast_suits_separate_cleanly() {
        assert_eq!(classify_high_contrast_suit(Rgb { r: 240, g: 60, b: 60 }), Some(Suit::Hearts));
        assert_eq!(classify_high_contrast_suit(Rgb { r: 240, g: 150, b: 30 }), Some(Suit::Diamonds));
        assert_eq!(classify_high_contrast_suit(Rgb { r: 45, g: 110, b: 220 }), Some(Suit::Clubs));
        assert_eq!(classify_high_contrast_suit(Rgb { r: 50, g: 55, b: 60 }), Some(Suit::Spades));
    }

    #[test]
    fn gold_sticker_detected() {
        assert_eq!(classify_stake_sticker_color(Rgb { r: 250, g: 205, b: 55 }), Some(Stake::Gold));
    }
}
