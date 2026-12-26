#!/usr/bin/env python3
"""Generate compact, zero-dependency sample files for Image Watch.

Outputs 18 deterministic fixtures into the same directory:
  - .npy (6): rgb u8, depth u16, signed i16, float32 w/ NaN/Inf, optical flow 2ch, labels i32
  - .pfm (2): grayscale LE (Pf), color HDR BE (PF)
  - .pgm/.ppm (2): 16-bit BE PGM (P5), 8-bit PPM (P6)
  - .tiff (2): uncompressed float32 LE, uncompressed uint16 BE
  - .ply (2): ASCII helix (XYZ+RGB), binary LE torus (XYZ+RGB+intensity)
  - .pcd (3): ASCII cube (XYZ+RGB), binary sphere (XYZ+intensity), LZF binary_compressed spiral
  - .png (1): RGBA checkerboard + gradient

Uses only the Python 3 standard library.
"""

from __future__ import annotations

import math
import os
import struct
import zlib

OUT_DIR = os.path.dirname(os.path.abspath(__file__))


def _write(name: str, data: bytes) -> None:
    path = os.path.join(OUT_DIR, name)
    with open(path, "wb") as f:
        f.write(data)
    print(f"  wrote {name} ({len(data)} bytes)")


def _make_npy(descr: str, shape: tuple[int, ...], payload: bytes, fortran: bool = False) -> bytes:
    shape_str = "(" + ", ".join(str(d) for d in shape) + ("," if len(shape) == 1 else "") + ")"
    header = f"{{'descr': '{descr}', 'fortran_order': {fortran}, 'shape': {shape_str}, }}".encode("ascii")
    # Pad total prefix (10 + header_len) to a multiple of 64 bytes, ending with '\n'
    total = 10 + len(header) + 1
    pad = (64 - (total % 64)) % 64
    header_padded = header + (b" " * pad) + b"\n"
    return b"\x93NUMPY\x01\x00" + struct.pack("<H", len(header_padded)) + header_padded + payload


def _generate_npy() -> None:
    w, h = 48, 32

    # 1. RGB u8 gradient + checkerboard
    rgb = bytearray()
    for y in range(h):
        for x in range(w):
            r = x * 255 // (w - 1)
            g = y * 255 // (h - 1)
            b = 220 if ((x // 4 + y // 4) % 2 == 0) else 40
            rgb.extend((r, g, b))
    _write("sample_rgb_u8.npy", _make_npy("|u1", (h, w, 3), bytes(rgb)))

    # 2. Depth u16 radial ramp
    depth = bytearray()
    for y in range(h):
        for x in range(w):
            dx = (x - w * 0.5) / (w * 0.5)
            dy = (y - h * 0.5) / (h * 0.5)
            r = min(1.0, math.hypot(dx, dy))
            val = int(round((1.0 - r * 0.85) * 60000))
            depth.extend(struct.pack("<H", val))
    _write("sample_depth_u16.npy", _make_npy("<u2", (h, w), bytes(depth)))

    # 3. Signed int16 wave
    s16 = bytearray()
    for y in range(h):
        for x in range(w):
            val = int(round(math.sin(x * 0.35) * math.cos(y * 0.45) * 15000))
            s16.extend(struct.pack("<h", val))
    _write("sample_signed_i16.npy", _make_npy("<i2", (h, w), bytes(s16)))

    # 4. Float32 with explicit NaN / +Inf / -Inf regions
    f32 = bytearray()
    for y in range(h):
        for x in range(w):
            if 4 <= y < 8 and 4 <= x < 8:
                val = float("nan")
            elif 4 <= y < 8 and 10 <= x < 14:
                val = float("inf")
            elif 4 <= y < 8 and 16 <= x < 20:
                val = float("-inf")
            else:
                dx = x - w * 0.5
                dy = y - h * 0.5
                val = math.sin(math.hypot(dx, dy) * 0.45) * 10.0
            f32.extend(struct.pack("<f", val))
    _write("sample_float32_nan_inf.npy", _make_npy("<f4", (h, w), bytes(f32)))

    # 5. 2-channel optical flow (vortex field)
    flow = bytearray()
    for y in range(h):
        for x in range(w):
            dx = (x - w * 0.5) / (w * 0.5)
            dy = (y - h * 0.5) / (h * 0.5)
            u = -dy * 6.0
            v = dx * 6.0
            flow.extend(struct.pack("<ff", u, v))
    _write("sample_optical_flow_2ch.npy", _make_npy("<f4", (h, w, 2), bytes(flow)))

    # 6. int32 segmentation label map (classes 0..5)
    labels = bytearray()
    for y in range(h):
        for x in range(w):
            dx = x - w * 0.5
            dy = y - h * 0.5
            r = math.hypot(dx, dy)
            if r < 6:
                cls = 1
            elif r < 11:
                cls = 2
            elif x < 12 and y > 18:
                cls = 3
            elif x > 35 and y < 14:
                cls = 4
            elif y > 26:
                cls = 5
            else:
                cls = 0
            labels.extend(struct.pack("<i", cls))
    _write("sample_labels_i32.npy", _make_npy("<i4", (h, w), bytes(labels)))


def _generate_pfm() -> None:
    w, h = 48, 32
    # PFM stores rows bottom-to-top; negative scale = LE, positive scale = BE
    gray_body = bytearray()
    for y in range(h - 1, -1, -1):
        for x in range(w):
            dx = (x - w * 0.5) / (w * 0.5)
            dy = (y - h * 0.5) / (h * 0.5)
            val = math.exp(-(dx * dx + dy * dy) * 2.5) * 5.0
            gray_body.extend(struct.pack("<f", val))
    _write("sample_depth_gray.pfm", f"Pf\n{w} {h}\n-1.0\n".encode("ascii") + bytes(gray_body))

    color_body = bytearray()
    for y in range(h - 1, -1, -1):
        for x in range(w):
            fx = x / (w - 1)
            fy = y / (h - 1)
            r = 0.2 + 2.8 * (fx ** 2)
            g = 0.1 + 1.8 * math.sin(fy * math.pi)
            b = 0.3 + 2.2 * ((1.0 - fx) * fy)
            color_body.extend(struct.pack(">fff", r, g, b))
    _write("sample_color_hdr.pfm", f"PF\n{w} {h}\n1.0\n".encode("ascii") + bytes(color_body))


def _generate_pnm() -> None:
    w, h = 48, 32
    # P5 16-bit big-endian
    p5 = bytearray()
    for y in range(h):
        for x in range(w):
            val = int(round(((x / (w - 1)) * 0.6 + (y / (h - 1)) * 0.4) * 65535))
            p5.extend(struct.pack(">H", val))
    _write("sample_gray16.pgm", f"P5\n{w} {h}\n65535\n".encode("ascii") + bytes(p5))

    # P6 8-bit RGB
    p6 = bytearray()
    for y in range(h):
        for x in range(w):
            r = int(round(127.5 + 127.5 * math.sin(x * 0.25)))
            g = int(round(127.5 + 127.5 * math.cos(y * 0.3)))
            b = int(round((x + y) * 255 / (w + h - 2)))
            p6.extend((r, g, b))
    _write("sample_color8.ppm", f"P6\n{w} {h}\n255\n".encode("ascii") + bytes(p6))


def _make_tiff_gray(w: int, h: int, bits: int, sample_format: int, little_endian: bool, pixel_bytes: bytes) -> bytes:
    e = "<" if little_endian else ">"
    magic = b"II" if little_endian else b"MM"
    # Place IFD at offset 8; 11 entries * 12 bytes = 132 bytes; next IFD ptr = 4 bytes -> pixel data at offset 146
    ifd_offset = 8
    entry_count = 11
    pixel_offset = ifd_offset + 2 + entry_count * 12 + 4

    def entry_short(tag: int, val: int) -> bytes:
        packed_val = struct.pack(e + "H", val) + b"\x00\x00"
        return struct.pack(e + "HHI", tag, 3, 1) + packed_val

    def entry_long(tag: int, val: int) -> bytes:
        return struct.pack(e + "HHII", tag, 4, 1, val)

    entries = [
        entry_long(256, w),
        entry_long(257, h),
        entry_short(258, bits),
        entry_short(259, 1),          # Uncompressed
        entry_short(262, 1),          # BlackIsZero
        entry_long(273, pixel_offset),
        entry_short(277, 1),          # SamplesPerPixel
        entry_long(278, h),           # RowsPerStrip
        entry_long(279, len(pixel_bytes)),
        entry_short(284, 1),          # Chunky PlanarConfiguration
        entry_short(339, sample_format),
    ]
    header = magic + struct.pack(e + "HI", 42, ifd_offset)
    ifd = struct.pack(e + "H", entry_count) + b"".join(entries) + struct.pack(e + "I", 0)
    return header + ifd + pixel_bytes


def _generate_tiff() -> None:
    w, h = 48, 32
    f32_le = bytearray()
    u16_be = bytearray()
    for y in range(h):
        for x in range(w):
            fx = x / (w - 1)
            fy = y / (h - 1)
            fval = math.sin(fx * math.pi * 3.0) * math.sin(fy * math.pi * 2.0) * 2.5
            uval = int(round((fx * 0.5 + fy * 0.5) * 65535))
            f32_le.extend(struct.pack("<f", fval))
            u16_be.extend(struct.pack(">H", uval))
    _write("sample_float32_le.tiff", _make_tiff_gray(w, h, 32, 3, True, bytes(f32_le)))
    _write("sample_uint16_be.tiff", _make_tiff_gray(w, h, 16, 1, False, bytes(u16_be)))


def _compress_lzf(src: bytes) -> bytes:
    """Minimal LZF compressor compatible with decompressLzf in pointCloudLoader.ts."""
    out = bytearray()
    lit = bytearray()
    n = len(src)
    i = 0

    def flush_lit() -> None:
        nonlocal lit
        pos = 0
        while pos < len(lit):
            chunk = lit[pos : pos + 32]
            out.append(len(chunk) - 1)
            out.extend(chunk)
            pos += len(chunk)
        lit = bytearray()

    last_pos: dict[bytes, int] = {}
    while i < n:
        if i + 3 <= n:
            key = src[i : i + 3]
            ref = last_pos.get(key)
            last_pos[key] = i
            if ref is not None and 0 < (i - ref) <= 8192:
                max_len = min(264, n - i)
                match_len = 3
                while match_len < max_len and src[ref + match_len] == src[i + match_len]:
                    match_len += 1
                flush_lit()
                dist = i - ref - 1
                code = match_len - 2
                if code < 7:
                    out.append((code << 5) | (dist >> 8))
                else:
                    out.append((7 << 5) | (dist >> 8))
                    out.append(code - 7)
                out.append(dist & 0xFF)
                for k in range(1, match_len):
                    if i + k + 3 <= n:
                        last_pos[src[i + k : i + k + 3]] = i + k
                i += match_len
                continue
        lit.append(src[i])
        if len(lit) == 32:
            flush_lit()
        i += 1
    flush_lit()
    return bytes(out)


def _generate_ply() -> None:
    # 1. ASCII helix XYZ + RGB
    n_helix = 160
    lines = [
        "ply",
        "format ascii 1.0",
        f"element vertex {n_helix}",
        "property float x",
        "property float y",
        "property float z",
        "property uchar red",
        "property uchar green",
        "property uchar blue",
        "end_header",
    ]
    for i in range(n_helix):
        u = i / (n_helix - 1)
        a = u * 8.0 * math.pi
        r = 1.0 + 0.4 * u
        x = r * math.cos(a)
        y = r * math.sin(a)
        z = u * 3.0 - 1.5
        red = int(round(u * 255))
        green = int(round((1.0 - u) * 255))
        blue = int(round(128 + 127 * math.sin(a)))
        lines.append(f"{x:.5f} {y:.5f} {z:.5f} {red} {green} {blue}")
    _write("sample_helix_ascii.ply", ("\n".join(lines) + "\n").encode("ascii"))

    # 2. Binary LE torus XYZ + RGB + intensity
    n_u, n_v = 20, 12
    n_torus = n_u * n_v
    header = "\n".join([
        "ply",
        "format binary_little_endian 1.0",
        f"element vertex {n_torus}",
        "property float x",
        "property float y",
        "property float z",
        "property uchar red",
        "property uchar green",
        "property uchar blue",
        "property float intensity",
        "end_header",
    ]) + "\n"
    body = bytearray()
    big_r, small_r = 1.5, 0.5
    for iu in range(n_u):
        u = iu * (2.0 * math.pi / n_u)
        for iv in range(n_v):
            v = iv * (2.0 * math.pi / n_v)
            x = (big_r + small_r * math.cos(v)) * math.cos(u)
            y = (big_r + small_r * math.cos(v)) * math.sin(u)
            z = small_r * math.sin(v)
            red = int(round(127.5 + 127.5 * math.cos(u)))
            green = int(round(127.5 + 127.5 * math.sin(v)))
            blue = int(round(127.5 + 127.5 * math.sin(u)))
            intensity = 0.5 + 0.5 * math.cos(v)
            body.extend(struct.pack("<fffBBBf", x, y, z, red, green, blue, intensity))
    _write("sample_torus_bin_le.ply", header.encode("ascii") + bytes(body))


def _generate_pcd() -> None:
    # 1. ASCII cube (5x5x5 = 125 points, XYZ + packed uint32 RGB)
    side = 5
    n_cube = side ** 3
    lines = [
        "# .PCD v0.7 - Point Cloud Data file format",
        "VERSION 0.7",
        "FIELDS x y z rgb",
        "SIZE 4 4 4 4",
        "TYPE F F F U",
        "COUNT 1 1 1 1",
        f"WIDTH {n_cube}",
        "HEIGHT 1",
        "VIEWPOINT 0 0 0 1 0 0 0",
        f"POINTS {n_cube}",
        "DATA ascii",
    ]
    for iz in range(side):
        for iy in range(side):
            for ix in range(side):
                x = (ix / (side - 1)) * 2.0 - 1.0
                y = (iy / (side - 1)) * 2.0 - 1.0
                z = (iz / (side - 1)) * 2.0 - 1.0
                r = ix * 63
                g = iy * 63
                b = iz * 63
                rgb = (r << 16) | (g << 8) | b
                lines.append(f"{x:.4f} {y:.4f} {z:.4f} {rgb}")
    _write("sample_cube_ascii.pcd", ("\n".join(lines) + "\n").encode("ascii"))

    # 2. Binary sphere (180 points, Fibonacci lattice, XYZ + intensity)
    n_sphere = 180
    header_bin = "\n".join([
        "# .PCD v0.7 - Point Cloud Data file format",
        "VERSION 0.7",
        "FIELDS x y z intensity",
        "SIZE 4 4 4 4",
        "TYPE F F F F",
        "COUNT 1 1 1 1",
        f"WIDTH {n_sphere}",
        "HEIGHT 1",
        "VIEWPOINT 0 0 0 1 0 0 0",
        f"POINTS {n_sphere}",
        "DATA binary",
    ]) + "\n"
    body_bin = bytearray()
    golden = math.pi * (3.0 - math.sqrt(5.0))
    for i in range(n_sphere):
        y = 1.0 - (i / float(n_sphere - 1)) * 2.0
        radius = math.sqrt(max(0.0, 1.0 - y * y))
        theta = golden * i
        x = math.cos(theta) * radius
        z = math.sin(theta) * radius
        intensity = (y + 1.0) * 0.5
        body_bin.extend(struct.pack("<ffff", x, y, z, intensity))
    _write("sample_sphere_bin.pcd", header_bin.encode("ascii") + bytes(body_bin))

    # 3. Binary compressed (LZF columnar layout) spiral (160 points, XYZ + packed uint32 RGB)
    n_spiral = 160
    col_x, col_y, col_z, col_rgb = bytearray(), bytearray(), bytearray(), bytearray()
    for i in range(n_spiral):
        u = i / (n_spiral - 1)
        a = u * 10.0 * math.pi
        r = 0.2 + 1.4 * u
        col_x.extend(struct.pack("<f", r * math.cos(a)))
        col_y.extend(struct.pack("<f", r * math.sin(a)))
        col_z.extend(struct.pack("<f", u * 2.0 - 1.0))
        red = int(round(u * 255))
        green = 180
        blue = int(round((1.0 - u) * 255))
        col_rgb.extend(struct.pack("<I", (red << 16) | (green << 8) | blue))
    unpacked = bytes(col_x + col_y + col_z + col_rgb)
    compressed = _compress_lzf(unpacked)
    header_comp = "\n".join([
        "# .PCD v0.7 - Point Cloud Data file format",
        "VERSION 0.7",
        "FIELDS x y z rgb",
        "SIZE 4 4 4 4",
        "TYPE F F F U",
        "COUNT 1 1 1 1",
        f"WIDTH {n_spiral}",
        "HEIGHT 1",
        "VIEWPOINT 0 0 0 1 0 0 0",
        f"POINTS {n_spiral}",
        "DATA binary_compressed",
    ]) + "\n"
    meta = struct.pack("<II", len(compressed), len(unpacked))
    _write("sample_spiral_compressed.pcd", header_comp.encode("ascii") + meta + compressed)


def _png_chunk(chunk_type: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(chunk_type + data) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + chunk_type + data + struct.pack(">I", crc)


def _generate_png() -> None:
    w, h = 64, 48
    raw_rows = bytearray()
    for y in range(h):
        raw_rows.append(0)  # Filter type 0 (None)
        for x in range(w):
            checker = ((x // 8) + (y // 8)) % 2 == 0
            r = x * 255 // (w - 1)
            g = y * 255 // (h - 1)
            b = 220 if checker else 45
            a = 255 if checker else 150
            raw_rows.extend((r, g, b, a))
    ihdr = struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0)  # color_type=6 (RGBA)
    idat = zlib.compress(bytes(raw_rows), level=9)
    png = b"\x89PNG\r\n\x1a\n" + _png_chunk(b"IHDR", ihdr) + _png_chunk(b"IDAT", idat) + _png_chunk(b"IEND", b"")
    _write("sample_png_rgba.png", png)


def main() -> None:
    print(f"Generating sample fixtures into {OUT_DIR}")
    _generate_npy()
    _generate_pfm()
    _generate_pnm()
    _generate_tiff()
    _generate_ply()
    _generate_pcd()
    _generate_png()
    print("Done (18 files).")


if __name__ == "__main__":
    main()
