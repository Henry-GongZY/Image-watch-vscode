#include <array>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <iostream>
#include <limits>
#include <memory>
#include <string_view>
#include <vector>

#if defined(_MSC_VER)
#include <intrin.h>
#endif

// Self-contained ABI-exact OpenCV 5 cv::Mat & cv::Point3_ fixture built when
// system OpenCV development headers are not installed. Uses OpenCV 5 flag layout
// (channelShift = 5 and the `dummy` member) so every depth decodes unambiguously.
namespace cv {

constexpr int MAGIC_VAL = 0x42FF0000;
constexpr int CONTINUOUS_FLAG = 1 << 14;
constexpr int DEPTH_8U = 0;
constexpr int DEPTH_16U = 2;
constexpr int DEPTH_16S = 3;
constexpr int DEPTH_32F = 5;
constexpr int DEPTH_16BF = 8;
constexpr int DEPTH_BOOL = 9;

inline constexpr int makeCv5Type(int depth, int channels) {
    return depth | ((channels - 1) << 5);
}

inline int depthBytes(int depth) {
    switch (depth) {
        case DEPTH_8U:
        case DEPTH_BOOL:
            return 1;
        case DEPTH_16U:
        case DEPTH_16S:
        case DEPTH_16BF:
            return 2;
        case DEPTH_32F:
            return 4;
        default:
            return 1;
    }
}

template <typename T>
struct Point3_ {
    T x;
    T y;
    T z;
};

using Point3f = Point3_<float>;
using Point3d = Point3_<double>;

struct MatSize {
    int* p = nullptr;
};

struct MatStep {
    std::size_t* p = nullptr;
    std::size_t buf[2] = {0, 0};
};

struct Mat {
    int flags = MAGIC_VAL;
    int dims = 0;
    int rows = 0;
    int cols = 0;
    std::uint8_t* data = nullptr;
    MatSize size;
    MatStep step;
    int dummy = 0; // Present in OpenCV 5 cv::Mat ABI layout

    std::shared_ptr<std::vector<std::uint8_t>> storage;
    std::shared_ptr<std::vector<int>> sizeStorage;
    std::shared_ptr<std::vector<std::size_t>> stepStorage;

    Mat() {
        size.p = &rows;
        step.p = step.buf;
    }

    Mat(int imageRows, int imageCols, int depth, int channels)
        : rows(imageRows), cols(imageCols) {
        const std::size_t elemBytes = static_cast<std::size_t>(depthBytes(depth));
        const std::size_t rowBytes = static_cast<std::size_t>(imageCols * channels) * elemBytes;
        dims = 2;
        flags = MAGIC_VAL | CONTINUOUS_FLAG | makeCv5Type(depth, channels);
        storage = std::make_shared<std::vector<std::uint8_t>>(rowBytes * static_cast<std::size_t>(imageRows), 0);
        data = storage->data();
        sizeStorage = std::make_shared<std::vector<int>>(std::initializer_list<int>{imageRows, imageCols});
        size.p = sizeStorage->data();
        step.buf[0] = rowBytes;
        step.buf[1] = static_cast<std::size_t>(channels) * elemBytes;
        step.p = step.buf;
    }

    Mat(std::initializer_list<int> ndSizes, int depth) {
        dims = static_cast<int>(ndSizes.size());
        rows = -1;
        cols = -1;
        flags = MAGIC_VAL | CONTINUOUS_FLAG | makeCv5Type(depth, 1);
        sizeStorage = std::make_shared<std::vector<int>>(ndSizes);
        size.p = sizeStorage->data();
        stepStorage = std::make_shared<std::vector<std::size_t>>(dims, 0);
        std::size_t acc = static_cast<std::size_t>(depthBytes(depth));
        for (int i = dims - 1; i >= 0; --i) {
            (*stepStorage)[static_cast<std::size_t>(i)] = acc;
            acc *= static_cast<std::size_t>((*sizeStorage)[static_cast<std::size_t>(i)]);
        }
        step.p = stepStorage->data();
        step.buf[0] = (*stepStorage)[0];
        step.buf[1] = (*stepStorage)[dims - 1];
        storage = std::make_shared<std::vector<std::uint8_t>>(acc, 0);
        data = storage->data();
    }

    Mat roi(int x, int y, int width, int height) const {
        Mat view;
        view.flags = flags & ~CONTINUOUS_FLAG;
        view.dims = 2;
        view.rows = height;
        view.cols = width;
        view.dummy = dummy;
        view.storage = storage;
        view.sizeStorage = std::make_shared<std::vector<int>>(std::initializer_list<int>{height, width});
        view.size.p = view.sizeStorage->data();
        view.step.buf[0] = step.buf[0];
        view.step.buf[1] = step.buf[1];
        view.step.p = view.step.buf;
        view.data = data + static_cast<std::size_t>(y) * step.buf[0] + static_cast<std::size_t>(x) * step.buf[1];
        return view;
    }

    template <typename T>
    T* ptr(int y = 0) {
        return reinterpret_cast<T*>(data + static_cast<std::size_t>(y) * step.buf[0]);
    }

    bool empty() const {
        return data == nullptr || dims <= 0;
    }
};

}  // namespace cv

static std::uint16_t floatToBfloat16(float value) {
    union { float f; std::uint32_t u; } conv{value};
    return static_cast<std::uint16_t>(conv.u >> 16);
}

cv::Mat createBgrGradient(int width, int height) {
    cv::Mat image(height, width, cv::DEPTH_8U, 3);
    for (int y = 0; y < height; ++y) {
        auto* row = image.ptr<std::uint8_t>(y);
        for (int x = 0; x < width; ++x) {
            row[x * 3 + 0] = static_cast<std::uint8_t>(x * 255 / (width - 1));
            row[x * 3 + 1] = static_cast<std::uint8_t>(y * 255 / (height - 1));
            row[x * 3 + 2] = static_cast<std::uint8_t>((x + y) * 255 / (width + height - 2));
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

    // 1. Standard 8-bit BGR, grayscale, BGRA, mask, strided ROI
    cv::Mat bgr_image = createBgrGradient(64, 48);
    cv::Mat gray_image(48, 64, cv::DEPTH_8U, 1);
    cv::Mat bgra_image(48, 64, cv::DEPTH_8U, 4);
    cv::Mat mask_image(48, 64, cv::DEPTH_8U, 1);

    for (int y = 0; y < bgr_image.rows; ++y) {
        const auto* src = bgr_image.ptr<std::uint8_t>(y);
        auto* gRow = gray_image.ptr<std::uint8_t>(y);
        auto* mRow = mask_image.ptr<std::uint8_t>(y);
        auto* aRow = bgra_image.ptr<std::uint8_t>(y);
        for (int x = 0; x < bgr_image.cols; ++x) {
            const int gray = (static_cast<int>(src[x * 3]) + src[x * 3 + 1] + src[x * 3 + 2]) / 3;
            gRow[x] = static_cast<std::uint8_t>(gray);
            mRow[x] = gray >= 128 ? 255 : 0;
            aRow[x * 4 + 0] = src[x * 3 + 0];
            aRow[x * 4 + 1] = src[x * 3 + 1];
            aRow[x * 4 + 2] = src[x * 3 + 2];
            aRow[x * 4 + 3] = 192;
        }
    }
    cv::Mat roi_image = bgr_image.roi(8, 6, 32, 24);
    cv::Mat contiguous_roi_image = createBgrGradient(32, 24);

    // 2. Multi-precision: uint16, int16, float32 with NaN/Inf, 2-ch optical flow
    cv::Mat uint16_depth(32, 48, cv::DEPTH_16U, 1);
    cv::Mat int16_signed(32, 48, cv::DEPTH_16S, 1);
    cv::Mat float32_nan_inf(32, 48, cv::DEPTH_32F, 1);
    cv::Mat optical_flow_2ch(32, 48, cv::DEPTH_32F, 2);

    for (int y = 0; y < 32; ++y) {
        auto* u16 = uint16_depth.ptr<std::uint16_t>(y);
        auto* i16 = int16_signed.ptr<std::int16_t>(y);
        auto* f32 = float32_nan_inf.ptr<float>(y);
        auto* flow = optical_flow_2ch.ptr<float>(y);
        for (int x = 0; x < 48; ++x) {
            u16[x] = static_cast<std::uint16_t>((x + y) * 65535 / 78);
            i16[x] = static_cast<std::int16_t>(std::sin(x * 0.2) * 16000.0);
            f32[x] = static_cast<float>(x + y) / 78.0f;
            if (y == 4 && x >= 4 && x < 12) { f32[x] = std::numeric_limits<float>::quiet_NaN(); }
            if (y == 8 && x >= 4 && x < 12) { f32[x] = std::numeric_limits<float>::infinity(); }
            if (y == 12 && x >= 4 && x < 12) { f32[x] = -std::numeric_limits<float>::infinity(); }
            flow[x * 2 + 0] = -static_cast<float>(y - 16) / 4.0f;
            flow[x * 2 + 1] = static_cast<float>(x - 24) / 4.0f;
        }
    }

    // 3. 4D DNN blob (NCHW: [2, 3, 16, 16]) for @slice and @grid Watch operators
    cv::Mat dnn_blob_nchw({2, 3, 16, 16}, cv::DEPTH_32F);
    auto* blobData = reinterpret_cast<float*>(dnn_blob_nchw.data);
    for (int n = 0; n < 2; ++n) {
        for (int c = 0; c < 3; ++c) {
            for (int y = 0; y < 16; ++y) {
                for (int x = 0; x < 16; ++x) {
                    const std::size_t idx = static_cast<std::size_t>(((n * 3 + c) * 16 + y) * 16 + x);
                    blobData[idx] = static_cast<float>((n * 80 + c * 60 + x * 4 + y * 4) % 256) / 255.0f;
                }
            }
        }
    }

    // 4. OpenCV 5 extended depths (CV_16BF & CV_Bool)
    cv::Mat cv5_bf16(16, 16, cv::DEPTH_16BF, 1);
    cv::Mat cv5_bool(16, 16, cv::DEPTH_BOOL, 1);
    for (int y = 0; y < 16; ++y) {
        auto* bf = cv5_bf16.ptr<std::uint16_t>(y);
        auto* bl = cv5_bool.ptr<std::uint8_t>(y);
        for (int x = 0; x < 16; ++x) {
            bf[x] = floatToBfloat16(static_cast<float>(x + y) / 30.0f);
            bl[x] = ((x / 2 + y / 2) % 2 == 0) ? 1 : 0;
        }
    }

    // 5. Smart & raw pointers
    auto sp_mat = std::make_shared<cv::Mat>(contiguous_roi_image);
    auto up_mat = std::make_unique<cv::Mat>(mask_image);
    std::weak_ptr<cv::Mat> wp_mat_live = sp_mat;
    std::weak_ptr<cv::Mat> wp_mat_expired;
    {
        auto temp_sp = std::make_shared<cv::Mat>(contiguous_roi_image);
        wp_mat_expired = temp_sp;
    }
    cv::Mat* ptr_mat = &contiguous_roi_image;

    // 6. OpenCV 3D point clouds
    std::vector<cv::Point3f> cv_pts_vec_f;
    std::array<cv::Point3d, 32> cv_pts_arr_d{};
    for (int i = 0; i < 32; ++i) {
        const double t = i * 0.25;
        cv_pts_vec_f.push_back({static_cast<float>(std::cos(t)), static_cast<float>(std::sin(t)), static_cast<float>(i * 0.08 - 1.2)});
        cv_pts_arr_d[static_cast<std::size_t>(i)] = {std::cos(t) * 2.0, std::sin(t) * 2.0, i * 0.05 - 0.8};
    }

    DebugPipeline debug_pipeline;
    debug_pipeline.current = {bgr_image, mask_image};
    debug_pipeline.history.push_back({contiguous_roi_image, gray_image});
    debug_pipeline.history.push_back({bgra_image, mask_image});

    std::cout << "Image Watch C++ OpenCV fixture is ready; pausing in main.\n"; // BP_CPP_OPENCV_SAMPLE
    if (pause) {
#if defined(_MSC_VER)
        __debugbreak();
#else
        __builtin_trap();
#endif
    }

    return bgr_image.empty() || gray_image.empty() || bgra_image.empty() || mask_image.empty() ||
        roi_image.empty() || contiguous_roi_image.empty() || uint16_depth.empty() ||
        int16_signed.empty() || float32_nan_inf.empty() || optical_flow_2ch.empty() ||
        dnn_blob_nchw.empty() || cv5_bf16.empty() || cv5_bool.empty() ||
        !sp_mat || !up_mat || wp_mat_live.expired() || !wp_mat_expired.expired() || !ptr_mat ||
        cv_pts_vec_f.empty() || cv_pts_arr_d.empty() ||
        debug_pipeline.current.image.empty() || debug_pipeline.history[0].image.empty();
}
