use glam::{DVec3, Vec3};
use image::{DynamicImage, GrayImage, Rgb32FImage, RgbImage, RgbaImage};
use mint::Point3 as MintPoint3;
use nalgebra::Point3 as NaPoint3;
use ndarray::{Array2, Array3, Array4, ShapeBuilder};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let no_break = args.iter().any(|a| a == "--no-break");
    let steps: usize = args
        .windows(2)
        .find(|w| w[0] == "--steps")
        .and_then(|w| w[1].parse::<usize>().ok())
        .map(|s| s.max(1))
        .unwrap_or(if no_break { 1 } else { 3 });

    let w: u32 = 32;
    let h: u32 = 24;
    let mut checksum: usize = 0;

    for step in 0..steps {
        let phase = step as f32 * 0.6;

        // 1. Real `image` crate buffers (RgbImage, RgbaImage, GrayImage, Rgb32FImage, DynamicImage)
        let mut rgb_raw = Vec::with_capacity((w * h * 3) as usize);
        let mut rgba_raw = Vec::with_capacity((w * h * 4) as usize);
        let mut gray_raw = Vec::with_capacity((w * h) as usize);
        for y in 0..h {
            for x in 0..w {
                let r = ((x * 255) / (w - 1)) as u8;
                let g = ((y * 255) / (h - 1)) as u8;
                let b = if ((x / 4) + (y / 4) + step as u32) % 2 == 0 {
                    220
                } else {
                    40
                };
                let a = if x > w / 4 && x < (w * 3) / 4 && y > h / 4 && y < (h * 3) / 4 {
                    255
                } else {
                    150
                };
                let gray = ((r as u32 * 3 + g as u32 * 6 + b as u32) / 10) as u8;
                rgb_raw.extend_from_slice(&[r, g, b]);
                rgba_raw.extend_from_slice(&[r, g, b, a]);
                gray_raw.push(gray);
            }
        }

        let rgb_img = RgbImage::from_raw(w, h, rgb_raw.clone()).expect("valid rgb image");
        let rgba_img = RgbaImage::from_raw(w, h, rgba_raw).expect("valid rgba image");
        let gray_img = GrayImage::from_raw(w, h, gray_raw).expect("valid gray image");

        let fw: u32 = 16;
        let fh: u32 = 16;
        let mut rgb32f_raw = Vec::with_capacity((fw * fh * 3) as usize);
        for y in 0..fh {
            for x in 0..fw {
                let fx = x as f32 / (fw - 1) as f32;
                let fy = y as f32 / (fh - 1) as f32;
                rgb32f_raw.extend_from_slice(&[fx, fy, ((fx * fy).sqrt() + phase * 0.1).sin().abs()]);
            }
        }
        let rgb32f_img = Rgb32FImage::from_raw(fw, fh, rgb32f_raw).expect("valid rgb32f image");
        let dyn_img = DynamicImage::ImageRgb8(RgbImage::from_raw(w, h, rgb_raw).expect("valid dyn rgb"));

        // 2. Real `ndarray` crate arrays (C-order 2D, F-order 2D, HWC 3D, NCHW 4D)
        let nh = 24usize;
        let nw = 32usize;
        let mut c_vec = Vec::with_capacity(nh * nw);
        for y in 0..nh {
            for x in 0..nw {
                let fx = x as f32 / (nw - 1) as f32;
                let fy = y as f32 / (nh - 1) as f32;
                c_vec.push((fx * 6.0 + phase).sin() * (fy * 5.0).cos() * 0.5 + 0.5);
            }
        }
        let mut f_vec = Vec::with_capacity(nh * nw);
        for x in 0..nw {
            for y in 0..nh {
                let fx = x as f32 / (nw - 1) as f32;
                let fy = y as f32 / (nh - 1) as f32;
                f_vec.push((fx * 6.0 + phase).sin() * (fy * 5.0).cos() * 0.5 + 0.5);
            }
        }
        let c_array: Array2<f32> = Array2::from_shape_vec((nh, nw), c_vec).expect("valid c_array");
        let f_array: Array2<f32> = Array2::from_shape_vec((nh, nw).f(), f_vec).expect("valid f_array");

        let mut hwc_vec = Vec::with_capacity(16 * 24 * 3);
        for y in 0..16usize {
            for x in 0..24usize {
                hwc_vec.push((x * 10) as u8);
                hwc_vec.push((y * 16) as u8);
                hwc_vec.push(((x ^ y ^ step) * 8) as u8);
            }
        }
        let hwc_rgb_nd: Array3<u8> = Array3::from_shape_vec((16, 24, 3), hwc_vec).expect("valid hwc_rgb_nd");

        let mut nchw_vec = Vec::with_capacity(2 * 3 * 8 * 8);
        for n in 0..2usize {
            for c in 0..3usize {
                for y in 0..8usize {
                    for x in 0..8usize {
                        let base = ((x * 20 + y * 14 + step * 16) % 256) as f32 / 255.0;
                        let val = if n == 0 {
                            if c == 0 { base } else if c == 1 { 1.0 - base } else { 0.3 + 0.5 * base }
                        } else if c == 2 {
                            base
                        } else if c == 0 {
                            0.8 - 0.5 * base
                        } else {
                            ((x + y) % 2) as f32
                        };
                        nchw_vec.push(val);
                    }
                }
            }
        }
        let nchw_nd: Array4<f32> = Array4::from_shape_vec((2, 3, 8, 8), nchw_vec).expect("valid nchw_nd");

        // 3. Real 3D point cloud crates: `[f32; 3]`, `[f64; 3]`, `glam`, `nalgebra`, `mint`
        let n_pts = 64usize;
        let mut cloud_f32: Vec<[f32; 3]> = Vec::with_capacity(n_pts);
        let mut cloud_f64: Vec<[f64; 3]> = Vec::with_capacity(n_pts);
        let mut cloud_glam_f32: Vec<Vec3> = Vec::with_capacity(n_pts);
        let mut cloud_glam_f64: Vec<DVec3> = Vec::with_capacity(n_pts);
        let mut cloud_nalgebra_f32: Vec<NaPoint3<f32>> = Vec::with_capacity(n_pts);
        let mut cloud_nalgebra_f64: Vec<NaPoint3<f64>> = Vec::with_capacity(n_pts);
        let mut cloud_mint_f32: Vec<MintPoint3<f32>> = Vec::with_capacity(n_pts);
        for i in 0..n_pts {
            let u = i as f32 / (n_pts - 1) as f32;
            let a = u * 6.0 * std::f32::consts::PI + phase;
            let r = 0.8 + 0.6 * u;
            let x = r * a.cos();
            let y = r * a.sin();
            let z = u * 2.0 - 1.0;
            cloud_f32.push([x, y, z]);
            cloud_f64.push([x as f64, y as f64, z as f64]);
            cloud_glam_f32.push(Vec3::new(x + 0.5, y, z));
            cloud_glam_f64.push(DVec3::new(x as f64 + 0.5, y as f64, z as f64));
            cloud_nalgebra_f32.push(NaPoint3::new(x - 0.5, y, z));
            cloud_nalgebra_f64.push(NaPoint3::new(x as f64 - 0.5, y as f64, z as f64));
            cloud_mint_f32.push(MintPoint3 { x, y: y + 0.5, z });
        }

        // 4. Raw f32 pointer buffer for `@mem(raw_f32_ptr, f32, 1, 32, 24)`
        let mut raw_f32_buf = vec![0.0_f32; (w * h) as usize];
        for y in 0..h {
            for x in 0..w {
                let dx = x as f32 - w as f32 * 0.5;
                let dy = y as f32 - h as f32 * 0.5;
                raw_f32_buf[(y * w + x) as usize] = ((dx * dx + dy * dy).sqrt() * 0.4 - phase).cos();
            }
        }
        let raw_f32_ptr: *const f32 = raw_f32_buf.as_ptr();

        let step_sum = rgb_img.width() as usize
            + rgba_img.width() as usize
            + gray_img.width() as usize
            + rgb32f_img.width() as usize
            + dyn_img.width() as usize
            + c_array.nrows()
            + f_array.nrows()
            + hwc_rgb_nd.dim().0
            + nchw_nd.dim().0
            + cloud_f32.len()
            + cloud_f64.len()
            + cloud_glam_f32.len()
            + cloud_glam_f64.len()
            + cloud_nalgebra_f32.len()
            + cloud_nalgebra_f64.len()
            + cloud_mint_f32.len()
            + (raw_f32_ptr as usize & 1);
        checksum += step_sum;

        println!("RUST_REAL_SAMPLE_READY step={} marker={}", step, step_sum); // BP_RUST_REAL_SAMPLE
    }

    assert!(checksum > 0);
}
