use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct NormRect {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

impl NormRect {
    pub const FULL: NormRect = NormRect { x: 0.0, y: 0.0, w: 1.0, h: 1.0 };

    pub fn new(x: f32, y: f32, w: f32, h: f32) -> Self {
        Self { x, y, w, h }
    }

    pub fn to_pixels(self, width: usize, height: usize) -> (usize, usize, usize, usize) {
        let x0 = ((self.x.clamp(0.0, 1.0)) * width as f32).floor() as usize;
        let y0 = ((self.y.clamp(0.0, 1.0)) * height as f32).floor() as usize;
        let x1 = (((self.x + self.w).clamp(0.0, 1.0)) * width as f32).ceil() as usize;
        let y1 = (((self.y + self.h).clamp(0.0, 1.0)) * height as f32).ceil() as usize;
        (x0.min(width), y0.min(height), x1.min(width), y1.min(height))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Rgb {
    pub r: u8,
    pub g: u8,
    pub b: u8,
}

pub struct Nv12Frame<'a> {
    pub data: &'a [u8],
    pub width: usize,
    pub height: usize,
}

impl<'a> Nv12Frame<'a> {
    pub fn expected_len(width: usize, height: usize) -> usize {
        width * height * 3 / 2
    }

    pub fn new(data: &'a [u8], width: usize, height: usize) -> Option<Self> {
        if width < 2 || height < 2 || width % 2 != 0 || height % 2 != 0 {
            return None;
        }
        if data.len() < Self::expected_len(width, height) {
            return None;
        }
        Some(Self { data, width, height })
    }

    #[inline]
    pub fn luma(&self, x: usize, y: usize) -> u8 {
        self.data[y * self.width + x]
    }

    #[inline]
    pub fn rgb(&self, x: usize, y: usize) -> Rgb {
        let y_val = self.luma(x, y) as f32;
        let uv_offset = self.width * self.height + (y / 2) * self.width + (x & !1);
        let u = self.data[uv_offset] as f32 - 128.0;
        let v = self.data[uv_offset + 1] as f32 - 128.0;

        let r = (y_val + 1.402 * v).round().clamp(0.0, 255.0) as u8;
        let g = (y_val - 0.344136 * u - 0.714136 * v).round().clamp(0.0, 255.0) as u8;
        let b = (y_val + 1.772 * u).round().clamp(0.0, 255.0) as u8;
        Rgb { r, g, b }
    }

    pub fn mean_rgb(&self, rect: NormRect, step: usize) -> Rgb {
        let (x0, y0, x1, y1) = rect.to_pixels(self.width, self.height);
        let s = step.max(1);
        let mut sr = 0u64;
        let mut sg = 0u64;
        let mut sb = 0u64;
        let mut count = 0u64;

        let mut y = y0;
        while y < y1 {
            let mut x = x0;
            while x < x1 {
                let p = self.rgb(x, y);
                sr += p.r as u64;
                sg += p.g as u64;
                sb += p.b as u64;
                count += 1;
                x += s;
            }
            y += s;
        }
        if count == 0 {
            return Rgb::default();
        }
        Rgb {
            r: (sr / count) as u8,
            g: (sg / count) as u8,
            b: (sb / count) as u8,
        }
    }

    /// Samples a normalized ROI into a compact grayscale grid (useful for settle checks & hashing).
    pub fn sample_luma_grid(&self, rect: NormRect, cols: usize, rows: usize) -> Vec<u8> {
        let (x0, y0, x1, y1) = rect.to_pixels(self.width, self.height);
        let rw = (x1.saturating_sub(x0)).max(1);
        let rh = (y1.saturating_sub(y0)).max(1);
        let mut out = Vec::with_capacity(cols * rows);
        for ry in 0..rows {
            let py = (y0 + ry * rh / rows.max(1)).min(self.height - 1);
            for rx in 0..cols {
                let px = (x0 + rx * rw / cols.max(1)).min(self.width - 1);
                out.push(self.luma(px, py));
            }
        }
        out
    }

    /// Dumps an ROI to a binary PPM (P6) file for quick visual debugging without extra deps.
    pub fn dump_roi_ppm(&self, rect: NormRect, out_path: &std::path::Path) -> std::io::Result<()> {
        let (x0, y0, x1, y1) = rect.to_pixels(self.width, self.height);
        let w = x1.saturating_sub(x0);
        let h = y1.saturating_sub(y0);
        let mut buf = format!("P6\n{} {}\n255\n", w, h).into_bytes();
        buf.reserve(w * h * 3);
        for y in y0..y1 {
            for x in x0..x1 {
                let p = self.rgb(x, y);
                buf.push(p.r);
                buf.push(p.g);
                buf.push(p.b);
            }
        }
        std::fs::write(out_path, buf)
    }
}
