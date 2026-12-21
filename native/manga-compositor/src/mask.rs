//! ADR-002 / ADR-008: Pure Rust binary mask operations, exact 2D Euclidean dilation (O(W*H)),
//! partial breakout (`protrusion`) intersection, and `proptest` geometric invariant verification.

use image::{GrayImage, RgbaImage};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BinaryMask {
    pub width: u32,
    pub height: u32,
    /// Pixel values are strictly `0` (background) or `255` (foreground).
    pub data: Vec<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MaskStats {
    pub width: u32,
    pub height: u32,
    pub foreground_pixels: u64,
    pub total_pixels: u64,
    pub area_ratio: f64,
    pub normalized_bbox: Option<[f64; 4]>,
}

impl BinaryMask {
    pub fn empty(width: u32, height: u32) -> Self {
        let len = (width as usize).saturating_mul(height as usize);
        Self {
            width,
            height,
            data: vec![0u8; len],
        }
    }

    pub fn full(width: u32, height: u32) -> Self {
        let len = (width as usize).saturating_mul(height as usize);
        Self {
            width,
            height,
            data: vec![255u8; len],
        }
    }

    pub fn from_raw_threshold(width: u32, height: u32, raw: &[u8], threshold: u8) -> Result<Self, String> {
        let expected = (width as usize)
            .checked_mul(height as usize)
            .ok_or_else(|| "Mask dimensions overflow usize".to_string())?;
        if raw.len() != expected {
            return Err(format!(
                "Mask buffer length {} does not match {}x{} ({})",
                raw.len(),
                width,
                height,
                expected
            ));
        }
        let data = raw
            .iter()
            .map(|&v| if v >= threshold { 255u8 } else { 0u8 })
            .collect();
        Ok(Self {
            width,
            height,
            data,
        })
    }

    pub fn from_rgba_alpha(img: &RgbaImage, threshold: u8) -> Self {
        let (width, height) = img.dimensions();
        let mut data = Vec::with_capacity((width as usize) * (height as usize));
        for px in img.pixels() {
            data.push(if px.0[3] >= threshold { 255u8 } else { 0u8 });
        }
        Self {
            width,
            height,
            data,
        }
    }

    pub fn from_gray_image(img: &GrayImage, threshold: u8) -> Self {
        let (width, height) = img.dimensions();
        let data = img
            .as_raw()
            .iter()
            .map(|&v| if v >= threshold { 255u8 } else { 0u8 })
            .collect();
        Self {
            width,
            height,
            data,
        }
    }

    #[inline]
    pub fn get(&self, x: u32, y: u32) -> bool {
        if x >= self.width || y >= self.height {
            return false;
        }
        self.data[(y as usize) * (self.width as usize) + (x as usize)] != 0
    }

    #[inline]
    pub fn set(&mut self, x: u32, y: u32, val: bool) {
        if x < self.width && y < self.height {
            self.data[(y as usize) * (self.width as usize) + (x as usize)] =
                if val { 255 } else { 0 };
        }
    }

    pub fn is_subset_of(&self, other: &Self) -> bool {
        if self.width != other.width || self.height != other.height {
            return false;
        }
        self.data
            .iter()
            .zip(other.data.iter())
            .all(|(&a, &b)| a == 0 || b != 0)
    }

    pub fn intersect(&self, other: &Self) -> Result<Self, String> {
        if self.width != other.width || self.height != other.height {
            return Err(format!(
                "Cannot intersect masks of different dimensions: {}x{} vs {}x{}",
                self.width, self.height, other.width, other.height
            ));
        }
        let data = self
            .data
            .iter()
            .zip(other.data.iter())
            .map(|(&a, &b)| if a != 0 && b != 0 { 255u8 } else { 0u8 })
            .collect();
        Ok(Self {
            width: self.width,
            height: self.height,
            data,
        })
    }

    pub fn union(&self, other: &Self) -> Result<Self, String> {
        if self.width != other.width || self.height != other.height {
            return Err(format!(
                "Cannot union masks of different dimensions: {}x{} vs {}x{}",
                self.width, self.height, other.width, other.height
            ));
        }
        let data = self
            .data
            .iter()
            .zip(other.data.iter())
            .map(|(&a, &b)| if a != 0 || b != 0 { 255u8 } else { 0u8 })
            .collect();
        Ok(Self {
            width: self.width,
            height: self.height,
            data,
        })
    }

    pub fn subtract(&self, other: &Self) -> Result<Self, String> {
        if self.width != other.width || self.height != other.height {
            return Err(format!(
                "Cannot subtract masks of different dimensions: {}x{} vs {}x{}",
                self.width, self.height, other.width, other.height
            ));
        }
        let data = self
            .data
            .iter()
            .zip(other.data.iter())
            .map(|(&a, &b)| if a != 0 && b == 0 { 255u8 } else { 0u8 })
            .collect();
        Ok(Self {
            width: self.width,
            height: self.height,
            data,
        })
    }

    pub fn invert(&self) -> Self {
        let data = self
            .data
            .iter()
            .map(|&v| if v == 0 { 255u8 } else { 0u8 })
            .collect();
        Self {
            width: self.width,
            height: self.height,
            data,
        }
    }

    /// Returns pixel indices (`y * width + x`) for each 8-connected foreground component.
    pub fn connected_components(&self) -> Vec<Vec<usize>> {
        let w = self.width as usize;
        let h = self.height as usize;
        let len = w.saturating_mul(h);
        if len == 0 {
            return Vec::new();
        }
        let mut visited = vec![false; len];
        let mut components = Vec::new();
        let mut stack: Vec<(usize, usize)> = Vec::new();

        for sy in 0..h {
            for sx in 0..w {
                let start_idx = sy * w + sx;
                if visited[start_idx] || self.data[start_idx] == 0 {
                    continue;
                }
                visited[start_idx] = true;
                stack.push((sx, sy));
                let mut comp = Vec::new();
                while let Some((cx, cy)) = stack.pop() {
                    let cidx = cy * w + cx;
                    comp.push(cidx);
                    let y0 = cy.saturating_sub(1);
                    let y1 = (cy + 1).min(h - 1);
                    let x0 = cx.saturating_sub(1);
                    let x1 = (cx + 1).min(w - 1);
                    for ny in y0..=y1 {
                        let row = ny * w;
                        for nx in x0..=x1 {
                            let nidx = row + nx;
                            if !visited[nidx] && self.data[nidx] != 0 {
                                visited[nidx] = true;
                                stack.push((nx, ny));
                            }
                        }
                    }
                }
                components.push(comp);
            }
        }
        components
    }

    /// Removes 8-connected foreground speckle components strictly smaller than `min_pixels`.
    /// Guarantees `self.remove_small_components(k) ⊆ self` and `k <= 1` returns an exact clone.
    pub fn remove_small_components(&self, min_pixels: usize) -> Self {
        if self.width == 0 || self.height == 0 || min_pixels <= 1 {
            return self.clone();
        }
        let mut out = vec![0u8; self.data.len()];
        for comp in self.connected_components() {
            if comp.len() >= min_pixels {
                for idx in comp {
                    out[idx] = 255;
                }
            }
        }
        Self {
            width: self.width,
            height: self.height,
            data: out,
        }
    }

    /// Computes the exact squared Euclidean pixel distance from every pixel to the nearest
    /// foreground (`!= 0`) pixel using the O(W * H) 2-pass Felzenszwalb-Huttenlocher EDT.
    /// Returns `f64::INFINITY` for every pixel when the mask has no foreground pixels.
    pub fn distance_squared_map(&self) -> Vec<f64> {
        let w = self.width as usize;
        let h = self.height as usize;
        let len = w.saturating_mul(h);
        if len == 0 {
            return Vec::new();
        }
        if !self.data.iter().any(|&v| v != 0) {
            return vec![f64::INFINITY; len];
        }

        const INF: f64 = 1e20;
        let mut col_dist = vec![0.0f64; len];
        let mut f_col = vec![0.0f64; h];
        let mut d_col = vec![0.0f64; h];
        let mut v_buf = vec![0usize; w.max(h)];
        let mut z_buf = vec![0.0f64; w.max(h) + 1];

        for x in 0..w {
            for y in 0..h {
                f_col[y] = if self.data[y * w + x] != 0 { 0.0 } else { INF };
            }
            edt_1d(&f_col, &mut d_col, &mut v_buf, &mut z_buf);
            for y in 0..h {
                col_dist[y * w + x] = d_col[y];
            }
        }

        let mut f_row = vec![0.0f64; w];
        let mut d_row = vec![0.0f64; w];
        let mut dist_sq = vec![0.0f64; len];

        for y in 0..h {
            let row_start = y * w;
            f_row.copy_from_slice(&col_dist[row_start..row_start + w]);
            edt_1d(&f_row, &mut d_row, &mut v_buf, &mut z_buf);
            dist_sq[row_start..row_start + w].copy_from_slice(&d_row);
        }

        dist_sq
    }

    /// Exact 2D Euclidean disk dilation in O(W * H) time using Felzenszwalb-Huttenlocher
    /// squared Euclidean distance transform.
    /// Guarantees:
    /// - Zero panics for any width/height (including 0, 1, odd widths, and 0px edge contact).
    /// - `radius_px == 0` returns an exact clone of `self`.
    /// - `self ⊆ self.dilate(r)` for all `r`.
    pub fn dilate(&self, radius_px: u32) -> Self {
        if self.width == 0 || self.height == 0 || radius_px == 0 {
            return self.clone();
        }
        if !self.data.iter().any(|&v| v != 0) {
            return self.clone();
        }

        let dist_sq = self.distance_squared_map();
        let radius_sq = (radius_px as f64) * (radius_px as f64) + 1e-9;
        let out = dist_sq
            .into_iter()
            .map(|d| if d <= radius_sq { 255u8 } else { 0u8 })
            .collect();

        Self {
            width: self.width,
            height: self.height,
            data: out,
        }
    }

    pub fn stats(&self) -> MaskStats {
        let total = (self.width as u64) * (self.height as u64);
        if total == 0 {
            return MaskStats {
                width: self.width,
                height: self.height,
                foreground_pixels: 0,
                total_pixels: 0,
                area_ratio: 0.0,
                normalized_bbox: None,
            };
        }
        let mut count: u64 = 0;
        let mut min_x = u32::MAX;
        let mut min_y = u32::MAX;
        let mut max_x = 0u32;
        let mut max_y = 0u32;

        let w = self.width as usize;
        for y in 0..self.height {
            let row = (y as usize) * w;
            for x in 0..self.width {
                if self.data[row + (x as usize)] != 0 {
                    count += 1;
                    if x < min_x {
                        min_x = x;
                    }
                    if y < min_y {
                        min_y = y;
                    }
                    if x > max_x {
                        max_x = x;
                    }
                    if y > max_y {
                        max_y = y;
                    }
                }
            }
        }

        let normalized_bbox = if count > 0 {
            Some([
                (min_x as f64) / (self.width as f64),
                (min_y as f64) / (self.height as f64),
                ((max_x + 1) as f64) / (self.width as f64),
                ((max_y + 1) as f64) / (self.height as f64),
            ])
        } else {
            None
        };

        MaskStats {
            width: self.width,
            height: self.height,
            foreground_pixels: count,
            total_pixels: total,
            area_ratio: (count as f64) / (total as f64),
            normalized_bbox,
        }
    }
}

/// 1D squared Euclidean distance transform (Felzenszwalb & Huttenlocher 2012).
fn edt_1d(f: &[f64], out: &mut [f64], v: &mut [usize], z: &mut [f64]) {
    let n = f.len();
    if n == 0 {
        return;
    }
    let mut k: usize = 0;
    v[0] = 0;
    z[0] = f64::NEG_INFINITY;
    z[1] = f64::INFINITY;

    for q in 1..n {
        let qf = q as f64;
        loop {
            let vk = v[k];
            let vkf = vk as f64;
            let s = ((f[q] + qf * qf) - (f[vk] + vkf * vkf)) / (2.0 * (qf - vkf));
            if s <= z[k] {
                if k == 0 {
                    // Numerical degenerate case when both f[q] and f[vk] are INF
                    break;
                }
                k -= 1;
            } else {
                k += 1;
                v[k] = q;
                z[k] = s;
                z[k + 1] = f64::INFINITY;
                break;
            }
        }
    }

    let mut kk: usize = 0;
    for q in 0..n {
        let qf = q as f64;
        while z[kk + 1] < qf {
            kk += 1;
        }
        let dx = qf - (v[kk] as f64);
        out[q] = dx * dx + f[v[kk]];
    }
}

/// ADR-008: Computes partial breakout (`protrusion`) foreground cutout mask:
/// `birefnet_fg ∩ sam3_pawn_mask_or_all ∩ (allowed_overscan_band \ panel_interior)`.
pub fn extract_protrusion_cutout(
    panel_interior: &BinaryMask,
    allowed_overscan_band: &BinaryMask,
    birefnet_fg: &BinaryMask,
    sam3_pawn_mask: Option<&BinaryMask>,
) -> Result<BinaryMask, String> {
    let outside_band = allowed_overscan_band.subtract(panel_interior)?;
    let selected_fg = match sam3_pawn_mask {
        Some(sam3) => birefnet_fg.intersect(sam3)?,
        None => birefnet_fg.clone(),
    };
    selected_fg.intersect(&outside_band)
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    fn mask_strategy(max_w: u32, max_h: u32) -> impl Strategy<Value = BinaryMask> {
        (0u32..=max_w, 0u32..=max_h).prop_flat_map(|(w, h)| {
            let len = (w as usize) * (h as usize);
            proptest::collection::vec(prop_oneof![Just(0u8), Just(255u8)], len).prop_map(
                move |data| BinaryMask {
                    width: w,
                    height: h,
                    data,
                },
            )
        })
    }

    fn mask_pair_strategy(
        max_w: u32,
        max_h: u32,
    ) -> impl Strategy<Value = (BinaryMask, BinaryMask)> {
        (0u32..=max_w, 0u32..=max_h).prop_flat_map(|(w, h)| {
            let len = (w as usize) * (h as usize);
            let a = proptest::collection::vec(prop_oneof![Just(0u8), Just(255u8)], len);
            let b = proptest::collection::vec(prop_oneof![Just(0u8), Just(255u8)], len);
            (a, b).prop_map(move |(da, db)| {
                (
                    BinaryMask {
                        width: w,
                        height: h,
                        data: da,
                    },
                    BinaryMask {
                        width: w,
                        height: h,
                        data: db,
                    },
                )
            })
        })
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(128))]

        #[test]
        fn prop_dilate_invariants_arbitrary_dims(
            mask in mask_strategy(65, 65),
            r1 in 0u32..=12,
            r2 in 0u32..=12
        ) {
            // radius = 0 identity
            let d0 = mask.dilate(0);
            prop_assert_eq!(&d0, &mask);

            // source ⊆ dilate(source, r)
            let (lo, hi) = if r1 <= r2 { (r1, r2) } else { (r2, r1) };
            let d_lo = mask.dilate(lo);
            let d_hi = mask.dilate(hi);

            prop_assert_eq!(d_lo.width, mask.width);
            prop_assert_eq!(d_lo.height, mask.height);
            prop_assert!(mask.is_subset_of(&d_lo));
            prop_assert!(mask.is_subset_of(&d_hi));
            // monotonicity: r1 <= r2 => dilate(r1) ⊆ dilate(r2)
            prop_assert!(d_lo.is_subset_of(&d_hi));
        }

        #[test]
        fn prop_distance_squared_map_matches_dilate(
            mask in mask_strategy(49, 49),
            r in 0u32..=10
        ) {
            let dist_sq = mask.distance_squared_map();
            let dilated = mask.dilate(r);
            prop_assert_eq!(dist_sq.len(), mask.data.len());
            let r_sq = (r as f64) * (r as f64) + 1e-9;
            for (idx, (&d, &m)) in dist_sq.iter().zip(mask.data.iter()).enumerate() {
                if m != 0 {
                    prop_assert!((d - 0.0).abs() < 1e-9);
                }
                let within_r = d <= r_sq;
                prop_assert_eq!(within_r, dilated.data[idx] != 0);
            }
        }

        #[test]
        fn prop_intersect_invariants_arbitrary_dims(
            (a, b) in mask_pair_strategy(65, 65)
        ) {
            let ab = a.intersect(&b).unwrap();
            let ba = b.intersect(&a).unwrap();
            prop_assert_eq!(&ab, &ba);
            prop_assert!(ab.is_subset_of(&a));
            prop_assert!(ab.is_subset_of(&b));
            prop_assert_eq!(a.intersect(&a).unwrap(), a);
        }

        #[test]
        fn prop_remove_small_components_invariants(
            mask in mask_strategy(65, 65),
            min_px in 0usize..=24
        ) {
            let filtered = mask.remove_small_components(min_px);
            prop_assert_eq!(filtered.width, mask.width);
            prop_assert_eq!(filtered.height, mask.height);
            prop_assert!(filtered.is_subset_of(&mask));
            if min_px <= 1 {
                prop_assert_eq!(&filtered, &mask);
            }
            for comp in filtered.connected_components() {
                prop_assert!(comp.len() >= min_px.max(1));
            }
        }
    }

    #[test]
    fn edge_contact_and_odd_tiny_dimensions_never_panic() {
        for &(w, h) in &[(0, 0), (0, 5), (5, 0), (1, 1), (1, 7), (7, 1), (3, 5), (17, 19)] {
            let mut m = BinaryMask::empty(w, h);
            if w > 0 && h > 0 {
                // Touch all 4 corners at 0px canvas boundary
                m.set(0, 0, true);
                m.set(w - 1, 0, true);
                m.set(0, h - 1, true);
                m.set(w - 1, h - 1, true);
            }
            let d0 = m.dilate(0);
            assert_eq!(d0, m);
            let d3 = m.dilate(3);
            assert!(m.is_subset_of(&d3));
            let inter = m.intersect(&d3).unwrap();
            assert_eq!(inter, m);
            let clean = m.remove_small_components(2);
            assert!(clean.is_subset_of(&m));
        }
    }

    #[test]
    fn protrusion_cutout_strictly_intersects_outside_allowed_band() {
        let mut interior = BinaryMask::empty(20, 20);
        for y in 6..20 {
            for x in 4..16 {
                interior.set(x, y, true);
            }
        }
        // Allowed top overscan band: y in 0..6, x in 4..16
        let mut allowed = interior.clone();
        for y in 0..6 {
            for x in 4..16 {
                allowed.set(x, y, true);
            }
        }
        // Character foreground spans y in 2..18 (crosses top edge AND bottom edge y=18)
        let mut fg = BinaryMask::empty(20, 20);
        for y in 2..20 {
            for x in 7..13 {
                fg.set(x, y, true);
            }
        }
        let cutout = extract_protrusion_cutout(&interior, &allowed, &fg, None).unwrap();
        // Inside panel must NOT be in protrusion cutout
        assert!(!cutout.get(10, 10));
        // Outside top edge within allowed band MUST be in protrusion cutout
        assert!(cutout.get(10, 3));
        // Left margin outside allowed band must NOT be in protrusion cutout
        assert!(!cutout.get(1, 3));
    }
}
