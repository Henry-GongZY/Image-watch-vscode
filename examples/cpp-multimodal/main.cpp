#include <array>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <iostream>
#include <limits>
#include <memory>
#include <string>
#include <vector>

// Zero-dependency, ABI-exact replicas of Eigen, LibTorch (c10::TensorImpl),
// Qt5/Qt6, ROS 2 sensor_msgs, PCL, Open3D, and OpenCV Point3 types so every
// C++ modality in Image Watch can be debugged offline without SDK installs.

namespace Eigen {

template <typename T, int Rows, int Cols, int Options>
struct DenseStorage {
    T* m_data;
    int64_t m_rows;
    int64_t m_cols;
};

template <typename Scalar, int Rows, int Cols, int Options = 0>
class Matrix {
public:
    DenseStorage<Scalar, Rows, Cols, Options> m_storage;
};

template <typename Scalar, int Rows, int Cols, int Options = 0>
class Array {
public:
    DenseStorage<Scalar, Rows, Cols, Options> m_storage;
};

} // namespace Eigen

namespace c10 {

enum class ScalarType : int8_t {
    Byte = 0,
    Char = 1,
    Short = 2,
    Int = 3,
    Long = 4,
    Half = 5,
    Float = 6,
    Double = 7
};

enum class DeviceType : int8_t {
    CPU = 0,
    CUDA = 1
};

struct TypeMeta {
    uint16_t index_;
};

struct Device {
    DeviceType type_;
    int8_t index_;
};

struct DeviceOpt {
    bool has_value_;
    Device device_;
};

struct SizesAndStrides {
    size_t size_;
    int64_t inlineStorage_[10];
};

struct DataPtr {
    void* data_;
};

struct StorageImpl {
    DataPtr data_ptr_;
};

struct Storage {
    StorageImpl* storage_impl_;
};

struct TensorImpl {
    Storage storage_;
    SizesAndStrides sizes_and_strides_;
    int64_t storage_offset_;
    TypeMeta data_type_;
    DeviceOpt device_opt_;
};

template <typename T>
struct intrusive_ptr {
    T* target_;
};

} // namespace c10

namespace at {
class Tensor {
public:
    c10::intrusive_ptr<c10::TensorImpl> impl_;
};
} // namespace at

namespace cv {

template <typename T>
struct Point3_ {
    T x;
    T y;
    T z;
};

using Point3f = Point3_<float>;
using Point3d = Point3_<double>;

} // namespace cv

namespace pcl {

struct PointXYZ {
    float x;
    float y;
    float z;
    float padding;
};

struct alignas(16) PointXYZRGB {
    float x;
    float y;
    float z;
    float padding;
    uint32_t rgba; // BGRA little-endian bytes: [b, g, r, a]
    uint32_t pad[3];
};

struct alignas(16) PointXYZI {
    float x;
    float y;
    float z;
    float padding;
    float intensity;
    float pad[3];
};

template <typename PointT>
class PointCloud {
public:
    std::vector<PointT> points;
    uint32_t width = 0;
    uint32_t height = 1;
};

} // namespace pcl

namespace open3d {
namespace geometry {

struct Vec3d {
    double x;
    double y;
    double z;
};

class PointCloud {
public:
    std::vector<Vec3d> points_;
    std::vector<Vec3d> colors_;
};

} // namespace geometry
} // namespace open3d

struct QImageData {
    int width;
    int height;
    int bytes_per_line;
    int format;
    uint8_t* data;
};

class QImage {
public:
    QImageData* d;
};

struct QVector2D {
    float xp;
    float yp;
};

struct QPointF {
    double xp;
    double yp;
};

struct QVector3D {
    float xp;
    float yp;
    float zp;
};

struct QArrayDataQt5 {
    int size;
    int pad;
    int64_t offset;
};

template <typename T, size_t N>
struct QVectorQt5Buffer {
    QArrayDataQt5 header;
    T items[N];
};

template <typename T>
class QVector {
public:
    QArrayDataQt5* d;
};

class QPolygonF : public QVector<QPointF> {};

template <typename T>
struct QArrayDataPointerQt6 {
    T* ptr;
    int64_t size;
};

template <typename T>
class QList {
public:
    QArrayDataPointerQt6<T> d;
};

namespace sensor_msgs {
namespace msg {

struct PointField {
    std::string name;
    uint32_t offset;
    uint8_t datatype;
    uint32_t count;
};

struct Image {
    uint32_t height;
    uint32_t width;
    std::string encoding;
    uint8_t is_bigendian;
    uint32_t step;
    std::vector<uint8_t> data;
};

struct PointCloud2 {
    uint32_t height;
    uint32_t width;
    std::vector<PointField> fields;
    uint8_t is_bigendian;
    uint32_t point_step;
    uint32_t row_step;
    std::vector<uint8_t> data;
};

} // namespace msg
} // namespace sensor_msgs

namespace {

void writeF32Le(std::vector<uint8_t>& buf, size_t offset, float v) {
    std::memcpy(buf.data() + offset, &v, sizeof(v));
}

void writeU32Le(std::vector<uint8_t>& buf, size_t offset, uint32_t v) {
    std::memcpy(buf.data() + offset, &v, sizeof(v));
}

void printWatchCheatSheet() {
    std::cout << "=== Image Watch C++ Multi-Modal Sample ===\n"
              << "Try Watch expressions at the breakpoint:\n"
              << "  @mem(raw_frame_a, float32, 1, 32, 24)\n"
              << "  @mem(raw_rgb_strided, u8, rgb, 32, 24, 128)\n"
              << "  @diff(@mem(raw_frame_a, f32, 1, 32, 24), @mem(raw_frame_b, f32, 1, 32, 24))\n"
              << "  @overlay(@mem(raw_frame_a, f32, 1, 32, 24), @mem(raw_seg_mask, u8, 1, 32, 24), 0.45)\n"
              << "  @slice(torch_batch_nchw, 1)\n"
              << "  @grid(torch_batch_nchw, 2, 2)\n"
              << "  @norm(@diff(eigen_img_col, eigen_array_row))\n";
}

} // namespace

int main(int argc, char** argv) {
    bool noBreak = false;
    for (int i = 1; i < argc; ++i) {
        if (std::string(argv[i]) == "--no-break") {
            noBreak = true;
        }
    }

    constexpr double kPi = 3.14159265358979323846;

    // -------------------------------------------------------------------------
    // 1. Eigen: 2D images (ColMajor Matrix & RowMajor Array), 1D line, 2D scatter
    // -------------------------------------------------------------------------
    constexpr int kEigH = 16;
    constexpr int kEigW = 24;
    std::vector<float> eig_col_buf(kEigH * kEigW);
    std::vector<float> eig_row_buf(kEigH * kEigW);
    for (int y = 0; y < kEigH; ++y) {
        for (int x = 0; x < kEigW; ++x) {
            const float fx = static_cast<float>(x) / static_cast<float>(kEigW - 1);
            const float fy = static_cast<float>(y) / static_cast<float>(kEigH - 1);
            const float val = std::sin(fx * 6.0f) * std::cos(fy * 4.0f) * 50.0f + 50.0f;
            eig_col_buf[x * kEigH + y] = val; // ColMajor
            eig_row_buf[y * kEigW + x] = val * 0.9f + (x == y ? 12.0f : 0.0f); // RowMajor (Options=1)
        }
    }
    Eigen::Matrix<float, -1, -1, 0> eigen_img_col;
    eigen_img_col.m_storage = { eig_col_buf.data(), kEigH, kEigW };

    Eigen::Array<float, -1, -1, 1> eigen_array_row;
    eigen_array_row.m_storage = { eig_row_buf.data(), kEigH, kEigW };

    auto sp_eigen_img = std::make_shared<Eigen::Matrix<float, -1, -1, 0>>(eigen_img_col);
    auto up_eigen_img = std::make_unique<Eigen::Matrix<float, -1, -1, 0>>(eigen_img_col);
    std::weak_ptr<Eigen::Matrix<float, -1, -1, 0>> wp_eigen_live = sp_eigen_img;
    std::weak_ptr<Eigen::Matrix<float, -1, -1, 0>> wp_eigen_expired;
    {
        auto tmp = std::make_shared<Eigen::Matrix<float, -1, -1, 0>>(eigen_img_col);
        wp_eigen_expired = tmp;
    }
    Eigen::Matrix<float, -1, -1, 0>* ptr_eigen_img = &eigen_img_col;

    // 1D line plot (cols == 1)
    std::vector<float> eig_1d_buf(48);
    for (size_t i = 0; i < eig_1d_buf.size(); ++i) {
        const float t = static_cast<float>(i) / 47.0f;
        eig_1d_buf[i] = std::exp(-2.2f * t) * std::sin(t * static_cast<float>(6.0 * kPi));
    }
    Eigen::Matrix<float, -1, -1, 0> eigen_line_1d;
    eigen_line_1d.m_storage = { eig_1d_buf.data(), static_cast<int64_t>(eig_1d_buf.size()), 1 };

    // 2D scatter plot (cols == 2, col-major spiral: col0=X, col1=Y)
    constexpr int kScatterN = 36;
    std::vector<float> eig_2d_buf(kScatterN * 2);
    for (int i = 0; i < kScatterN; ++i) {
        const float a = static_cast<float>(i) * 0.35f;
        const float r = 0.2f + 0.05f * static_cast<float>(i);
        eig_2d_buf[i] = r * std::cos(a);
        eig_2d_buf[kScatterN + i] = r * std::sin(a);
    }
    Eigen::Matrix<float, -1, -1, 0> eigen_scatter_2d;
    eigen_scatter_2d.m_storage = { eig_2d_buf.data(), kScatterN, 2 };

    // -------------------------------------------------------------------------
    // 2. LibTorch: CPU 4D NCHW tensor [2, 3, 8, 8] + CUDA skip fixture
    // -------------------------------------------------------------------------
    constexpr int64_t kN = 2, kC = 3, kH = 8, kW = 8;
    std::vector<float> torch_buf(static_cast<size_t>(kN * kC * kH * kW));
    for (int64_t n = 0; n < kN; ++n) {
        for (int64_t c = 0; c < kC; ++c) {
            for (int64_t y = 0; y < kH; ++y) {
                for (int64_t x = 0; x < kW; ++x) {
                    const size_t idx = static_cast<size_t>(((n * kC + c) * kH + y) * kW + x);
                    const float base = static_cast<float>(x * 20 + y * 14) / 255.0f;
                    torch_buf[idx] = n == 0
                        ? (c == 0 ? base : (c == 1 ? 1.0f - base : 0.25f + 0.5f * base))
                        : (c == 2 ? base : (c == 0 ? 0.8f - 0.6f * base : static_cast<float>((x + y) % 2)));
                }
            }
        }
    }
    c10::StorageImpl storage_cpu{ { torch_buf.data() } };
    c10::TensorImpl tensor_cpu_impl{};
    tensor_cpu_impl.storage_.storage_impl_ = &storage_cpu;
    tensor_cpu_impl.sizes_and_strides_.size_ = 4;
    tensor_cpu_impl.sizes_and_strides_.inlineStorage_[0] = kN;
    tensor_cpu_impl.sizes_and_strides_.inlineStorage_[1] = kC;
    tensor_cpu_impl.sizes_and_strides_.inlineStorage_[2] = kH;
    tensor_cpu_impl.sizes_and_strides_.inlineStorage_[3] = kW;
    tensor_cpu_impl.sizes_and_strides_.inlineStorage_[5] = kC * kH * kW;
    tensor_cpu_impl.sizes_and_strides_.inlineStorage_[6] = kH * kW;
    tensor_cpu_impl.sizes_and_strides_.inlineStorage_[7] = kW;
    tensor_cpu_impl.sizes_and_strides_.inlineStorage_[8] = 1;
    tensor_cpu_impl.storage_offset_ = 0;
    tensor_cpu_impl.data_type_.index_ = static_cast<uint16_t>(c10::ScalarType::Float);
    tensor_cpu_impl.device_opt_ = { true, { c10::DeviceType::CPU, -1 } };
    at::Tensor torch_batch_nchw{ { &tensor_cpu_impl } };

    // CUDA tensor fixture: must be safely skipped by LibTorch CPU extractor
    c10::StorageImpl storage_cuda{ { torch_buf.data() } };
    c10::TensorImpl tensor_cuda_impl = tensor_cpu_impl;
    tensor_cuda_impl.storage_.storage_impl_ = &storage_cuda;
    tensor_cuda_impl.device_opt_ = { true, { c10::DeviceType::CUDA, 0 } };
    at::Tensor torch_cuda_skip{ { &tensor_cuda_impl } };

    // -------------------------------------------------------------------------
    // 3. Qt5 / Qt6: QImage + smart pointers, QVector3D, QVector/QList, QPolygonF
    // -------------------------------------------------------------------------
    constexpr int kQtW = 24, kQtH = 16;
    std::vector<uint8_t> qimg_buf(static_cast<size_t>(kQtW * kQtH * 3));
    for (int y = 0; y < kQtH; ++y) {
        for (int x = 0; x < kQtW; ++x) {
            const size_t idx = static_cast<size_t>((y * kQtW + x) * 3);
            qimg_buf[idx + 0] = static_cast<uint8_t>(x * 255 / (kQtW - 1));
            qimg_buf[idx + 1] = static_cast<uint8_t>(y * 255 / (kQtH - 1));
            qimg_buf[idx + 2] = static_cast<uint8_t>(((x / 4 + y / 4) % 2) ? 220 : 40);
        }
    }
    QImageData qimg_data{ kQtW, kQtH, kQtW * 3, 13 /* Format_RGB888 */, qimg_buf.data() };
    QImage qt_img{ &qimg_data };
    auto sp_qimg = std::make_shared<QImage>(qt_img);
    auto up_qimg = std::make_unique<QImage>(qt_img);
    std::weak_ptr<QImage> wp_qimg_live = sp_qimg;
    std::weak_ptr<QImage> wp_qimg_expired;
    {
        auto tmp = std::make_shared<QImage>(qt_img);
        wp_qimg_expired = tmp;
    }
    QImage* ptr_qimg = &qt_img;

    // Qt5 QVector<QVector3D> & Qt6 QList<QVector3D>
    constexpr size_t kQtPts = 24;
    QVectorQt5Buffer<QVector3D, kQtPts> qvec5_3d_buf{};
    qvec5_3d_buf.header = { static_cast<int>(kQtPts), 0, static_cast<int64_t>(sizeof(QArrayDataQt5)) };
    QVector3D qt6_3d_items[kQtPts]{};
    for (size_t i = 0; i < kQtPts; ++i) {
        const float t = static_cast<float>(i) * 0.35f;
        qvec5_3d_buf.items[i] = { std::cos(t), std::sin(t), static_cast<float>(i) * 0.08f };
        qt6_3d_items[i] = { 1.5f + 0.8f * std::cos(t), 0.8f * std::sin(t), static_cast<float>(i) * 0.06f };
    }
    QVector<QVector3D> qt5_vec3d{ &qvec5_3d_buf.header };
    QList<QVector3D> qt6_list3d{ { qt6_3d_items, static_cast<int64_t>(kQtPts) } };

    // Qt5 QVector<double> & Qt6 QList<float> (1D curves)
    QVectorQt5Buffer<double, 16> qvec5_d_buf{};
    qvec5_d_buf.header = { 16, 0, static_cast<int64_t>(sizeof(QArrayDataQt5)) };
    float qt6_f_items[16]{};
    for (int i = 0; i < 16; ++i) {
        qvec5_d_buf.items[i] = std::sin(static_cast<double>(i) * 0.45);
        qt6_f_items[i] = std::cos(static_cast<float>(i) * 0.45f) * 2.0f;
    }
    QVector<double> qt5_vec_d{ &qvec5_d_buf.header };
    QList<float> qt6_list_f{ { qt6_f_items, 16 } };

    // Qt QPolygonF + QVector<QVector2D> + QList<QVector2D> (2D scatter)
    QVectorQt5Buffer<QPointF, 12> qpoly_buf{};
    qpoly_buf.header = { 12, 0, static_cast<int64_t>(sizeof(QArrayDataQt5)) };
    for (int i = 0; i < 12; ++i) {
        const double a = static_cast<double>(i) * (2.0 * kPi / 12.0);
        qpoly_buf.items[i] = { std::cos(a) * 5.0, std::sin(a) * 3.0 };
    }
    QPolygonF qt_poly;
    qt_poly.d = &qpoly_buf.header;
    auto sp_poly = std::make_shared<QPolygonF>(qt_poly);

    QVectorQt5Buffer<QVector2D, 12> qvec5_2d_buf{};
    qvec5_2d_buf.header = { 12, 0, static_cast<int64_t>(sizeof(QArrayDataQt5)) };
    QVector2D qt6_2d_items[12]{};
    for (int i = 0; i < 12; ++i) {
        const float a = static_cast<float>(i) * 0.5f;
        qvec5_2d_buf.items[i] = { std::sin(2.0f * a), std::cos(3.0f * a) };
        qt6_2d_items[i] = { static_cast<float>(i) * 0.5f, std::sin(a) * 2.0f };
    }
    QVector<QVector2D> qt5_vec2d{ &qvec5_2d_buf.header };
    QList<QVector2D> qt6_list2d{ { qt6_2d_items, 12 } };

    // -------------------------------------------------------------------------
    // 4. ROS 2 sensor_msgs: Image (rgb8 + big-endian mono16) & PointCloud2
    // -------------------------------------------------------------------------
    sensor_msgs::msg::Image ros_img_rgb;
    ros_img_rgb.width = 16;
    ros_img_rgb.height = 12;
    ros_img_rgb.encoding = "rgb8";
    ros_img_rgb.is_bigendian = 0;
    ros_img_rgb.step = 16 * 3;
    ros_img_rgb.data.resize(ros_img_rgb.step * ros_img_rgb.height);
    for (uint32_t y = 0; y < ros_img_rgb.height; ++y) {
        for (uint32_t x = 0; x < ros_img_rgb.width; ++x) {
            const size_t idx = static_cast<size_t>(y * ros_img_rgb.step + x * 3);
            ros_img_rgb.data[idx + 0] = static_cast<uint8_t>(x * 16);
            ros_img_rgb.data[idx + 1] = static_cast<uint8_t>(y * 21);
            ros_img_rgb.data[idx + 2] = static_cast<uint8_t>((x + y) * 8);
        }
    }

    sensor_msgs::msg::Image ros_img_be;
    ros_img_be.width = 16;
    ros_img_be.height = 12;
    ros_img_be.encoding = "mono16";
    ros_img_be.is_bigendian = 1;
    ros_img_be.step = 16 * 2;
    ros_img_be.data.resize(ros_img_be.step * ros_img_be.height);
    for (uint32_t y = 0; y < ros_img_be.height; ++y) {
        for (uint32_t x = 0; x < ros_img_be.width; ++x) {
            const uint16_t v = static_cast<uint16_t>((y * 16 + x) * 200);
            const size_t idx = static_cast<size_t>(y * ros_img_be.step + x * 2);
            ros_img_be.data[idx + 0] = static_cast<uint8_t>((v >> 8) & 0xFF);
            ros_img_be.data[idx + 1] = static_cast<uint8_t>(v & 0xFF);
        }
    }

    constexpr uint32_t kRosPts = 32;
    sensor_msgs::msg::PointCloud2 ros_pc2;
    ros_pc2.width = kRosPts;
    ros_pc2.height = 1;
    ros_pc2.is_bigendian = 0;
    ros_pc2.point_step = 16;
    ros_pc2.row_step = kRosPts * 16;
    ros_pc2.fields = {
        { "x", 0, 7, 1 },
        { "y", 4, 7, 1 },
        { "z", 8, 7, 1 },
        { "rgb", 12, 6, 1 }
    };
    ros_pc2.data.resize(ros_pc2.row_step, 0);
    for (uint32_t i = 0; i < kRosPts; ++i) {
        const float a = static_cast<float>(i) * 0.4f;
        const size_t base = static_cast<size_t>(i) * 16;
        writeF32Le(ros_pc2.data, base + 0, 2.0f * std::cos(a));
        writeF32Le(ros_pc2.data, base + 4, 2.0f * std::sin(a));
        writeF32Le(ros_pc2.data, base + 8, static_cast<float>(i) * 0.08f);
        const uint32_t r = static_cast<uint32_t>(i * 7);
        const uint32_t g = static_cast<uint32_t>(255 - i * 7);
        const uint32_t b = 180U;
        writeU32Le(ros_pc2.data, base + 12, (r << 16) | (g << 8) | b);
    }

    // -------------------------------------------------------------------------
    // 5. PCL (XYZ, XYZRGB, XYZI), Open3D, and OpenCV Point3 containers
    // -------------------------------------------------------------------------
    constexpr size_t kCloudN = 64;
    pcl::PointCloud<pcl::PointXYZ> pcl_xyz;
    pcl::PointCloud<pcl::PointXYZRGB> pcl_rgb;
    pcl::PointCloud<pcl::PointXYZI> pcl_xyzi;
    open3d::geometry::PointCloud o3d_pc;
    std::vector<cv::Point3f> cv_pts_vec_f;
    std::array<cv::Point3d, 4> cv_pts_arr_d = {{
        { -1.0, -1.0, 0.0 },
        { 1.0, -1.0, 0.5 },
        { 1.0, 1.0, 1.0 },
        { -1.0, 1.0, 1.5 }
    }};

    for (size_t i = 0; i < kCloudN; ++i) {
        const float u = static_cast<float>(i) / static_cast<float>(kCloudN - 1);
        const float angle = u * static_cast<float>(6.0 * kPi);
        const float x = (1.2f + 0.4f * u) * std::cos(angle);
        const float y = (1.2f + 0.4f * u) * std::sin(angle);
        const float z = u * 2.5f - 1.25f;
        pcl_xyz.points.push_back({ x, y, z, 0.0f });
        const uint32_t r = static_cast<uint32_t>(u * 255.0f);
        const uint32_t g = static_cast<uint32_t>((1.0f - u) * 255.0f);
        const uint32_t b = 128U;
        pcl_rgb.points.push_back({ x + 0.2f, y, z, 0.0f, 0xFF000000U | (r << 16) | (g << 8) | b, { 0, 0, 0 } });
        pcl_xyzi.points.push_back({ x - 0.2f, y, z, 0.0f, u * 100.0f, { 0, 0, 0 } });
        o3d_pc.points_.push_back({ static_cast<double>(x), static_cast<double>(y), static_cast<double>(z) });
        o3d_pc.colors_.push_back({ static_cast<double>(u), static_cast<double>(1.0f - u), 0.65 });
        cv_pts_vec_f.push_back({ x, y, z });
    }
    pcl_xyz.width = static_cast<uint32_t>(kCloudN);
    pcl_rgb.width = static_cast<uint32_t>(kCloudN);
    pcl_xyzi.width = static_cast<uint32_t>(kCloudN);
    auto sp_pcl = std::make_shared<pcl::PointCloud<pcl::PointXYZRGB>>(pcl_rgb);
    auto sp_o3d = std::make_shared<open3d::geometry::PointCloud>(o3d_pc);

    // -------------------------------------------------------------------------
    // 6. Raw memory buffers for @mem / @diff / @overlay (incl. strided RGB)
    // -------------------------------------------------------------------------
    constexpr int kRawW = 32, kRawH = 24, kRawStride = 128;
    std::vector<float> buf_frame_a(static_cast<size_t>(kRawW * kRawH));
    std::vector<float> buf_frame_b(static_cast<size_t>(kRawW * kRawH));
    std::vector<uint8_t> buf_seg_mask(static_cast<size_t>(kRawW * kRawH), 0);
    std::vector<uint8_t> buf_rgb_strided(static_cast<size_t>(kRawStride * kRawH), 0xCC);
    for (int y = 0; y < kRawH; ++y) {
        for (int x = 0; x < kRawW; ++x) {
            const size_t idx = static_cast<size_t>(y * kRawW + x);
            const float dx = static_cast<float>(x - kRawW / 2);
            const float dy = static_cast<float>(y - kRawH / 2);
            const float r = std::sqrt(dx * dx + dy * dy);
            buf_frame_a[idx] = std::sin(r * 0.6f) * 0.5f + 0.5f;
            buf_frame_b[idx] = buf_frame_a[idx] + (r < 7.0f ? 0.2f : -0.05f);
            buf_seg_mask[idx] = r < 7.0f ? 255 : (r < 11.0f ? 128 : 0);

            const size_t rowBase = static_cast<size_t>(y * kRawStride + x * 3);
            buf_rgb_strided[rowBase + 0] = static_cast<uint8_t>(x * 8);
            buf_rgb_strided[rowBase + 1] = static_cast<uint8_t>(y * 10);
            buf_rgb_strided[rowBase + 2] = static_cast<uint8_t>(r < 8.0f ? 240 : 30);
        }
    }
    float* raw_frame_a = buf_frame_a.data();
    float* raw_frame_b = buf_frame_b.data();
    uint8_t* raw_seg_mask = buf_seg_mask.data();
    uint8_t* raw_rgb_strided = buf_rgb_strided.data();

    // -------------------------------------------------------------------------
    // 7. Curves: std::vector, std::array, C arrays, smart/weak/raw ptrs, char[]
    // -------------------------------------------------------------------------
    std::vector<float> vec_signal_f(64);
    std::array<double, 64> arr_signal_d{};
    float c_arr_1d[64]{};
    for (size_t i = 0; i < 64; ++i) {
        const float t = static_cast<float>(i) / 63.0f;
        vec_signal_f[i] = (i >= 28 && i <= 31)
            ? std::numeric_limits<float>::quiet_NaN()
            : std::sin(t * static_cast<float>(4.0 * kPi));
        arr_signal_d[i] = std::cos(static_cast<double>(t) * 6.0 * kPi) * 0.8;
        c_arr_1d[i] = static_cast<float>(i) * 0.1f + 0.5f * std::sin(static_cast<float>(i) * 0.5f);
    }
    float (*ptr_c_arr)[64] = &c_arr_1d;
    std::shared_ptr<float[64]> sp_c_arr(new float[64]{});
    std::copy(std::begin(c_arr_1d), std::end(c_arr_1d), sp_c_arr.get());

    auto sp_vec_f = std::make_shared<std::vector<float>>(vec_signal_f);
    auto up_vec_f = std::make_unique<std::vector<float>>(vec_signal_f);
    std::weak_ptr<std::vector<float>> wp_vec_live = sp_vec_f;
    std::weak_ptr<std::vector<float>> wp_vec_expired;
    {
        auto tmp = std::make_shared<std::vector<float>>(vec_signal_f);
        wp_vec_expired = tmp;
    }
    std::vector<float>* ptr_vec_f = &vec_signal_f;
    char c_string_ignored[32] = "not_a_numeric_plot_curve";

    if (!noBreak) {
        printWatchCheatSheet();
    }
    std::cout << "CPP_MULTIMODAL_READY" << std::endl; // BP_CPP_MULTIMODAL_SAMPLE

    const int64_t check =
        eigen_img_col.m_storage.m_rows + eigen_array_row.m_storage.m_rows +
        eigen_line_1d.m_storage.m_rows + eigen_scatter_2d.m_storage.m_rows +
        sp_eigen_img->m_storage.m_rows + up_eigen_img->m_storage.m_rows +
        (wp_eigen_live.expired() ? 0 : 1) + (wp_eigen_expired.expired() ? 1 : 0) +
        ptr_eigen_img->m_storage.m_rows +
        static_cast<int64_t>(torch_batch_nchw.impl_.target_->sizes_and_strides_.size_) +
        static_cast<int64_t>(torch_cuda_skip.impl_.target_->device_opt_.device_.type_) +
        qt_img.d->width + sp_qimg->d->width + up_qimg->d->width + ptr_qimg->d->width +
        (wp_qimg_live.expired() ? 0 : 1) + (wp_qimg_expired.expired() ? 1 : 0) +
        qt5_vec3d.d->size + qt6_list3d.d.size + qt5_vec_d.d->size + qt6_list_f.d.size +
        qt_poly.d->size + sp_poly->d->size + qt5_vec2d.d->size + qt6_list2d.d.size +
        static_cast<int64_t>(ros_img_rgb.width + ros_img_be.width + ros_pc2.width) +
        static_cast<int64_t>(pcl_xyz.points.size() + pcl_rgb.points.size() + pcl_xyzi.points.size() +
                             o3d_pc.points_.size() + sp_pcl->points.size() + sp_o3d->points_.size() +
                             cv_pts_vec_f.size() + cv_pts_arr_d.size()) +
        static_cast<int64_t>(raw_frame_a[0] + raw_frame_b[0] + raw_seg_mask[0] + raw_rgb_strided[0]) +
        static_cast<int64_t>(vec_signal_f.size() + arr_signal_d.size() +
                             c_arr_1d[0] + (*ptr_c_arr)[0] + sp_c_arr[0] +
                             sp_vec_f->size() + up_vec_f->size() + ptr_vec_f->size() +
                             (wp_vec_live.expired() ? 0 : 1) + (wp_vec_expired.expired() ? 1 : 0) +
                             c_string_ignored[0]);
    return check > 0 ? 0 : 1;
}
