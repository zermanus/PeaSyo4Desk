use crate::nv12::{NormRect, Nv12Frame};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CursorDetection {
    pub slot_index: usize,
    pub confidence: f32,
    pub card_raised_count: usize,
}

/// Detects the active controller-focused slot across a horizontal row (e.g. hand or shop row)
/// by comparing vertical lift and bright focus border energy across evenly spaced slots.
pub fn detect_focused_slot(
    frame: &Nv12Frame<'_>,
    row_rect: NormRect,
    slot_count: usize,
) -> Option<CursorDetection> {
    if slot_count == 0 {
        return None;
    }

    let slot_w = row_rect.w / slot_count as f32;
    let mut best_idx = 0usize;
    let mut best_score = 0.0f32;
    let mut total_score = 0.0f32;

    for i in 0..slot_count {
        let sx = row_rect.x + i as f32 * slot_w;
        // Upper rim check captures both Balatro's raised selected/focused card and white highlight ring
        let rim_rect = NormRect::new(sx + slot_w * 0.15, (row_rect.y - 0.02).max(0.0), slot_w * 0.70, 0.03);
        let grid = frame.sample_luma_grid(rim_rect, 8, 4);
        let bright_ratio = grid.iter().filter(|&&l| l > 205).count() as f32 / grid.len().max(1) as f32;
        total_score += bright_ratio;
        if bright_ratio > best_score {
            best_score = bright_ratio;
            best_idx = i;
        }
    }

    let avg = total_score / slot_count as f32;
    let confidence = if best_score > avg + 0.08 {
        ((best_score - avg) / 0.5).clamp(0.0, 1.0)
    } else {
        0.0
    };

    if confidence <= 0.0 {
        return None;
    }
    Some(CursorDetection {
        slot_index: best_idx,
        confidence,
        card_raised_count: 0,
    })
}
