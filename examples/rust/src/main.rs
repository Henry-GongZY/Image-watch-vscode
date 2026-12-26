#![allow(dead_code, unused_variables, non_snake_case)]

// Zero-dependency ABI-exact replicas of Rust `image`, `ndarray`, `glam`, and
// `nalgebra` types so Image Watch Rust extraction works completely offline.

mod image {
    pub struct Rgb<T>(pub [T; 3]);
    pub struct Rgba<T>(pub [T; 4]);
    pub struct Luma<T>(pub [T; 1]);

    pub struct ImageBuffer<P, C> {
        pub width: u32,
        pub height: u32,
        pub data: C,
        pub _phantom: core::marker::PhantomData<P>,
    }

    pub enum DynamicImage {
        ImageLuma8(ImageBuffer<Luma<u8>, Vec<u8>>),
        ImageRgb8(ImageBuffer<Rgb<u8>, Vec<u8>>),
        ImageRgba8(ImageBuffer<Rgba<u8>, Vec<u8>>),
        ImageRgb32F(ImageBuffer<Rgb<f32>, Vec<f32>>),
    }
}

mod ndarray {
    pub mod data_repr {
        pub struct OwnedRepr<T>(pub Vec<T>);
    }

    pub trait RawData {
        type Elem;
    }

    impl<T> RawData for data_repr::OwnedRepr<T> {
        type Elem = T;
    }

    #[repr(C)]
    pub struct Ix2 {
        pub ix: [usize; 2],
    }

    #[repr(C)]
    pub struct Ix3 {
        pub ix: [usize; 3],
    }

    pub struct ArrayBase<S: RawData, D> {
        pub data: S,
        pub ptr: *mut S::Elem,
        pub dim: D,
        pub strides: D,
    }
}

mod glam {
    #[repr(C)]
    pub struct Vec3 {
        pub x: f32,
        pub y: f32,
        pub z: f32,
    }
}

mod nalgebra {
    #[repr(C)]
    pub struct Point3<T> {
        pub x: T,
        pub y: T,
        pub z: T,
    }
}

fn main() {
    let no_break = std::env::args().any(|arg| arg == "--no-break");
    let w: u32 = 32;
    let h: u32 = 24;

    // 1. image::ImageBuffer variants
    let mut rgb_data = Vec::with_capacity((w * h * 3) as usize);
    let mut rgba_data = Vec::with_capacity((w * h * 4) as usize);
    let mut gray_data = Vec::with_capacity((w * h) as usize);
    for y in 0..h {
        for x in 0..w {
            let r = (x * 255 / (w - 1)) as u8;
            let g = (y * 255 / (h - 1)) as u8;
            let b = if ((x / 4) + (y / 4)) % 2 == 0 { 220 } else { 40 };
            let a = if x > w / 4 && x < (w * 3) / 4 && y > h / 4 && y < (h * 3) / 4 {
                255
            } else {
                140
            };
            let gray = ((r as u32 * 3 + g as u32 * 6 + b as u32) / 10) as u8;
            rgb_data.extend_from_slice(&[r, g, b]);
            rgba_data.extend_from_slice(&[r, g, b, a]);
            gray_data.push(gray);
        }
    }

    let rgb_img: image::ImageBuffer<image::Rgb<u8>, Vec<u8>> = image::ImageBuffer {
        width: w,
        height: h,
        data: rgb_data.clone(),
        _phantom: core::marker::PhantomData,
    };

    let rgba_img: image::ImageBuffer<image::Rgba<u8>, Vec<u8>> = image::ImageBuffer {
        width: w,
        height: h,
        data: rgba_data,
        _phantom: core::marker::PhantomData,
    };

    let gray_img: image::ImageBuffer<image::Luma<u8>, Vec<u8>> = image::ImageBuffer {
        width: w,
        height: h,
        data: gray_data,
        _phantom: core::marker::PhantomData,
    };

    let fw: u32 = 16;
    let fh: u32 = 16;
    let mut rgb32f_data = Vec::with_capacity((fw * fh * 3) as usize);
    for y in 0..fh {
        for x in 0..fw {
            let fx = x as f32 / (fw - 1) as f32;
            let fy = y as f32 / (fh - 1) as f32;
            rgb32f_data.extend_from_slice(&[fx, fy, (fx * fy).sqrt()]);
        }
    }
    let rgb32f_img: image::ImageBuffer<image::Rgb<f32>, Vec<f32>> = image::ImageBuffer {
        width: fw,
        height: fh,
        data: rgb32f_data,
        _phantom: core::marker::PhantomData,
    };

    // 2. image::DynamicImage enum (ImageRgb8 variant)
    let dyn_img = image::DynamicImage::ImageRgb8(image::ImageBuffer {
        width: w,
        height: h,
        data: rgb_data,
        _phantom: core::marker::PhantomData,
    });

    // 3. ndarray::ArrayBase (C-order 2D f32, F-order 2D f32, and HWC 3D u8)
    let nh: usize = 24;
    let nw: usize = 32;
    let mut c_vec = vec![0.0_f32; nh * nw];
    let mut f_vec = vec![0.0_f32; nh * nw];
    for y in 0..nh {
        for x in 0..nw {
            let fx = x as f32 / (nw - 1) as f32;
            let fy = y as f32 / (nh - 1) as f32;
            let v = (fx * 6.0).sin() * (fy * 5.0).cos() * 0.5 + 0.5;
            c_vec[y * nw + x] = v;
            f_vec[x * nh + y] = v;
        }
    }
    let c_ptr = c_vec.as_mut_ptr();
    let c_array: ndarray::ArrayBase<ndarray::data_repr::OwnedRepr<f32>, ndarray::Ix2> =
        ndarray::ArrayBase {
            data: ndarray::data_repr::OwnedRepr(c_vec),
            ptr: c_ptr,
            dim: ndarray::Ix2 { ix: [nh, nw] },
            strides: ndarray::Ix2 { ix: [nw, 1] },
        };

    let f_ptr = f_vec.as_mut_ptr();
    let f_array: ndarray::ArrayBase<ndarray::data_repr::OwnedRepr<f32>, ndarray::Ix2> =
        ndarray::ArrayBase {
            data: ndarray::data_repr::OwnedRepr(f_vec),
            ptr: f_ptr,
            dim: ndarray::Ix2 { ix: [nh, nw] },
            strides: ndarray::Ix2 { ix: [1, nh] },
        };

    let h3: usize = 16;
    let w3: usize = 24;
    let mut hwc_vec = Vec::with_capacity(h3 * w3 * 3);
    for y in 0..h3 {
        for x in 0..w3 {
            hwc_vec.push((x * 10) as u8);
            hwc_vec.push((y * 16) as u8);
            hwc_vec.push(((x ^ y) * 8) as u8);
        }
    }
    let hwc_ptr = hwc_vec.as_mut_ptr();
    let hwc_rgb_nd: ndarray::ArrayBase<ndarray::data_repr::OwnedRepr<u8>, ndarray::Ix3> =
        ndarray::ArrayBase {
            data: ndarray::data_repr::OwnedRepr(hwc_vec),
            ptr: hwc_ptr,
            dim: ndarray::Ix3 { ix: [h3, w3, 3] },
            strides: ndarray::Ix3 { ix: [w3 * 3, 3, 1] },
        };

    // 4. Rust 3D point clouds: Vec<[f32; 3]>, Vec<[f64; 3]>, glam::Vec3, nalgebra::Point3<f32>
    let mut cloud_f32: Vec<[f32; 3]> = Vec::new();
    let mut cloud_f64: Vec<[f64; 3]> = Vec::new();
    let mut cloud_glam: Vec<glam::Vec3> = Vec::new();
    let mut cloud_nalgebra: Vec<nalgebra::Point3<f32>> = Vec::new();
    for i in 0..64 {
        let u = i as f32 / 63.0;
        let angle = u * 6.0 * core::f32::consts::PI;
        let r = 0.8 + 0.6 * u;
        let x = r * angle.cos();
        let y = r * angle.sin();
        let z = u * 2.0 - 1.0;
        cloud_f32.push([x, y, z]);
        cloud_f64.push([x as f64, y as f64, z as f64]);
        cloud_glam.push(glam::Vec3 { x: x + 0.5, y, z });
        cloud_nalgebra.push(nalgebra::Point3 { x: x - 0.5, y, z });
    }

    // 5. Raw pointer buffer for @mem(raw_f32_ptr, f32, 1, 32, 24)
    let mut raw_f32_buf = vec![0.0_f32; (w * h) as usize];
    for y in 0..h {
        for x in 0..w {
            let dx = x as f32 - (w as f32 * 0.5);
            let dy = y as f32 - (h as f32 * 0.5);
            raw_f32_buf[(y * w + x) as usize] = ((dx * dx + dy * dy).sqrt() * 0.4).cos();
        }
    }
    let raw_f32_ptr: *const f32 = raw_f32_buf.as_ptr();

    if !no_break {
        println!("=== Image Watch Rust Sample ===");
        println!("Try Watch expression: @mem(raw_f32_ptr, f32, 1, 32, 24)");
    }

    let _marker = rgb_img.width as usize
        + rgba_img.width as usize
        + gray_img.width as usize
        + rgb32f_img.width as usize
        + match &dyn_img {
            image::DynamicImage::ImageRgb8(inner) => inner.width as usize,
            _ => 0,
        }
        + c_array.dim.ix[0]
        + f_array.dim.ix[0]
        + hwc_rgb_nd.dim.ix[0]
        + cloud_f32.len()
        + cloud_f64.len()
        + cloud_glam.len()
        + cloud_nalgebra.len()
        + (raw_f32_ptr as usize & 1);
    println!("RUST_SAMPLE_READY {}", _marker); // BP_RUST_SAMPLE
}
