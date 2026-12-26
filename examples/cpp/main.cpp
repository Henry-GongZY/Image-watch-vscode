#include <array>
#include <cmath>
#include <cstdint>
#include <iostream>
#include <limits>
#include <memory>
#include <string_view>
#include <vector>

#if defined(_MSC_VER)
#include <intrin.h>
#endif

#include <opencv2/core.hpp>
#include <opencv2/core/cuda.hpp>
#include <opencv2/imgproc.hpp>
#if __has_include(<opencv2/cudawarping.hpp>)
#include <opencv2/cudawarping.hpp>
#endif

cv::Mat createBgrGradient(int width, int height) {
    cv::Mat image(height, width, CV_8UC3);
    for (int y = 0; y < height; ++y) {
        for (int x = 0; x < width; ++x) {
            image.at<cv::Vec3b>(y, x) = cv::Vec3b(
                static_cast<std::uint8_t>(x * 255 / (width - 1)),
                static_cast<std::uint8_t>(y * 255 / (height - 1)),
                static_cast<std::uint8_t>((x + y) * 255 / (width + height - 2))
            );
        }
    }
    return image;
}

struct DebugFrame {
    cv::Mat image;
    cv::Mat mask;
};

struct DebugPipeline {
    DebugFrame current;
    std::vector<DebugFrame> history;
};

int main(int argc, char** argv) {
    bool pause = true;
    for (int index = 1; index < argc; ++index) {
        if (std::string_view(argv[index]) == "--no-break") { pause = false; }
    }

    // 1. Standard 8-bit BGR, grayscale, binary mask, BGRA
    cv::Mat bgr_image = createBgrGradient(640, 480);

    cv::cuda::GpuMat gpu_image;
    cv::Mat gpu_host_image;
    try {
        if (cv::cuda::getCudaEnabledDeviceCount() > 0) {
            gpu_image.upload(bgr_image);
            // Keep a host copy available for debuggers that reject side-effecting
            // evaluations (for example cppvsdbg without CUDA debug symbols).
            gpu_image.download(gpu_host_image);
        }
    } catch (const cv::Exception&) {
        // CUDA is optional; keep the CPU sample usable without a CUDA device.
    }

    cv::Mat gray_image;
    cv::cvtColor(bgr_image, gray_image, cv::COLOR_BGR2GRAY);

    cv::Mat mask_image;
    cv::threshold(gray_image, mask_image, 128, 255, cv::THRESH_BINARY);

    cv::Mat gray_image_copy = gray_image.clone();
    gray_image.release();

    cv::Mat bgra_image;
    cv::cvtColor(bgr_image, bgra_image, cv::COLOR_BGR2BGRA);
    bgra_image.forEach<cv::Vec4b>([](cv::Vec4b& pixel, const int*) {
        pixel[3] = 192;
    });

    // 2. Non-contiguous ROI, cloned ROI, flipped, and ultra-large 20000x20000 image
    cv::Mat roi_image = bgr_image(cv::Rect(37, 29, 320, 240));
    cv::Mat contiguous_roi_image = roi_image.clone();

    cv::Mat flipped_image;
    cv::flip(bgr_image, flipped_image, 1);

    cv::Mat large_bgr_image;
    cv::resize(bgr_image, large_bgr_image, cv::Size(20000, 20000), 0.0, 0.0, cv::INTER_LINEAR);

    // 3. Multi-precision depths: uint16, int16, int32 labels, float32 NaN/Inf, float64
    cv::Mat uint16_depth(480, 640, CV_16UC1);
    cv::Mat int16_signed(240, 320, CV_16SC1);
    cv::Mat int32_labels(240, 320, CV_32SC1, cv::Scalar(0));
    cv::Mat float32_hdr(240, 320, CV_32FC1);
    cv::Mat float64_surface(120, 160, CV_64FC1);
    cv::Mat optical_flow_2ch(240, 320, CV_32FC2);

    for (int y = 0; y < uint16_depth.rows; ++y) {
        auto* row = uint16_depth.ptr<std::uint16_t>(y);
        for (int x = 0; x < uint16_depth.cols; ++x) {
            row[x] = static_cast<std::uint16_t>((x + y) * 65535 / 1118);
        }
    }
    for (int y = 0; y < 240; ++y) {
        auto* i16 = int16_signed.ptr<std::int16_t>(y);
        auto* lbl = int32_labels.ptr<std::int32_t>(y);
        auto* f32 = float32_hdr.ptr<float>(y);
        auto* flow = optical_flow_2ch.ptr<cv::Vec2f>(y);
        for (int x = 0; x < 320; ++x) {
            const float fx = static_cast<float>(x) / 319.0f;
            const float fy = static_cast<float>(y) / 239.0f;
            i16[x] = static_cast<std::int16_t>(std::sin(x / 18.0) * std::cos(y / 20.0) * 20000.0);
            const int dx = x - 100;
            const int dy = y - 100;
            if (dx * dx + dy * dy < 50 * 50) { lbl[x] = 1; }
            else if (x >= 165 && x <= 275 && y >= 50 && y <= 150) { lbl[x] = 2; }
            else if (y > 175 && x < 140) { lbl[x] = 3; }

            f32[x] = (fx + fy) * 2.0f;
            if (y >= 20 && y < 40 && x >= 24 && x < 110) { f32[x] = std::numeric_limits<float>::quiet_NaN(); }
            if (y >= 48 && y < 68 && x >= 24 && x < 110) { f32[x] = std::numeric_limits<float>::infinity(); }
            if (y >= 76 && y < 96 && x >= 24 && x < 110) { f32[x] = -std::numeric_limits<float>::infinity(); }

            flow[x] = cv::Vec2f(-(fy - 0.5f) * 16.0f, (fx - 0.5f) * 16.0f);
        }
    }
    for (int y = 0; y < float64_surface.rows; ++y) {
        auto* f64 = float64_surface.ptr<double>(y);
        for (int x = 0; x < float64_surface.cols; ++x) {
            f64[x] = std::sin(x * 0.12) * std::cos(y * 0.15) * 100.0;
        }
    }

    // 4. 4D DNN blob (NCHW: [4, 3, 64, 64]) for @slice and @grid Watch operators
    const int blobSizes[4] = {4, 3, 64, 64};
    cv::Mat dnn_blob_nchw(4, blobSizes, CV_32F);
    for (int n = 0; n < 4; ++n) {
        for (int c = 0; c < 3; ++c) {
            for (int y = 0; y < 64; ++y) {
                for (int x = 0; x < 64; ++x) {
                    const int idx[4] = {n, c, y, x};
                    dnn_blob_nchw.at<float>(idx) = static_cast<float>((n * 45 + c * 60 + x * 2 + y * 2) % 256) / 255.0f;
                }
            }
        }
    }

    // 5. Line-scan strip (16 x 32768), cv::Mat_<T>, and opt-in cv::UMat
    cv::Mat linescan_strip(16, 32768, CV_8UC1);
    for (int y = 0; y < linescan_strip.rows; ++y) {
        auto* row = linescan_strip.ptr<std::uint8_t>(y);
        for (int x = 0; x < linescan_strip.cols; ++x) {
            row[x] = static_cast<std::uint8_t>((x / 128 + y * 16) % 256);
        }
    }
    cv::Mat_<cv::Vec3b> typed_mat_bgr = contiguous_roi_image;
    cv::UMat opt_in_umat;
    contiguous_roi_image.copyTo(opt_in_umat);

    // 6. Smart pointers and raw pointers
    auto sp_mat = std::make_shared<cv::Mat>(contiguous_roi_image);
    auto up_mat = std::make_unique<cv::Mat>(mask_image);
    std::weak_ptr<cv::Mat> wp_mat_live = sp_mat;
    std::weak_ptr<cv::Mat> wp_mat_expired;
    {
        auto temp_sp = std::make_shared<cv::Mat>(contiguous_roi_image);
        wp_mat_expired = temp_sp;
    }
    cv::Mat* ptr_mat = &contiguous_roi_image;
    cv::Ptr<cv::Mat> cv_ptr_mat = cv::makePtr<cv::Mat>(contiguous_roi_image);

    // 7. OpenCV 3D point clouds (std::vector & std::array of Point3f / Point3d)
    std::vector<cv::Point3f> cv_pts_vec_f;
    std::vector<cv::Point3d> cv_pts_vec_d;
    std::array<cv::Point3f, 64> cv_pts_arr_f{};
    std::array<cv::Point3d, 32> cv_pts_arr_d{};
    for (int i = 0; i < 64; ++i) {
        const double t = i * 0.2;
        cv_pts_vec_f.emplace_back(static_cast<float>(std::cos(t) * 2.0), static_cast<float>(std::sin(t) * 2.0), static_cast<float>(i * 0.05 - 1.6));
        cv_pts_vec_d.emplace_back(std::cos(t) * 1.5, std::sin(t) * 1.5, i * 0.04 - 1.2);
        cv_pts_arr_f[static_cast<std::size_t>(i)] = cv_pts_vec_f.back();
        if (i < 32) {
            cv_pts_arr_d[static_cast<std::size_t>(i)] = cv_pts_vec_d.back();
        }
    }

#if CV_VERSION_MAJOR >= 5
    // 8. OpenCV 5 extended pixel depths
    cv::Mat cv5_bf16(64, 64, CV_16BF);
    cv::Mat cv5_bool(64, 64, CV_Bool);
    cv::Mat cv5_u32(64, 64, CV_32U);
    cv::Mat cv5_u64(64, 64, CV_64U);
    cv::Mat cv5_s64(64, 64, CV_64S);
    cv5_bf16.setTo(cv::Scalar(1));
    cv5_bool.setTo(cv::Scalar(1));
    cv5_u32.setTo(cv::Scalar(100000));
    cv5_u64.setTo(cv::Scalar(1000000));
    cv5_s64.setTo(cv::Scalar(-42));
#endif

    DebugPipeline debug_pipeline;
    debug_pipeline.current = {bgr_image, mask_image};
    debug_pipeline.history.push_back({contiguous_roi_image, gray_image_copy});
    debug_pipeline.history.push_back({flipped_image, bgra_image});

    std::cout << "Image Watch C++ OpenCV sample is ready; pausing in main.\n"; // BP_CPP_OPENCV_SAMPLE
    if (pause) {
#if defined(_MSC_VER)
        __debugbreak();
#else
        __builtin_trap();
#endif
    }

    return bgr_image.empty() || !gray_image.empty() || gray_image_copy.empty() ||
        bgra_image.empty() || mask_image.empty() ||
        (!gpu_image.empty() && gpu_host_image.empty()) ||
        roi_image.empty() || contiguous_roi_image.empty() || flipped_image.empty() ||
        large_bgr_image.empty() || uint16_depth.empty() || int16_signed.empty() ||
        int32_labels.empty() || float32_hdr.empty() || float64_surface.empty() ||
        optical_flow_2ch.empty() || dnn_blob_nchw.empty() || linescan_strip.empty() ||
        typed_mat_bgr.empty() || opt_in_umat.empty() ||
        !sp_mat || !up_mat || wp_mat_live.expired() || !wp_mat_expired.expired() ||
        !ptr_mat || !cv_ptr_mat || cv_pts_vec_f.empty() || cv_pts_vec_d.empty() ||
        cv_pts_arr_f.empty() || cv_pts_arr_d.empty() ||
        debug_pipeline.current.image.empty() || debug_pipeline.history[0].image.empty();
}
