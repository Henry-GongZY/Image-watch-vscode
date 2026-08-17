#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <iostream>
#include <memory>
#include <string_view>
#include <vector>

#if defined(_MSC_VER)
#include <intrin.h>
#endif

namespace cv {

struct Mat {
    int rows = 0;
    int cols = 0;
    int channels = 0;
    std::size_t step[2] = {0, 1};
    std::uint8_t* data = nullptr;
    std::shared_ptr<std::vector<std::uint8_t>> storage;

    Mat() = default;

    Mat(int imageRows, int imageCols, int imageChannels)
        : rows(imageRows),
          cols(imageCols),
          channels(imageChannels),
          step{static_cast<std::size_t>(imageCols * imageChannels), 1},
          storage(std::make_shared<std::vector<std::uint8_t>>(step[0] * imageRows)) {
        data = storage->data();
    }

    Mat roi(int x, int y, int width, int height) const {
        Mat view;
        view.rows = height;
        view.cols = width;
        view.channels = channels;
        view.step[0] = step[0];
        view.step[1] = step[1];
        view.storage = storage;
        view.data = data + static_cast<std::size_t>(y) * step[0] + static_cast<std::size_t>(x * channels);
        return view;
    }

    std::uint8_t& at(int y, int x, int channel = 0) {
        return data[static_cast<std::size_t>(y) * step[0] + static_cast<std::size_t>(x * channels + channel)];
    }

    bool empty() const {
        return data == nullptr || rows <= 0 || cols <= 0 || channels <= 0;
    }
};

}  // namespace cv

cv::Mat createBgrGradient(int width, int height) {
    cv::Mat image(height, width, 3);
    for (int y = 0; y < height; ++y) {
        for (int x = 0; x < width; ++x) {
            image.at(y, x, 0) = static_cast<std::uint8_t>(x * 255 / (width - 1));
            image.at(y, x, 1) = static_cast<std::uint8_t>(y * 255 / (height - 1));
            image.at(y, x, 2) = static_cast<std::uint8_t>((x + y) * 255 / (width + height - 2));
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
    cv::Mat gray_image(480, 640, 1);
    cv::Mat bgra_image(480, 640, 4);
    cv::Mat mask_image(480, 640, 1);

    for (int y = 0; y < bgr_image.rows; ++y) {
        for (int x = 0; x < bgr_image.cols; ++x) {
            const int gray = (
                static_cast<int>(bgr_image.at(y, x, 0)) +
                static_cast<int>(bgr_image.at(y, x, 1)) +
                static_cast<int>(bgr_image.at(y, x, 2))
            ) / 3;
            gray_image.at(y, x) = static_cast<std::uint8_t>(gray);
            mask_image.at(y, x) = gray >= 128 ? 255 : 0;
            for (int channel = 0; channel < 3; ++channel) {
                bgra_image.at(y, x, channel) = bgr_image.at(y, x, channel);
            }
            bgra_image.at(y, x, 3) = 192;
        }
    }

    cv::Mat roi_image = bgr_image.roi(37, 29, 320, 240);
    cv::Mat contiguous_roi_image = createBgrGradient(320, 240);
    cv::Mat large_bgr_image = createBgrGradient(2048, 2048);

    DebugPipeline debug_pipeline;
    debug_pipeline.current = {bgr_image, mask_image};
    debug_pipeline.history.push_back({contiguous_roi_image, gray_image});
    debug_pipeline.history.push_back({bgra_image, mask_image});

    std::cout << "Image Watch C++ fixture is ready; pausing in main.\n";
    if (pause) {
#if defined(_MSC_VER)
        __debugbreak();
#else
        __builtin_trap();
#endif
    }

    return bgr_image.empty() || gray_image.empty() || bgra_image.empty() || mask_image.empty() ||
        roi_image.empty() || contiguous_roi_image.empty() || large_bgr_image.empty() ||
        debug_pipeline.current.image.empty() || debug_pipeline.history[0].image.empty();
}
