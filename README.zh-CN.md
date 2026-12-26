<div align="center">
  <img src="media/icon.png" alt="Image Watch Logo" width="124" height="124">

  <h1>Image Watch for VS Code</h1>

  <p><strong>面向 VS Code 调试的实时 2D 图像、3D 点云与 1D/2D 曲线可视化检视器</strong></p>

  <p>
    <a href="https://github.com/Henry-GongZY/Image-watch-vscode/actions/workflows/build.yml"><img src="https://github.com/Henry-GongZY/Image-watch-vscode/actions/workflows/build.yml/badge.svg" alt="Build VSIX"></a>
    <img src="https://img.shields.io/badge/version-0.2.0-007ACC?logo=visualstudiocode&logoColor=white" alt="Version 0.2.0">
    <img src="https://img.shields.io/badge/VS%20Code-%5E1.85.0-0066B8" alt="VS Code ^1.85.0">
    <img src="https://img.shields.io/badge/runtimes-Python%20%7C%20C%2B%2B%20%7C%20Rust-0E7490" alt="Runtimes: Python | C++ | Rust">
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MITNC--1.1-red.svg" alt="License: MITNC-1.1"></a>
  </p>

  <p>
    <a href="README.md">English</a> · <strong>简体中文</strong>
  </p>

  <p>
    <a href="#-核心特性">核心特性</a> ·
    <a href="#-支持类型速查">支持类型速查</a> ·
    <a href="#-调试器支持">调试器支持</a> ·
    <a href="#-watch-算子与裸内存检视">Watch 算子</a> ·
    <a href="#-文件加载与数据导出">文件加载与导出</a> ·
    <a href="#-快速上手与快捷键">快速上手</a> ·
    <a href="#%EF%B8%8F-扩展配置">扩展配置</a> ·
    <a href="#%EF%B8%8F-架构设计与本地开发">架构设计</a>
  </p>
</div>

---

**Image Watch** 为 Visual Studio Code 提供零侵入的多模态调试可视化体验。在 **Python**、**C++** 或 **Rust** 断点暂停时，可直接检视内存中的图像矩阵、多维张量、CUDA 显存缓冲、3D 点云与 1D/2D 数值曲线；即便不处于调试会话中，也可直接拖入科研图像、相机 RAW 原片以及 `.ply` / `.pcd` 点云文件进行交互式分析。

## ✨ 核心特性

- **🖼️ 多精度 2D 图像查看器** — 原生支持 `uint8`、`int8`、`uint16`、`int16`、`int32`、`uint32`、`int64`、`uint64`、`float16`、`bfloat16`、`float8`、`float32`、`float64` 等标量精度与 1–4 通道布局。内置单通道隔离（`R`/`G`/`B`/`A`/`Luma`）、双通道 **HSV 光流场可视化**、伪彩映射（`Jet`/`Turbo`/`Viridis`/`Magma`/`Inferno`/`Label`）、动态窗宽窗位（`Auto` / `P1–P99` / `Manual`）、色调曲线（`Linear` / `Log` / `Gamma`）、欠曝/过曝 `Clip` 与 `NaN`/`Inf` 异常像素高亮、**RGB/RGBA + Luma 直方图**（线性/对数）、**ROI 区域统计**以及带 **1D 剖面强度曲线**的 **Ruler 标尺**。
- **📊 交互式 3D 点云查看器** — 基于 WebGL 的轨道旋转/平移/缩放渲染器（无 WebGL 环境自动回退 2D Canvas 投影），支持透视与正交（`Ortho`）投影、`XY`/`XZ`/`YZ` 三视图预设、XY 地面网格、包围盒线框、`Auto`/`RGB`/`Height (Z)`/`Intensity`/`Solid` 着色模式、单点拾取以及两点式 **3D 距离标尺**。
- **📈 1D 折线与 2D 散点曲线图** — 高分屏 HiDPI Canvas 绘图引擎，支持 `Line` / `Line+Pts` / `Points` 样式切换、`NaN`/`Inf` 自动断线、平移/缩放/坐标重置、悬停十字准星读数及有限值统计（`min`、`max`、`mean`、`std`）。
- **🧮 可组合 Watch 算子与裸内存检视** — 通过 `@mem(addr, fmt, ch, w, h[, stride])` 直接解析任意裸指针内存，并支持跨语言嵌套最多 8 层的算子表达式（`@diff`、`@absdiff`、`@norm`、`@clamp`、`@thresh`、`@band`、`@overlay`、`@slice`、`@grid`、`@crop`、`@flip`、`@rot90/180/270`、`@pc`）。
- **🚀 超大图分块流式读取与 GPU 显存传输** — 基于视口分块（Tiled Viewport）按需发起 DAP `readMemory`，无须全图拷贝即可流畅检视 `16000 × 16000` 大图与最高 `131072 px` 线扫相机数据；`cv::cuda::GpuMat` 采用有界 4 MiB 主机缓冲区与按需 ROI 下载。
- **📂 独立文件拖拽、快照固定与无损导出** — 支持直接拖入常规图片、科研格式（`.npy`、`.pfm`、`.pgm`、`.ppm`、未压缩 `.tiff`）、基于 **LibRaw WASM** 解码的 19 种相机 RAW 格式（含 `.dng` 的 **`sRGB`** ↔ 传感器 **`RAW`** 实时切换）及 `.ply` / `.pcd` 点云。支持 **Pin** 冻结历史帧快照、一键复制渲染图到剪贴板，以及导出 `.png`、`.npy`、`.ply` 与 `.csv`。

---

## ⚡ 支持类型速查

### Python

| 类别 | 类型 | 可视化方式 |
| :--- | :--- | :--- |
| **图像（2D）** | `PIL.Image.Image` | 🖼️ 图像查看器 |
| | `numpy.ndarray` shape `(H, W)` / `(H, W, 3)` / `(H, W, 4)` | 🖼️ 图像查看器 |
| | `torch.Tensor` 2D / 3D / 4D（`HW`、`CHW`、`HWC`、`NCHW`、`NHWC`，CPU & CUDA） | 🖼️ 图像查看器 |
| | `cv2.UMat` | 🖼️ 图像查看器 |
| **点云（3D）** | `numpy.ndarray` shape `(N, 3)` — XYZ | 📊 3D 查看器 |
| | `numpy.ndarray` shape `(N, 6)` — XYZ + RGB | 📊 3D 查看器 |
| | `open3d.geometry.PointCloud`、`trimesh`（`PointCloud` / `Trimesh`） | 📊 3D 查看器 |
| | 元素为 3 元素数值序列的 `list` / `tuple` | 📊 3D 查看器 |
| **曲线（1D/2D）** | `numpy.ndarray` shape `(N,)`、1D `torch.Tensor` | 📈 1D 折线图 |
| | `numpy.ndarray` shape `(N, 2)` | 📈 2D 散点图 |
| | 元素为数值的 `list` / `tuple` | 📈 1D 折线图 |
| | 元素为 2 元素数值序列的 `list` / `tuple` | 📈 2D 散点图 |

### C++

| 类别 | 类型 | 可视化方式 |
| :--- | :--- | :--- |
| **图像（2D）** | `cv::Mat` / `cv::Mat_<T>`（OpenCV 4 & OpenCV 5 全部 15 种深度、2D 及 3D/4D DNN Blob；可选开启 `cv::UMat`） | 🖼️ 图像查看器 |
| | `cv::cuda::GpuMat`（OpenCV CUDA，GPU 显存） | 🖼️ 图像查看器 |
| | `Eigen::Matrix<T,R,C>` / `Eigen::Array<T,R,C>` / `Eigen::Map<...>`（`rows > 1, cols > 2`） | 🖼️ 图像查看器 |
| | `at::Tensor` / `torch::Tensor`（LibTorch CPU 2D / 3D / 4D） | 🖼️ 图像查看器 |
| | `QImage`（Qt5 / Qt6） | 🖼️ 图像查看器 |
| | `sensor_msgs::msg::Image`（ROS 2，**仅 GDB**） | 🖼️ 图像查看器 |
| | `shared_ptr<T>` / `unique_ptr<T>` / `weak_ptr<T>` / `cv::Ptr<T>` / `T*`，`T` 为上述图像类型 | 🖼️ 图像查看器 |
| **点云（3D）** | `pcl::PointCloud<PointXYZ>` / `<PointXYZRGB>` / `<PointXYZRGBA>` / `<PointXYZI>` / `<PointNormal>` | 📊 3D 查看器 |
| | `open3d::geometry::PointCloud` | 📊 3D 查看器 |
| | `std::vector<cv::Point3f>` / `std::vector<cv::Point3d>` | 📊 3D 查看器 |
| | `std::array<cv::Point3f, N>` / `std::array<cv::Point3d, N>` | 📊 3D 查看器 |
| | `QVector<QVector3D>` / `QList<QVector3D>`（Qt5 / Qt6） | 📊 3D 查看器 |
| | `sensor_msgs::msg::PointCloud2`（ROS 2，**仅 GDB**） | 📊 3D 查看器 |
| | `shared_ptr<T>` / `unique_ptr<T>` / `weak_ptr<T>` / `T*`，`T` 为上述点云类型 | 📊 3D 查看器 |
| **曲线（1D/2D）** | `Eigen::VectorX*` / `Eigen::RowVectorX*` / `Eigen::Vector<T, N>` / `Eigen::RowVector<T, N>` | 📈 1D 折线图 |
| | `Eigen::Matrix<T, N, 1>` / `Eigen::Matrix<T, 1, N>` / 1D `Eigen::Array*` | 📈 1D 折线图 |
| | `Eigen::Matrix<T, N, 2>`（`N × 2` 矩阵） | 📈 2D 散点图（列 0 = X，列 1 = Y） |
| | `std::vector<T>` / `std::array<T, N>` / `T[N]`（数值类型） | 📈 1D 折线图 |
| | `QVector<T>` / `QList<T>`（数值类型，Qt5 / Qt6） | 📈 1D 折线图 |
| | `QPolygonF` / `QVector<QPointF>` / `QList<QPointF>`（Qt5 / Qt6） | 📈 2D 散点图 |
| | `QVector<QVector2D>` / `QList<QVector2D>`（Qt5 / Qt6） | 📈 2D 散点图 |
| | `shared_ptr<T>` / `unique_ptr<T>` / `weak_ptr<T>` / `T*`，`T` 为上述曲线类型 | 📈 1D / 2D 曲线图 |

> **Eigen 路由规则**（C++）：运行时查询 `.rows()` / `.cols()` 决定可视化类型：
> - `cols == 1` 或 `rows == 1` → **1D 折线图**
> - `cols == 2`（且 `rows > 1`） → **2D 散点图**（X = 第 0 列，Y = 第 1 列，自动适配 `ColMajor` 与 `RowMajor`）
> - `rows > 1` 且 `cols > 2` → **2D 图像**（单通道灰度，默认自动开启对比度归一化）
>
> **`cv::cuda::GpuMat`**（C++）：GPU 设备内存无法通过 DAP `readMemory` 直接访问。扩展会将数据先分阶段下载到有界（4 MiB）主机端缓冲区再读取——优先使用 `cudaMemcpy2D`（GDB / CodeLLDB）或回退至 `GpuMat::download()`，并在缩放时仅传输可见 ROI。GDB 和 CodeLLDB 完全支持。**`cppvsdbg`（MSVC，Windows）**支持有限：MSVC 表达式求值器无法调用缺少调试符号的模块中的函数（CRT、CUDA 运行时）。若 GPU 下载不可用会显示诊断警告；推荐使用 GDB（Linux）或 CodeLLDB（macOS / Linux）进行 `GpuMat` 可视化。
>
> **OpenCV 4 & OpenCV 5 双 ABI 兼容**：完整支持 `CV_8U` 至 `CV_8F_E4M3FNUZ` 全部 15 种像素深度，并逐对象自动识别 OpenCV 4（`channelShift = 3`）与 OpenCV 5（`channelShift = 5`）标志位布局。

### Rust

| 类别 | 类型 | 可视化方式 |
| :--- | :--- | :--- |
| **图像（2D）** | `image::ImageBuffer<P, C>`（`RgbImage`、`RgbaImage`、`GrayImage`、`GrayAlphaImage`、`Rgb32FImage`、`Rgba32FImage`） | 🖼️ 图像查看器 |
| | `image::DynamicImage`（8-bit、16-bit 及 `32f` 枚举变体） | 🖼️ 图像查看器 |
| | `ndarray::ArrayBase` / `Array2` / `Array3` / `Array4` / `ArrayD` / `ArrayView*`（C 连续与 Fortran 列优先） | 🖼️ 图像查看器 |
| **点云（3D）** | `Vec<[f32; 3]>` / `Vec<[f64; 3]>` | 📊 3D 查看器 |
| | `Vec<glam::Vec3>` / `Vec<glam::DVec3>` / `Vec<nalgebra::Point3<T>>` / `Vec<mint::Point3<f32>>` | 📊 3D 查看器 |

---

## 🔧 调试器支持

### Python

| 调试器 | Session 类型 | 1D/2D 曲线 | 图像 | 点云 | 状态 |
| :--- | :--- | :---: | :---: | :---: | :--- |
| **debugpy** | `python` / `debugpy` | ✅ | ✅ | ✅ | **已支持** |

> 需要安装 [Python 扩展](https://marketplace.visualstudio.com/items?itemName=ms-python.python)（`ms-python.python`）或兼容 debugpy 的启动配置。

### C++ & Rust

| 调试器 | Session 类型 | 1D/2D 曲线 | 图像 | 点云 | 状态 |
| :--- | :--- | :---: | :---: | :---: | :--- |
| **GDB** | `cppdbg` / `rust-gdb` | ✅ | ✅ | ✅ | **已支持** |
| **vsdbg（MSVC）** | `cppvsdbg` | ✅ | ✅ | ✅ | **已支持** |
| **CodeLLDB** | `lldb` / `codelldb` | ✅ | ✅ | ✅ | **已支持** |

> **vsdbg（`cppvsdbg`）**：需要 Visual Studio 2019+。如需最佳类型检测覆盖率（尤其是 `cv::cuda::GpuMat` 及深度模板类型），推荐使用 LLVM + **CodeLLDB** 或 **GDB**。同一 GDB / LLDB 会话中可同时共存并检视 C++ 与 Rust 容器。

---

## 🧮 Watch 算子与裸内存检视

切换到面板左侧的 **Watch** 标签页，可添加变量名、嵌套结构体字段、裸内存表达式或跨语言组合算子。

### 裸内存直接检视（`@mem`）

```text
@mem(addressExpr, format, channels, widthExpr, heightExpr[, strideBytesExpr])
```

- **`format`**：`uint8`（`u8`）、`int8`（`i8`）、`bool`、`uint16`（`u16`）、`int16`（`i16`）、`int32`（`i32`）、`uint32`（`u32`）、`int64`（`i64`）、`uint64`（`u64`）、`float16`（`f16` / `half`）、`bfloat16`（`bf16`）、`float32`（`f32` / `float`）、`float64`（`f64` / `double`）
- **`channels`**：`1` / `gray`、`2` / `rg`、`3` / `bgr`、`rgb`、`4` / `bgra`、`rgba`
- **示例**：
  - `@mem(raw_ptr, float32, 1, width, height)`
  - `@mem(frame.data, u8, rgb, 1920, 1080, frame.pitch)`

### 可组合 Watch 算子

所有算子支持跨 Python、C++、Rust 与 `@mem(...)` 操作数自由嵌套（最大嵌套深度 8 层）：

| 算子 | 语法 | 功能说明 |
| :--- | :--- | :--- |
| **逐像素差分** | `@diff(a, b)` / `@absdiff(a, b)` | 计算 `\|a - b\|` 并自动在类型栏展示 `max`、`MAE`、`RMSE` 与 `PSNR` 指标 |
| **归一化** | `@norm(img)` / `@norm(img, min, max)` | 按极值或指定区间 `[min, max]` 线性映射至 `[0, 1]` `float32` |
| **截断 / 二值化** | `@clamp(img, min, max)` / `@thresh(img, t)` | 将像素截断至 `[min, max]`，或按阈值 `t` 二值化 |
| **通道提取** | `@band(img, ch)` | 按通道索引（`0`..`3`）或名称（`r`、`g`、`b`、`a`、`gray`）提取单通道 |
| **掩膜叠加** | `@overlay(img, mask[, alpha])` | 将二值/语义分割标签掩膜以彩色半透明叠加至底图（默认 `alpha = 0.45`） |
| **高维切片** | `@slice(tensor, idx[, idx2])` | 从 3D/4D `cv::Mat`、LibTorch 或 Python 张量中切出指定 Batch / Channel 平面 |
| **批量拼图** | `@grid(tensor[, cols[, maxItems]])` | 将 3D/4D Batch 或特征图张量平铺拼接为 2D 网格总览图 |
| **区域裁剪** | `@crop(img, x, y, w, h)` | 裁剪矩形子区域 `(x, y, w, h)` |
| **翻转 / 旋转** | `@flip(img, h\|v\|hv)` / `@rot90(img)` / `@rot180(img)` / `@rot270(img)` | 水平/垂直翻转，或 90° / 180° / 270° 旋转 |
| **显式点云** | `@pc(expr)` | 强制将 `(N, 3)` / `(N, 4)` / `(N, 6)` 矩阵、张量或三维向量解析为 3D 点云 |

```text
# 嵌套组合示例：对比两个 Batch 切片的残差并自动归一化显示
@norm(@diff(@slice(pred_batch, 0), @slice(gt_batch, 0)))
```

---

## 📂 文件加载与数据导出

### 拖拽 / `Load` 支持格式

| 类别 | 扩展名 | 说明 |
| :--- | :--- | :--- |
| **常规图像** | `.png`, `.jpg`, `.jpeg`, `.bmp`, `.gif`, `.webp`, `.tif`, `.tiff` | 直接加载预览、缩放平移、像素检视与 ROI 测量 |
| **科研图像** | `.npy`, `.pfm`, `.pgm`, `.ppm`, `.tif`, `.tiff` | 支持 NumPy `.npy`（C/Fortran 顺序，`u8`/`u16`/`i16`/`i32`/`f16`/`f32`/`f64`）、PFM 浮点深度图、8/16-bit PNM 及未压缩 8/16/32-bit TIFF（大/小端） |
| **相机 RAW** | `.dng`, `.cr2`, `.cr3`, `.nef`, `.nrw`, `.arw`, `.raf`, `.orf`, `.rw2`, `.pef`, `.srw`, `.3fr`, `.erf`, `.kdc`, `.mef`, `.mos`, `.mrw`, `.raw`, `.x3f` | 基于 **LibRaw WASM** 解码；`.dng` 支持在 **`sRGB`** 渲染视图与相机传感器原始 **`RAW`** 数据之间一键切换 |
| **3D 点云** | `.ply`, `.pcd` | 支持 `.ply`（ASCII / 二进制大端 / 二进制小端）与 `.pcd`（ASCII / 二进制 / LZF `binary_compressed`），超过 `500,000` 点自动均匀降采样 |

### 快照与导出能力

- **Pin Snapshot（冻结快照）**：将当前任意 2D 图像、3D 点云或 1D/2D 曲线冻结为独立快照保存在 `Locals` 列表中，便于单步调试前后对比。
- **复制 / 导出渲染图**：一键将当前应用了伪彩、窗宽窗位、色调曲线或三维/曲线视口的可视化画面复制为剪贴板 PNG 或另存为渲染后 `.png`。
- **原始数据导出**：
  - **2D 图像** → 无损 `.png` 或保留原始精度的 NumPy `.npy`（v1.0）
  - **3D 点云** → `.ply`（完整保留 XYZ、RGB 与强度属性）
  - **1D / 2D 曲线** → `.csv`（`index,y` 或 `x,y`）

---

## 🚀 快速上手与快捷键

### 调试时的四种检视方式

1. **自动扫描当前帧（Scan）**：断点暂停后点击面板顶部的 **Scan**（或调试工具栏上的 `$(eye)` 图标），自动提取当前栈帧内所有受支持的局部变量。
2. **变量面板放大镜**：在 VS Code 原生 **Variables（变量）** 树中点击变量右侧的放大镜图标，或使用侧边栏常驻的 **Image Watch Variables** 视图一键触发。
3. **编辑器选中可视化**：暂停状态下在代码编辑器中选中任意表达式 → 右键 → **Image Watch: Visualize Selection**。
4. **Watch 表达式**：在 **Watch** 标签页输入变量名或 `@算子(...)`（内置自动补全与 `↑`/`↓` 历史记录），按 `Enter` 即可持久跟踪。

### 快捷键与鼠标交互

| 快捷键 / 操作 | 功能 |
| :--- | :--- |
| `Ctrl+Shift+I`（macOS 为 `Cmd+Shift+I`） | 打开 Image Watch 面板 |
| `Ctrl+Shift+R`（macOS 为 `Cmd+Shift+R`） | 刷新所有 Watch 表达式（调试模式下） |
| `F` | 图像自适应窗口大小（Fit to view） |
| `1` | 图像 `1:1` 原始像素比例（高倍放大时自动叠加像素数值网格） |
| `↑` / `↓` | 在左侧列表中切换上/下一项（在 Watch 输入框中为翻阅历史表达式） |
| `Esc` | 取消行内编辑、清除当前 ROI / Ruler 测量框，或关闭右键菜单 |
| `鼠标滚轮` / `拖拽` | 以光标为中心缩放 / 平移画布（或绘制 **ROI** 选区 / **Ruler** 标尺 / 旋转 3D 视角） |
| `画布右键菜单` | 切换 **LinkView**（同尺寸图像联动缩放平移）、直方图、热力图、固定快照、复制或导出 |

---

## ⚙️ 扩展配置

| 配置项 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `imageWatch.autoOpenOnFirstBreak` | `false` | 每次调试会话首次命中断点时，自动打开 Image Watch 并扫描当前活动栈帧。 |
| `imageWatch.dapRequestTimeoutMs` | `10000` | DAP 请求（`scopes`、`variables`、`evaluate`、`modules`、`readMemory`）超时时间（毫秒，范围 `1000`–`120000`）。符号体积庞大的大型 C++/OpenCV 工程可适当调大。 |
| `imageWatch.enableOpenCvUMat` | `false` | 允许在 Watch 模式下通过主机映射内存或调用 `getMat(cv::ACCESS_READ)` 检视 C++ `cv::UMat`。 |
| `imageWatch.persistWatchExpressions` | `true` | 按工作区持久化保存 Watch 表达式，跨面板重载与调试会话自动恢复。 |

---

## 🏗️ 架构设计与本地开发

调试器通信、容器提取、Watch 算子变换、状态存储、文件解码与 Webview 渲染严格分层解耦。共享协议与前端脚本零 `vscode` 依赖，且 Webview 启用基于随机加密 Nonce 的严格 CSP 策略。

```text
VS Code 命令 / 编辑器选区 / 文件拖入 / Webview 消息
                              │
                              ▼
                       ImageWatchPanel
                      ╱               ╲
                     ▼                 ▼
          VisualizationStore     VisualizationService  ──► Watch 算子 (@diff, @norm, @slice, ...)
                                        │
                                 ProviderRegistry
                        ╱───────────────┼───────────────╲
                       ▼                ▼                ▼
                Python Provider    C++ Provider    Rust Provider
                (NumPy, Torch,    (OpenCV, CUDA,   (image, DynamicImage,
                 PIL, UMat,        Eigen, Torch,    ndarray, Vec<[T;3]>)
                 Open3D, Seq)      Qt, ROS2, PCL)
                        ╲───────────────┼───────────────╱
                                        ▼
                 VisualizationItem  (image | pointCloud | plot)
                                        │
                                        ▼
             Webview 渲染器  (Canvas 2D / Tiled Viewport / WebGL 3D / HiDPI Plot)
```

详细的模块边界以及新增语言/容器提取器的开发指南请参阅 [docs/architecture.md](docs/architecture.md)。

### 本地构建、测试与打包

```bash
npm install
npm run compile:prod   # TypeScript 类型检查 + esbuild 生产环境压缩打包
npm run lint           # 运行 src/ 与 webview/src/ 的 ESLint 检查
npm test               # 运行逻辑、架构、DAP、渲染器、Webview CSP 与内存生命周期测试集
```

运行实机调试器烟雾测试（Linux / macOS 需安装 `g++`、`gdb` 与 `python3`）：

```bash
node test-assets/ci/run-cpp-gdb-smoke.js
node test-assets/ci/run-python-smoke.js
```

打包并安装本地 `.vsix` 扩展：

```bash
# macOS / Linux
./pack.sh

# Windows (PowerShell)
./pack.ps1
```

也可以在 VS Code 中直接按 `F5` 启动 **Extension Development Host**，配合仓库内置的[全套示例工程与测试样例](examples/README.md)（真实依赖的 C++ OpenCV/Eigen3/Qt6/PCL、Rust `image`/`ndarray`/`glam`/`nalgebra`/`mint`、Python RGB-D 流水线，以及零依赖离线样例与 18 个即拖即看的科研图像/3D 点云文件）逐项体验。

---

## 📄 许可协议

本扩展基于 [MIT + No Capture License (MITNC-1.1)](LICENSE)（`LicenseRef-MITNC-1.1`，源码可用协议，非 OSI 开源协议）发布。相机 RAW 解码能力所使用的 **LibRaw** 遵循其双许可协议中的 CDDL 1.0 选项分发——第三方许可证原文、版权声明及源码获取说明详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
