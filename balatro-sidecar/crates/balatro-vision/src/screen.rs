use crate::color::rgb_to_hsv;
use crate::nv12::{NormRect, Nv12Frame};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScreenState {
    MainMenu,
    DeckSelect,
    ChallengeSelect,
    Collection,
    BlindSelect,
    PlayHand,
    CashOut,
    Shop,
    BoosterPack,
    GameOver,
    Victory,
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScreenClassification {
    pub state: ScreenState,
    pub confidence: f32,
    pub green_bg_ratio: f32,
    pub shop_red_ratio: f32,
    pub dark_overlay_ratio: f32,
}

/// Fast anchor-based classifier using Balatro's distinct green felt / red shop / dark overlay layout.
/// ROIs are normalized (resolution-independent for 720p & 1080p FFmpeg NV12 frames).
pub fn classify_screen(frame: &Nv12Frame<'_>) -> ScreenClassification {
    let center = frame.mean_rgb(NormRect::new(0.32, 0.30, 0.36, 0.40), 8);
    let upper_right = frame.mean_rgb(NormRect::new(0.76, 0.06, 0.18, 0.14), 6);
    let left_panel = frame.mean_rgb(NormRect::new(0.02, 0.25, 0.14, 0.50), 8);
    let center_hsv = rgb_to_hsv(center);
    let left_hsv = rgb_to_hsv(left_panel);
    let shop_header = frame.mean_rgb(NormRect::new(0.03, 0.05, 0.15, 0.14), 6);
    let shop_hsv = rgb_to_hsv(shop_header);

    // Classic green felt play table occupies large fraction of gameplay screens
    let is_green_felt = (105.0..=170.0).contains(&center_hsv.h) && center_hsv.s > 0.25 && center_hsv.v > 0.15;
    let is_red_shop_sign = (shop_hsv.h <= 18.0 || shop_hsv.h >= 342.0) && shop_hsv.s > 0.45 && shop_hsv.v > 0.35;
    let is_dark_left = left_hsv.v < 0.22;
    let is_dark_center = center_hsv.v < 0.16;

    let upper_hsv = rgb_to_hsv(upper_right);
    let bright_top_right = upper_hsv.v > 0.55;

    let (state, confidence) = if is_red_shop_sign && is_dark_left {
        (ScreenState::Shop, 0.82)
    } else if is_green_felt && !is_dark_left && bright_top_right {
        (ScreenState::PlayHand, 0.72)
    } else if is_green_felt && is_dark_left {
        (ScreenState::BlindSelect, 0.65)
    } else if is_dark_center && is_dark_left {
        (ScreenState::MainMenu, 0.45)
    } else {
        (ScreenState::Unknown, 0.20)
    };

    ScreenClassification {
        state,
        confidence,
        green_bg_ratio: if is_green_felt { 1.0 } else { 0.0 },
        shop_red_ratio: if is_red_shop_sign { 1.0 } else { 0.0 },
        dark_overlay_ratio: if is_dark_center { 1.0 } else { 0.0 },
    }
}
