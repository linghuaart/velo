use std::collections::HashMap;
use std::path::Path;
use std::sync::LazyLock;

use anyhow::{Context, Result};
use image::{DynamicImage, GenericImageView};

use crate::types::DominantColor;

const SAMPLE_MAX_SIDE: u32 = 96;
const MAX_DOMINANT_COLORS: usize = 5;
const BG_DELTA_E_THRESHOLD: f32 = 15.0;
const STUDIO_BG_DELTA_E_THRESHOLD: f32 = 19.0;
const MERGE_DELTA_E_THRESHOLD: f32 = 14.0;
const MIN_FOREGROUND_RATIO: f32 = 0.02;

#[derive(Clone, Copy)]
struct LabBucket {
    weight: f64,
    sum_r: f64,
    sum_g: f64,
    sum_b: f64,
    sum_l: f64,
    sum_a: f64,
    sum_b_lab: f64,
}

#[derive(Clone, Copy)]
struct SamplePixel {
    r: u8,
    g: u8,
    b: u8,
    l: f32,
    a: f32,
    b_lab: f32,
    is_border: bool,
    spatial_weight: f32,
}

/// Parses `#RRGGBB`, `RRGGBB`, or `#RGB` into `(r, g, b)`.
pub fn hex_to_rgb(hex: &str) -> Option<(u8, u8, u8)> {
    let clean = hex.trim().trim_start_matches('#');
    match clean.len() {
        3 => {
            let mut chars = clean.chars();
            let r = u8::from_str_radix(&format!("{0}{0}", chars.next()?), 16).ok()?;
            let g = u8::from_str_radix(&format!("{0}{0}", chars.next()?), 16).ok()?;
            let b = u8::from_str_radix(&format!("{0}{0}", chars.next()?), 16).ok()?;
            Some((r, g, b))
        }
        6 => {
            let r = u8::from_str_radix(&clean[0..2], 16).ok()?;
            let g = u8::from_str_radix(&clean[2..4], 16).ok()?;
            let b = u8::from_str_radix(&clean[4..6], 16).ok()?;
            Some((r, g, b))
        }
        _ => None,
    }
}

#[inline]
pub fn rgb_to_hex(r: u8, g: u8, b: u8) -> String {
    format!("#{r:02X}{g:02X}{b:02X}")
}

static SRGB_TO_LINEAR_LUT: LazyLock<[f32; 256]> = LazyLock::new(|| {
    let mut lut = [0.0f32; 256];
    for (i, slot) in lut.iter_mut().enumerate() {
        let c = i as f32 / 255.0;
        *slot = if c <= 0.04045 {
            c / 12.92
        } else {
            ((c + 0.055) / 1.055).powf(2.4)
        };
    }
    lut
});

#[inline(always)]
fn lab_f(t: f32) -> f32 {
    const EPSILON: f32 = 216.0 / 24389.0;
    const KAPPA: f32 = 24389.0 / 27.0;
    if t > EPSILON {
        t.cbrt()
    } else {
        (KAPPA * t + 16.0) / 116.0
    }
}

#[inline(always)]
fn rgb_to_lab_with_lut(r: u8, g: u8, b: u8, lut: &[f32; 256]) -> (f32, f32, f32) {
    let rl = lut[r as usize];
    let gl = lut[g as usize];
    let bl = lut[b as usize];

    // sRGB -> XYZ (D65)
    let x = rl * 0.4124564 + gl * 0.3575761 + bl * 0.1804375;
    let y = rl * 0.2126729 + gl * 0.7151522 + bl * 0.0721750;
    let z = rl * 0.0193339 + gl * 0.1191920 + bl * 0.9503041;

    // Normalize by D65 white point
    let fx = lab_f(x / 0.95047);
    let fy = lab_f(y / 1.00000);
    let fz = lab_f(z / 1.08883);

    let l = 116.0 * fy - 16.0;
    let a = 500.0 * (fx - fy);
    let b_lab = 200.0 * (fy - fz);
    (l, a, b_lab)
}

/// Converts sRGB `(r, g, b)` to CIE Lab (D65 reference white).
#[inline]
pub fn rgb_to_lab(r: u8, g: u8, b: u8) -> (f32, f32, f32) {
    rgb_to_lab_with_lut(r, g, b, &SRGB_TO_LINEAR_LUT)
}

/// Parses a hex color string and converts it to CIE Lab.
pub fn hex_to_lab(hex: &str) -> Option<(f32, f32, f32)> {
    let (r, g, b) = hex_to_rgb(hex)?;
    Some(rgb_to_lab(r, g, b))
}

/// Computes CIE76 ΔE Euclidean distance between two Lab colors.
#[inline]
pub fn delta_e_lab(a: (f32, f32, f32), b: (f32, f32, f32)) -> f32 {
    let dl = a.0 - b.0;
    let da = a.1 - b.1;
    let db = a.2 - b.2;
    (dl * dl + da * da + db * db).sqrt()
}

/// Checks whether any dominant color in `colors` lies within `max_delta_e` (CIE76 ΔE)
/// of pre-parsed `target_lab`. Returns the minimum ΔE distance if matched, or `None` otherwise.
#[inline]
pub fn min_delta_e_lab(
    colors: &[DominantColor],
    target_lab: (f32, f32, f32),
    max_delta_e: f32,
) -> Option<f32> {
    let threshold = max_delta_e.max(0.0);
    let thresh_sq = threshold * threshold;
    let mut best_sq = f32::INFINITY;
    for c in colors {
        let dl = c.l - target_lab.0;
        let da = c.a - target_lab.1;
        let db = c.b - target_lab.2;
        let d2 = dl * dl + da * da + db * db;
        if d2 <= thresh_sq && d2 < best_sq {
            best_sq = d2;
        }
    }
    best_sq.is_finite().then(|| best_sq.sqrt())
}

/// Checks whether any dominant color in `colors` lies within `threshold` (CIE76 ΔE)
/// of pre-parsed `target_lab`.
#[inline]
pub fn matches_color_lab(
    colors: &[DominantColor],
    target_lab: (f32, f32, f32),
    threshold: f32,
) -> bool {
    let thresh = threshold.max(0.0);
    let thresh_sq = thresh * thresh;
    colors.iter().any(|c| {
        let dl = c.l - target_lab.0;
        let da = c.a - target_lab.1;
        let db = c.b - target_lab.2;
        dl * dl + da * da + db * db <= thresh_sq
    })
}

/// Checks whether any dominant color in `colors` lies within `max_delta_e` (CIE76 ΔE)
/// of `target_hex`. Returns the minimum ΔE distance if matched, or `None` otherwise.
pub fn matches_color_filter(
    colors: &[DominantColor],
    target_hex: &str,
    max_delta_e: f32,
) -> Option<f32> {
    let target = hex_to_lab(target_hex)?;
    min_delta_e_lab(colors, target, max_delta_e)
}

/// Extracts up to 5 foreground-weighted dominant colors from an image file path.
pub fn extract_dominant_colors_from_path(path: &Path) -> Result<Vec<DominantColor>> {
    let img = image::open(path)
        .with_context(|| format!("failed to open image for color extraction: {}", path.display()))?;
    Ok(extract_dominant_colors_from_image(&img))
}

/// Returns image pixel dimensions `(width, height)` cheaply by reading only headers when possible.
pub fn image_dimensions(path: &Path) -> Option<(u32, u32)> {
    image::image_dimensions(path).ok()
}

/// Extracts up to 5 foreground-weighted dominant colors from encoded image bytes.
pub fn extract_dominant_colors_from_bytes(bytes: &[u8]) -> Result<Vec<DominantColor>> {
    let img = image::load_from_memory(bytes).context("failed to decode image bytes")?;
    Ok(extract_dominant_colors_from_image(&img))
}

/// Extracts up to 5 foreground-weighted dominant colors from a decoded `DynamicImage`.
///
/// Suppresses near-uniform border/studio background pixels (white, light grey, black, etc.)
/// and applies gentle center + chroma weighting so small jewelry/enamel subjects dominate.
pub fn extract_dominant_colors_from_image(img: &DynamicImage) -> Vec<DominantColor> {
    let (w, h) = img.dimensions();
    if w == 0 || h == 0 {
        return Vec::new();
    }

    let step_x = ((w as f32) / (SAMPLE_MAX_SIDE as f32)).max(1.0);
    let step_y = ((h as f32) / (SAMPLE_MAX_SIDE as f32)).max(1.0);
    let sw = ((w as f32) / step_x).round().clamp(1.0, SAMPLE_MAX_SIDE as f32) as u32;
    let sh = ((h as f32) / step_y).round().clamp(1.0, SAMPLE_MAX_SIDE as f32) as u32;

    let mut samples = Vec::with_capacity((sw * sh) as usize);
    let cx = (sw as f32 - 1.0) * 0.5;
    let cy = (sh as f32 - 1.0) * 0.5;
    let max_dist = (cx * cx + cy * cy).sqrt().max(1.0);

    let border_x = ((sw as f32) * 0.10).ceil() as u32;
    let border_y = ((sh as f32) * 0.10).ceil() as u32;
    let lut = &*SRGB_TO_LINEAR_LUT;

    let mut ox_coords = [0u32; SAMPLE_MAX_SIDE as usize];
    for (sx, slot) in ox_coords[..sw as usize].iter_mut().enumerate() {
        *slot = (((sx as f32 + 0.5) * step_x).floor() as u32).min(w - 1);
    }

    let mut push_pixel = |r: u8, g: u8, b: u8, sx: u32, sy: u32, is_border_y: bool| {
        let (l, a, b_lab) = rgb_to_lab_with_lut(r, g, b, lut);
        let is_border = is_border_y || sx < border_x || sx + border_x >= sw;
        let dx = sx as f32 - cx;
        let dy = sy as f32 - cy;
        let norm_dist = (dx * dx + dy * dy).sqrt() / max_dist;
        // Stronger radial preference: center 1.65x -> corners 0.55x (clamped >= 0.45)
        let spatial_weight = (1.65 - 1.10 * norm_dist).max(0.45);
        samples.push(SamplePixel {
            r,
            g,
            b,
            l,
            a,
            b_lab,
            is_border,
            spatial_weight,
        });
    };

    match img {
        DynamicImage::ImageRgb8(buf) => {
            let raw = buf.as_raw();
            let row_stride = w as usize * 3;
            for sy in 0..sh {
                let oy = (((sy as f32 + 0.5) * step_y).floor() as u32).min(h - 1) as usize;
                let row = &raw[oy * row_stride..(oy + 1) * row_stride];
                let is_border_y = sy < border_y || sy + border_y >= sh;
                for (sx_idx, &ox) in ox_coords[..sw as usize].iter().enumerate() {
                    let off = ox as usize * 3;
                    push_pixel(row[off], row[off + 1], row[off + 2], sx_idx as u32, sy, is_border_y);
                }
            }
        }
        DynamicImage::ImageRgba8(buf) => {
            let raw = buf.as_raw();
            let row_stride = w as usize * 4;
            for sy in 0..sh {
                let oy = (((sy as f32 + 0.5) * step_y).floor() as u32).min(h - 1) as usize;
                let row = &raw[oy * row_stride..(oy + 1) * row_stride];
                let is_border_y = sy < border_y || sy + border_y >= sh;
                for (sx_idx, &ox) in ox_coords[..sw as usize].iter().enumerate() {
                    let off = ox as usize * 4;
                    if row[off + 3] < 32 {
                        continue;
                    }
                    push_pixel(row[off], row[off + 1], row[off + 2], sx_idx as u32, sy, is_border_y);
                }
            }
        }
        _ => {
            for sy in 0..sh {
                let oy = (((sy as f32 + 0.5) * step_y).floor() as u32).min(h - 1);
                let is_border_y = sy < border_y || sy + border_y >= sh;
                for (sx_idx, &ox) in ox_coords[..sw as usize].iter().enumerate() {
                    let px = img.get_pixel(ox, oy);
                    if px[3] < 32 {
                        continue;
                    }
                    push_pixel(px[0], px[1], px[2], sx_idx as u32, sy, is_border_y);
                }
            }
        }
    }

    if samples.is_empty() {
        return Vec::new();
    }

    let bg_colors = detect_border_backgrounds(&samples);
    let palette = build_weighted_palette(&samples, &bg_colors);
    if !palette.is_empty() {
        return palette;
    }

    // Fallback: flat/uniform image where every pixel matched border background.
    build_weighted_palette(&samples, &[])
}

fn lab_bin_key(l: f32, a: f32, b: f32) -> (i16, i16, i16) {
    // Coarse perceptual bins (~8-10 ΔE wide)
    let bl = (l / 8.0).round() as i16;
    let ba = ((a + 128.0) / 10.0).round() as i16;
    let bb = ((b + 128.0) / 10.0).round() as i16;
    (bl, ba, bb)
}

/// Detects uniform border/studio background colors (up to 2 dominant border clusters).
fn detect_border_backgrounds(samples: &[SamplePixel]) -> Vec<(f32, f32, f32)> {
    let mut border_bins: HashMap<(i16, i16, i16), (usize, f32, f32, f32)> = HashMap::new();
    let mut border_count = 0usize;

    for s in samples {
        if !s.is_border {
            continue;
        }
        border_count += 1;
        let key = lab_bin_key(s.l, s.a, s.b_lab);
        let entry = border_bins.entry(key).or_insert((0, 0.0, 0.0, 0.0));
        entry.0 += 1;
        entry.1 += s.l;
        entry.2 += s.a;
        entry.3 += s.b_lab;
    }

    if border_count < 8 {
        return Vec::new();
    }

    let mut ranked: Vec<(usize, (f32, f32, f32))> = border_bins
        .into_values()
        .map(|(cnt, sl, sa, sb)| {
            let n = cnt as f32;
            (cnt, (sl / n, sa / n, sb / n))
        })
        .collect();
    ranked.sort_by(|a, b| b.0.cmp(&a.0));

    let mut bg = Vec::new();
    for (cnt, lab) in ranked.into_iter().take(2) {
        let share = cnt as f32 / border_count as f32;
        let chroma = (lab.1 * lab.1 + lab.2 * lab.2).sqrt();
        // Dark navy/charcoal velvet trays and bright white studio backdrops tolerate slightly
        // higher chroma (up to 24) and lower border share (24%).
        let is_bg = (chroma < 24.0 && (lab.0 <= 36.0 || lab.0 >= 85.0) && share >= 0.24)
            || (chroma < 18.0 && share >= 0.28)
            || share >= 0.45;
        if is_bg {
            bg.push(lab);
        }
    }
    bg
}

fn build_weighted_palette(
    samples: &[SamplePixel],
    bg_colors: &[(f32, f32, f32)],
) -> Vec<DominantColor> {
    let mut buckets: HashMap<(i16, i16, i16), LabBucket> = HashMap::new();
    let mut fg_count = 0usize;
    let total_count = samples.len();

    for s in samples {
        let is_bg = bg_colors.iter().any(|&bg| {
            let thresh = if bg.0 <= 36.0 || bg.0 >= 85.0 {
                STUDIO_BG_DELTA_E_THRESHOLD
            } else {
                BG_DELTA_E_THRESHOLD
            };
            delta_e_lab((s.l, s.a, s.b_lab), bg) <= thresh
        });
        if is_bg {
            continue;
        }
        fg_count += 1;

        let chroma = (s.a * s.a + s.b_lab * s.b_lab).sqrt();
        let chroma_boost = 1.0 + (chroma / 36.0).min(2.4);
        let w = (s.spatial_weight * chroma_boost) as f64;

        let key = lab_bin_key(s.l, s.a, s.b_lab);
        let entry = buckets.entry(key).or_insert(LabBucket {
            weight: 0.0,
            sum_r: 0.0,
            sum_g: 0.0,
            sum_b: 0.0,
            sum_l: 0.0,
            sum_a: 0.0,
            sum_b_lab: 0.0,
        });
        entry.weight += w;
        entry.sum_r += s.r as f64 * w;
        entry.sum_g += s.g as f64 * w;
        entry.sum_b += s.b as f64 * w;
        entry.sum_l += s.l as f64 * w;
        entry.sum_a += s.a as f64 * w;
        entry.sum_b_lab += s.b_lab as f64 * w;
    }

    if !bg_colors.is_empty() && (fg_count as f32 / total_count as f32) < MIN_FOREGROUND_RATIO {
        return Vec::new();
    }

    let mut clusters: Vec<LabBucket> = buckets.into_values().collect();
    clusters.sort_by(|a, b| b.weight.total_cmp(&a.weight));

    // Greedy perceptual merge so near-identical enamel shades coalesce into one swatch.
    let mut merged: Vec<LabBucket> = Vec::with_capacity(MAX_DOMINANT_COLORS + 4);
    for c in clusters {
        let c_lab = (
            (c.sum_l / c.weight) as f32,
            (c.sum_a / c.weight) as f32,
            (c.sum_b_lab / c.weight) as f32,
        );
        let mut matched_idx = None;
        for (idx, m) in merged.iter().enumerate() {
            let m_lab = (
                (m.sum_l / m.weight) as f32,
                (m.sum_a / m.weight) as f32,
                (m.sum_b_lab / m.weight) as f32,
            );
            if delta_e_lab(c_lab, m_lab) <= MERGE_DELTA_E_THRESHOLD {
                matched_idx = Some(idx);
                break;
            }
        }
        if let Some(idx) = matched_idx {
            let m = &mut merged[idx];
            m.weight += c.weight;
            m.sum_r += c.sum_r;
            m.sum_g += c.sum_g;
            m.sum_b += c.sum_b;
            m.sum_l += c.sum_l;
            m.sum_a += c.sum_a;
            m.sum_b_lab += c.sum_b_lab;
        } else {
            merged.push(c);
        }
    }

    merged.sort_by(|a, b| b.weight.total_cmp(&a.weight));
    merged.truncate(MAX_DOMINANT_COLORS);

    let total_weight: f64 = merged.iter().map(|m| m.weight).sum();
    if total_weight <= 0.0 {
        return Vec::new();
    }

    merged
        .into_iter()
        .map(|m| {
            let r = (m.sum_r / m.weight).round().clamp(0.0, 255.0) as u8;
            let g = (m.sum_g / m.weight).round().clamp(0.0, 255.0) as u8;
            let b = (m.sum_b / m.weight).round().clamp(0.0, 255.0) as u8;
            let (l, a, b_lab) = rgb_to_lab(r, g, b);
            DominantColor {
                hex: rgb_to_hex(r, g, b),
                l,
                a,
                b: b_lab,
                ratio: (m.weight / total_weight) as f32,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageBuffer, Rgba};

    #[test]
    fn suppresses_white_studio_background_for_enamel_subject() {
        // 200x200 pure white studio photo with a small 50x50 peacock-blue (#1A7F8E) enamel charm
        // and a 30x30 gilded gold (#D4A438) rim in the center.
        let mut img: ImageBuffer<Rgba<u8>, Vec<u8>> =
            ImageBuffer::from_pixel(200, 200, Rgba([255, 255, 255, 255]));
        for y in 75..125 {
            for x in 75..125 {
                img.put_pixel(x, y, Rgba([0x1A, 0x7F, 0x8E, 255]));
            }
        }
        for y in 85..115 {
            for x in 125..155 {
                img.put_pixel(x, y, Rgba([0xD4, 0xA4, 0x38, 255]));
            }
        }

        let colors = extract_dominant_colors_from_image(&DynamicImage::ImageRgba8(img));
        assert!(!colors.is_empty());
        // Top dominant color MUST be peacock blue, NOT white studio background.
        let de_peacock = matches_color_filter(&colors[..1], "#1A7F8E", 10.0);
        assert!(
            de_peacock.is_some(),
            "expected peacock blue as top dominant color, got: {colors:?}"
        );
        // Gold rim should also be captured in the top palette.
        assert!(
            matches_color_filter(&colors, "#D4A438", 12.0).is_some(),
            "expected gilded gold in palette, got: {colors:?}"
        );
        // White background should NOT dominate.
        assert!(
            matches_color_filter(&colors[..1], "#FFFFFF", 10.0).is_none(),
            "white background should be suppressed, got: {colors:?}"
        );
        // Ratios sum to ~1.0.
        let sum_ratio: f32 = colors.iter().map(|c| c.ratio).sum();
        assert!((sum_ratio - 1.0).abs() < 1e-4);
    }

    #[test]
    fn suppresses_black_studio_background_for_emerald_subject() {
        let mut img: ImageBuffer<Rgba<u8>, Vec<u8>> =
            ImageBuffer::from_pixel(160, 160, Rgba([10, 10, 12, 255]));
        for y in 55..105 {
            for x in 55..105 {
                img.put_pixel(x, y, Rgba([0x1F, 0x7A, 0x52, 255]));
            }
        }
        let colors = extract_dominant_colors_from_image(&DynamicImage::ImageRgba8(img));
        assert!(!colors.is_empty());
        assert!(matches_color_filter(&colors[..1], "#1F7A52", 10.0).is_some());
    }

    #[test]
    fn suppresses_dark_navy_velvet_tray_for_enamel_brooch() {
        // Textured dark navy/charcoal velvet tray (#262E3D / #2F3D54) occupying ~80%+ of pixels
        // with a small peacock-blue enamel brooch + gilded rim centered on the tray.
        let mut img: ImageBuffer<Rgba<u8>, Vec<u8>> =
            ImageBuffer::from_pixel(200, 200, Rgba([0x26, 0x2E, 0x3D, 255]));
        for y in 0..200 {
            for x in 0..200 {
                if (x + y) % 3 == 0 {
                    img.put_pixel(x, y, Rgba([0x2F, 0x3D, 0x54, 255]));
                }
            }
        }
        for y in 80..120 {
            for x in 80..120 {
                img.put_pixel(x, y, Rgba([0x1A, 0x7F, 0x8E, 255]));
            }
        }
        for y in 90..110 {
            for x in 120..140 {
                img.put_pixel(x, y, Rgba([0xD4, 0xA4, 0x38, 255]));
            }
        }

        let colors = extract_dominant_colors_from_image(&DynamicImage::ImageRgba8(img));
        assert!(!colors.is_empty());
        assert!(
            matches_color_filter(&colors[..1], "#1A7F8E", 10.0).is_some(),
            "expected peacock blue brooch as top color over navy velvet tray, got: {colors:?}"
        );
        assert!(
            matches_color_filter(&colors, "#D4A438", 12.0).is_some(),
            "expected gilded gold rim in palette, got: {colors:?}"
        );
        assert!(
            matches_color_filter(&colors[..1], "#262E3D", 14.0).is_none()
                && matches_color_filter(&colors[..1], "#2F3D54", 14.0).is_none(),
            "dark navy velvet tray should be suppressed, got: {colors:?}"
        );
    }

    #[test]
    fn falls_back_gracefully_for_all_white_image() {
        let img = ImageBuffer::from_pixel(64, 64, Rgba([250, 250, 250, 255]));
        let colors = extract_dominant_colors_from_image(&DynamicImage::ImageRgba8(img));
        assert_eq!(colors.len(), 1);
        assert!(matches_color_filter(&colors, "#FAFAFA", 5.0).is_some());
    }

    #[test]
    fn lab_roundtrip_and_color_filter_distance() {
        assert_eq!(hex_to_rgb("#C4372B"), Some((0xC4, 0x37, 0x2B)));
        assert_eq!(hex_to_rgb("#fff"), Some((255, 255, 255)));
        assert_eq!(hex_to_rgb("bad"), Some((0xBB, 0xAA, 0xDD)));
        assert_eq!(hex_to_rgb("xyz"), None);
        assert_eq!(hex_to_rgb("#12345"), None);

        let c1 = hex_to_lab("#C4372B").unwrap();
        let c2 = hex_to_lab("#C4372B").unwrap();
        assert!(delta_e_lab(c1, c2) < 1e-5);

        let red = DominantColor {
            hex: "#C4372B".to_string(),
            l: c1.0,
            a: c1.1,
            b: c1.2,
            ratio: 1.0,
        };
        assert!(matches_color_filter(&[red.clone()], "#C63A2E", 10.0).is_some());
        assert!(matches_color_filter(&[red], "#1A7F8E", 15.0).is_none());
    }
}
