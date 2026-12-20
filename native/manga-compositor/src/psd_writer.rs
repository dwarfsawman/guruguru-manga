//! ADR-002 / ADR-008: PhotoCraft & standard PSD compatible 8-bit RGB PSD binary writer.
//!
//! Supports:
//! - Image Resource `0x03ED` (`ResolutionInfo`) for exact 350dpi / 600dpi output.
//! - Layer Groups (`lsct` section divider records) with Normal (`norm`) blend mode.
//! - Non-destructive User Layer Masks (`Channel -2`) on both pixel layers (`Panel_Frames`)
//!   and layer groups (`Panels/<panel_id>`).
//! - PackBits RLE channel compression and Maximize Compatibility merged RGB composite.

use crate::mask::BinaryMask;
use image::RgbaImage;

#[derive(Debug, Clone)]
pub struct LayerMaskSpec {
    pub top: i32,
    pub left: i32,
    pub bottom: i32,
    pub right: i32,
    /// Color outside the mask rect: `0` (hidden/clipped outside) or `255` (visible outside).
    pub default_color: u8,
    /// Row-major mask bytes (`(bottom - top) * (right - left)`).
    pub data: Vec<u8>,
}

impl LayerMaskSpec {
    pub fn from_binary_mask(mask: &BinaryMask, default_color: u8) -> Self {
        Self {
            top: 0,
            left: 0,
            bottom: mask.height as i32,
            right: mask.width as i32,
            default_color,
            data: mask.data.clone(),
        }
    }

    pub fn width(&self) -> usize {
        (self.right - self.left).max(0) as usize
    }

    pub fn height(&self) -> usize {
        (self.bottom - self.top).max(0) as usize
    }
}

#[derive(Debug, Clone)]
pub enum PsdNode {
    PixelLayer {
        name: String,
        top: i32,
        left: i32,
        image: RgbaImage,
        mask: Option<LayerMaskSpec>,
        visible: bool,
        opacity: u8,
    },
    Group {
        name: String,
        /// Visual top-to-bottom children (internally emitted bottom-to-top per PSD spec).
        children: Vec<PsdNode>,
        mask: Option<LayerMaskSpec>,
        visible: bool,
        opacity: u8,
    },
}

struct FlatRecord {
    name: String,
    top: i32,
    left: i32,
    bottom: i32,
    right: i32,
    blend_mode: [u8; 4],
    opacity: u8,
    visible: bool,
    lsct: Option<LsctKind>,
    mask: Option<LayerMaskSpec>,
    /// Encoded channel streams matching channel IDs: [-1 (A), 0 (R), 1 (G), 2 (B), optional -2 (Mask)]
    channels: Vec<(i16, Vec<u8>)>,
}

#[derive(Debug, Clone, Copy)]
enum LsctKind {
    OpenFolder,
    BoundingDivider,
}

fn push_u16_be(out: &mut Vec<u8>, v: u16) {
    out.extend_from_slice(&v.to_be_bytes());
}

fn push_i16_be(out: &mut Vec<u8>, v: i16) {
    out.extend_from_slice(&v.to_be_bytes());
}

fn push_u32_be(out: &mut Vec<u8>, v: u32) {
    out.extend_from_slice(&v.to_be_bytes());
}

fn push_i32_be(out: &mut Vec<u8>, v: i32) {
    out.extend_from_slice(&v.to_be_bytes());
}

/// Standard Macintosh PackBits RLE encoder for one scanline.
fn encode_packbits_row(row: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(row.len() + row.len() / 64 + 4);
    let n = row.len();
    let mut i = 0;
    while i < n {
        // Check for run of identical bytes (length >= 3)
        let mut run_len = 1;
        while i + run_len < n && run_len < 128 && row[i + run_len] == row[i] {
            run_len += 1;
        }
        if run_len >= 3 {
            let header = (1i32 - (run_len as i32)) as i8;
            out.push(header as u8);
            out.push(row[i]);
            i += run_len;
        } else {
            let lit_start = i;
            let mut lit_len = 0;
            while i + lit_len < n && lit_len < 128 {
                let mut next_run = 1;
                while i + lit_len + next_run < n
                    && next_run < 3
                    && row[i + lit_len + next_run] == row[i + lit_len]
                {
                    next_run += 1;
                }
                if next_run >= 3 && lit_len > 0 {
                    break;
                }
                lit_len += 1;
            }
            out.push((lit_len - 1) as u8);
            out.extend_from_slice(&row[lit_start..lit_start + lit_len]);
            i += lit_len;
        }
    }
    out
}

/// Encodes one channel plane into PSD Channel Image Data bytes (including 2-byte compression header).
fn encode_channel_plane(plane: &[u8], width: usize, height: usize) -> Vec<u8> {
    if width == 0 || height == 0 {
        // PSD spec: even 0x0 layers MUST include the 2-byte Raw compression header (0u16).
        return vec![0u8, 0u8];
    }

    let mut row_counts = Vec::with_capacity(height);
    let mut rle_payload = Vec::with_capacity(plane.len() / 2 + 16);
    let mut rle_ok = true;
    for y in 0..height {
        let row = &plane[y * width..(y + 1) * width];
        let encoded = encode_packbits_row(row);
        if encoded.len() > u16::MAX as usize {
            rle_ok = false;
            break;
        }
        row_counts.push(encoded.len() as u16);
        rle_payload.extend_from_slice(&encoded);
    }

    if rle_ok && (2 + height * 2 + rle_payload.len()) <= (2 + plane.len()) {
        let mut out = Vec::with_capacity(2 + height * 2 + rle_payload.len());
        push_u16_be(&mut out, 1); // PackBits RLE
        for count in row_counts {
            push_u16_be(&mut out, count);
        }
        out.extend_from_slice(&rle_payload);
        out
    } else {
        let mut out = Vec::with_capacity(2 + plane.len());
        push_u16_be(&mut out, 0); // Raw
        out.extend_from_slice(plane);
        out
    }
}

fn flatten_nodes_bottom_to_top(nodes_top_to_bottom: &[PsdNode], out: &mut Vec<FlatRecord>) {
    // Emit in reverse (bottom-to-top) as required by PSD Layer Info.
    for node in nodes_top_to_bottom.iter().rev() {
        match node {
            PsdNode::PixelLayer {
                name,
                top,
                left,
                image,
                mask,
                visible,
                opacity,
            } => {
                let (w, h) = image.dimensions();
                let w_us = w as usize;
                let h_us = h as usize;
                let count = w_us * h_us;
                let mut a_plane = Vec::with_capacity(count);
                let mut r_plane = Vec::with_capacity(count);
                let mut g_plane = Vec::with_capacity(count);
                let mut b_plane = Vec::with_capacity(count);
                for px in image.pixels() {
                    r_plane.push(px.0[0]);
                    g_plane.push(px.0[1]);
                    b_plane.push(px.0[2]);
                    a_plane.push(px.0[3]);
                }
                let mut channels = vec![
                    (-1i16, encode_channel_plane(&a_plane, w_us, h_us)),
                    (0i16, encode_channel_plane(&r_plane, w_us, h_us)),
                    (1i16, encode_channel_plane(&g_plane, w_us, h_us)),
                    (2i16, encode_channel_plane(&b_plane, w_us, h_us)),
                ];
                if let Some(m) = mask {
                    channels.push((
                        -2i16,
                        encode_channel_plane(&m.data, m.width(), m.height()),
                    ));
                }
                out.push(FlatRecord {
                    name: name.clone(),
                    top: *top,
                    left: *left,
                    bottom: *top + (h as i32),
                    right: *left + (w as i32),
                    blend_mode: *b"norm",
                    opacity: *opacity,
                    visible: *visible,
                    lsct: None,
                    mask: mask.clone(),
                    channels,
                });
            }
            PsdNode::Group {
                name,
                children,
                mask,
                visible,
                opacity,
            } => {
                // 1. Bottom marker: bounding section divider `</Layer group>`
                out.push(FlatRecord {
                    name: "</Layer group>".to_string(),
                    top: 0,
                    left: 0,
                    bottom: 0,
                    right: 0,
                    blend_mode: *b"norm",
                    opacity: 255,
                    visible: true,
                    lsct: Some(LsctKind::BoundingDivider),
                    mask: None,
                    channels: vec![
                        (-1i16, vec![0, 0]),
                        (0i16, vec![0, 0]),
                        (1i16, vec![0, 0]),
                        (2i16, vec![0, 0]),
                    ],
                });

                // 2. Group children (bottom-to-top)
                flatten_nodes_bottom_to_top(children, out);

                // 3. Top marker: open group header (`blend_mode = "norm"`, optional group layer mask)
                let mut channels = vec![
                    (-1i16, vec![0, 0]),
                    (0i16, vec![0, 0]),
                    (1i16, vec![0, 0]),
                    (2i16, vec![0, 0]),
                ];
                if let Some(m) = mask {
                    channels.push((
                        -2i16,
                        encode_channel_plane(&m.data, m.width(), m.height()),
                    ));
                }
                out.push(FlatRecord {
                    name: name.clone(),
                    top: 0,
                    left: 0,
                    bottom: 0,
                    right: 0,
                    blend_mode: *b"norm",
                    opacity: *opacity,
                    visible: *visible,
                    lsct: Some(LsctKind::OpenFolder),
                    mask: mask.clone(),
                    channels,
                });
            }
        }
    }
}

fn encode_pascal_name_padded4(name: &str) -> Vec<u8> {
    let ascii: Vec<u8> = name
        .bytes()
        .map(|b| if b >= 0x20 && b <= 0x7e { b } else { b'_' })
        .take(255)
        .collect();
    let mut out = Vec::with_capacity(ascii.len() + 4);
    out.push(ascii.len() as u8);
    out.extend_from_slice(&ascii);
    while out.len() % 4 != 0 {
        out.push(0);
    }
    out
}

fn append_luni_block(extra: &mut Vec<u8>, name: &str) {
    let utf16: Vec<u16> = name.encode_utf16().collect();
    let mut data = Vec::with_capacity(4 + utf16.len() * 2 + 2);
    push_u32_be(&mut data, utf16.len() as u32);
    for unit in utf16 {
        push_u16_be(&mut data, unit);
    }
    // Pad block data length to multiple of 4 for widest PSD parser compatibility
    while data.len() % 4 != 0 {
        data.push(0);
    }
    extra.extend_from_slice(b"8BIM");
    extra.extend_from_slice(b"luni");
    push_u32_be(extra, data.len() as u32);
    extra.extend_from_slice(&data);
}

fn append_lsct_block(extra: &mut Vec<u8>, kind: LsctKind) {
    extra.extend_from_slice(b"8BIM");
    extra.extend_from_slice(b"lsct");
    match kind {
        LsctKind::BoundingDivider => {
            push_u32_be(extra, 4);
            push_u32_be(extra, 3); // Bounding section divider (hidden)
        }
        LsctKind::OpenFolder => {
            push_u32_be(extra, 12);
            push_u32_be(extra, 1); // Open folder
            extra.extend_from_slice(b"8BIM");
            extra.extend_from_slice(b"norm"); // Normal blend mode (supports group layer masks)
        }
    }
}

/// Writes a standard 8-bit RGB `.psd` binary matching ADR-002 / ADR-008.
///
/// `nodes_top_to_bottom` lists visual top-to-bottom layers/groups (`Texts`, `Balloons`,
/// `SFX_and_Figures`, `Panel_Frames`, `Panels`, `Paper`).
pub fn write_psd_bytes(
    width: u32,
    height: u32,
    dpi: u32,
    nodes_top_to_bottom: &[PsdNode],
    merged_composite: &RgbaImage,
) -> Result<Vec<u8>, String> {
    if width == 0 || height == 0 {
        return Err("PSD dimensions must be > 0".to_string());
    }
    if merged_composite.dimensions() != (width, height) {
        return Err(format!(
            "Merged composite size {:?} does not match PSD {}x{}",
            merged_composite.dimensions(),
            width,
            height
        ));
    }

    let mut flat = Vec::new();
    flatten_nodes_bottom_to_top(nodes_top_to_bottom, &mut flat);
    if flat.len() > i16::MAX as usize {
        return Err("Too many PSD layers".to_string());
    }

    let mut psd = Vec::with_capacity(64 * 1024);

    // --- 1. File Header Section (26 bytes) ---
    psd.extend_from_slice(b"8BPS");
    push_u16_be(&mut psd, 1); // Version 1 (standard PSD)
    psd.extend_from_slice(&[0u8; 6]); // Reserved
    push_u16_be(&mut psd, 3); // 3 channels (RGB)
    push_u32_be(&mut psd, height);
    push_u32_be(&mut psd, width);
    push_u16_be(&mut psd, 8); // 8 bits per channel
    push_u16_be(&mut psd, 3); // Color mode: RGB

    // --- 2. Color Mode Data Section ---
    push_u32_be(&mut psd, 0);

    // --- 3. Image Resources Section (`0x03ED` ResolutionInfo for 350 / 600 DPI) ---
    let mut resources = Vec::new();
    resources.extend_from_slice(b"8BIM");
    push_u16_be(&mut resources, 0x03ED); // ResolutionInfo
    resources.extend_from_slice(&[0u8, 0u8]); // Empty Pascal name padded to even
    push_u32_be(&mut resources, 16);
    let fixed_dpi = dpi.clamp(72, 2400) << 16;
    push_u32_be(&mut resources, fixed_dpi); // hRes (16.16 fixed point)
    push_u16_be(&mut resources, 1); // hResUnit = pixels per inch
    push_u16_be(&mut resources, 2); // widthUnit = cm
    push_u32_be(&mut resources, fixed_dpi); // vRes
    push_u16_be(&mut resources, 1); // vResUnit = pixels per inch
    push_u16_be(&mut resources, 2); // heightUnit = cm
    push_u32_be(&mut psd, resources.len() as u32);
    psd.extend_from_slice(&resources);

    // --- 4. Layer and Mask Information Section ---
    let mut layer_info = Vec::new();
    push_i16_be(&mut layer_info, flat.len() as i16);

    // 4a. Layer Records
    for rec in &flat {
        push_i32_be(&mut layer_info, rec.top);
        push_i32_be(&mut layer_info, rec.left);
        push_i32_be(&mut layer_info, rec.bottom);
        push_i32_be(&mut layer_info, rec.right);
        push_u16_be(&mut layer_info, rec.channels.len() as u16);
        for (ch_id, ch_bytes) in &rec.channels {
            push_i16_be(&mut layer_info, *ch_id);
            push_u32_be(&mut layer_info, ch_bytes.len() as u32);
        }
        layer_info.extend_from_slice(b"8BIM");
        layer_info.extend_from_slice(&rec.blend_mode);
        layer_info.push(rec.opacity);
        layer_info.push(0); // clipping = base
        let flags = if rec.visible { 0u8 } else { 0x02u8 };
        layer_info.push(flags);
        layer_info.push(0); // filler

        // Extra Data Field
        let mut extra = Vec::new();
        // 1) Layer Mask Data
        if let Some(m) = &rec.mask {
            push_u32_be(&mut extra, 20);
            push_i32_be(&mut extra, m.top);
            push_i32_be(&mut extra, m.left);
            push_i32_be(&mut extra, m.bottom);
            push_i32_be(&mut extra, m.right);
            extra.push(m.default_color);
            extra.push(0); // flags (relative=false, disabled=false, invert=false)
            push_u16_be(&mut extra, 0); // padding
        } else {
            push_u32_be(&mut extra, 0);
        }
        // 2) Layer Blending Ranges Data
        push_u32_be(&mut extra, 0);
        // 3) Pascal Layer Name (padded to multiple of 4)
        extra.extend_from_slice(&encode_pascal_name_padded4(&rec.name));
        // 4) Additional Layer Information blocks
        append_luni_block(&mut extra, &rec.name);
        if let Some(lsct) = rec.lsct {
            append_lsct_block(&mut extra, lsct);
        }

        push_u32_be(&mut layer_info, extra.len() as u32);
        layer_info.extend_from_slice(&extra);
    }

    // 4b. Channel Image Data
    for rec in &flat {
        for (_ch_id, ch_bytes) in &rec.channels {
            layer_info.extend_from_slice(ch_bytes);
        }
    }

    // Pad Layer Info length to an even byte boundary
    if layer_info.len() % 2 != 0 {
        layer_info.push(0);
    }

    let mut layer_and_mask = Vec::with_capacity(4 + layer_info.len() + 4);
    push_u32_be(&mut layer_and_mask, layer_info.len() as u32);
    layer_and_mask.extend_from_slice(&layer_info);
    // Global Layer Mask Info (empty)
    push_u32_be(&mut layer_and_mask, 0);
    if layer_and_mask.len() % 2 != 0 {
        layer_and_mask.push(0);
    }

    push_u32_be(&mut psd, layer_and_mask.len() as u32);
    psd.extend_from_slice(&layer_and_mask);

    // --- 5. Image Data Section (Merged RGB Composite, Maximize Compatibility) ---
    let w_us = width as usize;
    let h_us = height as usize;
    let total = w_us * h_us;
    let mut r_comp = Vec::with_capacity(total);
    let mut g_comp = Vec::with_capacity(total);
    let mut b_comp = Vec::with_capacity(total);
    for px in merged_composite.pixels() {
        // Composite over white if alpha < 255
        let a = px.0[3] as u16;
        let inv = 255 - a;
        r_comp.push((((px.0[0] as u16) * a + 255 * inv + 127) / 255) as u8);
        g_comp.push((((px.0[1] as u16) * a + 255 * inv + 127) / 255) as u8);
        b_comp.push((((px.0[2] as u16) * a + 255 * inv + 127) / 255) as u8);
    }

    // Write PackBits RLE across all 3 planes if all scanlines fit u16 length, otherwise Raw.
    let mut all_row_counts = Vec::with_capacity(3 * h_us);
    let mut all_rle_rows = Vec::with_capacity(total);
    let mut use_rle = true;
    for plane in [&r_comp, &g_comp, &b_comp] {
        for y in 0..h_us {
            let encoded = encode_packbits_row(&plane[y * w_us..(y + 1) * w_us]);
            if encoded.len() > u16::MAX as usize {
                use_rle = false;
                break;
            }
            all_row_counts.push(encoded.len() as u16);
            all_rle_rows.extend_from_slice(&encoded);
        }
        if !use_rle {
            break;
        }
    }

    if use_rle {
        push_u16_be(&mut psd, 1); // RLE
        for count in all_row_counts {
            push_u16_be(&mut psd, count);
        }
        psd.extend_from_slice(&all_rle_rows);
    } else {
        push_u16_be(&mut psd, 0); // Raw
        psd.extend_from_slice(&r_comp);
        psd.extend_from_slice(&g_comp);
        psd.extend_from_slice(&b_comp);
    }

    Ok(psd)
}
