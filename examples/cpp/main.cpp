#include <cstdint>
#include <iostream>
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

    cv::Mat bgr_image = createBgrGradient(640, 480);

    cv::cuda::GpuMat gpu_image;
    cv::Mat gpu_host_image;
    try {
        if (cv::cuda::getCudaEnabledDeviceCount() > 0) {
            gpu_image.upload(bgr_image);
            // Keep a host copy available for debuggers that do not allow
            // side-effecting expression evaluation (GpuMat::download).
            gpu_image.download(gpu_host_image);
        }
    } catch (const cv::Exception&) {
        // CUDA is optional for this sample; keep the CPU demo usable when no
        // driver or compatible device is available.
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

    cv::Mat roi_image = bgr_image(cv::Rect(37, 29, 320, 240));
    cv::Mat contiguous_roi_image = roi_image.clone();

    cv::Mat flipped_image;
    cv::flip(bgr_image, flipped_image, 1);

    cv::Mat large_bgr_image;
    cv::resize(bgr_image, large_bgr_image, cv::Size(20000, 20000), 0.0, 0.0, cv::INTER_LINEAR);

    cv::Mat unsupported_uint16_image(480, 640, CV_16UC1);
    for (int y = 0; y < unsupported_uint16_image.rows; ++y) {
        auto* row = unsupported_uint16_image.ptr<std::uint16_t>(y);
        for (int x = 0; x < unsupported_uint16_image.cols; ++x) {
            row[x] = static_cast<std::uint16_t>((x + y) * 65535 / 1118);
        }
    }

    DebugPipeline debug_pipeline;
    debug_pipeline.current = {bgr_image, mask_image};
    debug_pipeline.history.push_back({contiguous_roi_image, gray_image_copy});
    debug_pipeline.history.push_back({flipped_image, bgra_image});

    std::cout << "Image Watch C++ sample is ready; pausing in main.\n";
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
        large_bgr_image.empty() || unsupported_uint16_image.empty() ||
        debug_pipeline.current.image.empty() || debug_pipeline.history[0].image.empty();
}
