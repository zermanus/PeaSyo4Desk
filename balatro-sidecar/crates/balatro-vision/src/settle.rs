use crate::nv12::{NormRect, Nv12Frame};

/// Detects when card dealing / scoring animations have settled so the bot reads clean frames.
#[derive(Debug, Clone)]
pub struct AnimationSettleDetector {
    prev_grid: Option<Vec<u8>>,
    stable_frames: u32,
    pub required_stable_frames: u32,
    pub diff_threshold: f32,
}

impl Default for AnimationSettleDetector {
    fn default() -> Self {
        Self {
            prev_grid: None,
            stable_frames: 0,
            required_stable_frames: 2,
            diff_threshold: 3.5,
        }
    }
}

impl AnimationSettleDetector {
    pub fn reset(&mut self) {
        self.prev_grid = None;
        self.stable_frames = 0;
    }

    pub fn observe(&mut self, frame: &Nv12Frame<'_>) -> (bool, f32) {
        // Focus on central gameplay region to ignore subtle background shader sway
        let roi = NormRect::new(0.18, 0.14, 0.72, 0.72);
        let grid = frame.sample_luma_grid(roi, 32, 18);

        let mean_diff = if let Some(prev) = &self.prev_grid {
            if prev.len() == grid.len() && !grid.is_empty() {
                let sum: u64 = prev
                    .iter()
                    .zip(grid.iter())
                    .map(|(&a, &b)| a.abs_diff(b) as u64)
                    .sum();
                sum as f32 / grid.len() as f32
            } else {
                255.0
            }
        } else {
            255.0
        };

        if mean_diff <= self.diff_threshold {
            self.stable_frames = self.stable_frames.saturating_add(1);
        } else {
            self.stable_frames = 0;
        }
        self.prev_grid = Some(grid);

        (self.stable_frames >= self.required_stable_frames, mean_diff)
    }
}
