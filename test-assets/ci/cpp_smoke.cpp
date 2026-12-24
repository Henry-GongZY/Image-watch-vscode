#include <array>
#include <cstdint>
#include <iostream>
#include <memory>
#include <string>
#include <vector>

// Minimal ABI-exact replicas of Eigen, LibTorch (c10::TensorImpl), PCL, Open3D,
// Qt5/Qt6 QImage/QVector3D, ROS 2 Image/PointCloud2, OpenCV Point3f/d, and raw
// buffers for self-contained live GDB DAP CI smoke testing.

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

struct alignas(16) PointXYZRGB {
    float x;
    float y;
    float z;
    float padding;
    uint32_t rgba; // BGRA little-endian bytes: [b, g, r, a]
    uint32_t pad[3];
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

int main() {
    // 1. Eigen dynamic column-major float 2x3:
    // Row 0: [10, 20, 30], Row 1: [40, 50, 60]
    std::vector<float> eigen_dyn_buf = { 10.f, 40.f, 20.f, 50.f, 30.f, 60.f };
    Eigen::Matrix<float, -1, -1, 0> eigen_col_dyn;
    eigen_col_dyn.m_storage.m_data = eigen_dyn_buf.data();
    eigen_col_dyn.m_storage.m_rows = 2;
    eigen_col_dyn.m_storage.m_cols = 3;

    // 1b. Eigen 1D line plot (4x1)
    std::vector<float> eigen_1d_buf = { 1.f, 4.f, 2.f, 8.f };
    Eigen::Matrix<float, -1, -1, 0> eigen_line_1d;
    eigen_line_1d.m_storage.m_data = eigen_1d_buf.data();
    eigen_line_1d.m_storage.m_rows = 4;
    eigen_line_1d.m_storage.m_cols = 1;

    // 1c. Eigen 2D scatter plot (3x2 col-major: col0=[10,20,30], col1=[1,2,3])
    std::vector<float> eigen_2d_buf = { 10.f, 20.f, 30.f, 1.f, 2.f, 3.f };
    Eigen::Matrix<float, -1, -1, 0> eigen_scatter_2d;
    eigen_scatter_2d.m_storage.m_data = eigen_2d_buf.data();
    eigen_scatter_2d.m_storage.m_rows = 3;
    eigen_scatter_2d.m_storage.m_cols = 2;

    // 2. LibTorch CPU 4D NCHW float32 tensor [2, 3, 2, 2]
    std::vector<float> torch_buf = {
        1.f, 2.f, 3.f, 4.f,
        10.f, 20.f, 30.f, 40.f,
        100.f, 101.f, 102.f, 103.f,
        5.f, 6.f, 7.f, 8.f,
        50.f, 60.f, 70.f, 80.f,
        200.f, 201.f, 202.f, 203.f
    };
    c10::StorageImpl storage_impl{ { torch_buf.data() } };
    c10::TensorImpl tensor_impl{};
    tensor_impl.storage_.storage_impl_ = &storage_impl;
    tensor_impl.sizes_and_strides_.size_ = 4;
    tensor_impl.sizes_and_strides_.inlineStorage_[0] = 2;
    tensor_impl.sizes_and_strides_.inlineStorage_[1] = 3;
    tensor_impl.sizes_and_strides_.inlineStorage_[2] = 2;
    tensor_impl.sizes_and_strides_.inlineStorage_[3] = 2;
    tensor_impl.sizes_and_strides_.inlineStorage_[5] = 12;
    tensor_impl.sizes_and_strides_.inlineStorage_[6] = 4;
    tensor_impl.sizes_and_strides_.inlineStorage_[7] = 2;
    tensor_impl.sizes_and_strides_.inlineStorage_[8] = 1;
    tensor_impl.storage_offset_ = 0;
    tensor_impl.data_type_.index_ = static_cast<uint16_t>(c10::ScalarType::Float);
    tensor_impl.device_opt_ = { true, { c10::DeviceType::CPU, -1 } };
    at::Tensor torch_batch_nchw{ { &tensor_impl } };

    // 3. PCL PointXYZRGB (2 points)
    pcl::PointCloud<pcl::PointXYZRGB> pcl_rgb;
    pcl_rgb.points.push_back({ 1.0f, 2.0f, 3.0f, 0.f, 0xFF112233U, { 0, 0, 0 } });
    pcl_rgb.points.push_back({ 4.0f, 5.0f, 6.0f, 0.f, 0xFF445566U, { 0, 0, 0 } });
    pcl_rgb.width = 2;

    // 4. Open3D PointCloud (2 points + colors)
    open3d::geometry::PointCloud o3d_pc;
    o3d_pc.points_.push_back({ 0.5, 1.5, 2.5 });
    o3d_pc.points_.push_back({ -0.5, -1.5, 3.5 });
    o3d_pc.colors_.push_back({ 1.0, 0.0, 0.5 });
    o3d_pc.colors_.push_back({ 0.0, 1.0, 0.0 });

    // 5. Raw float32 buffers & uint8 mask for @mem/@diff/@overlay (buf_a also scans as 1D plot)
    std::vector<float> buf_a = { 10.f, 20.f, 30.f, 40.f };
    std::vector<float> buf_b = { 5.f, 10.f, 15.f, 20.f };
    std::vector<uint8_t> buf_mask = { 0, 255, 0, 255 };
    float* raw_a = buf_a.data();
    float* raw_b = buf_b.data();
    uint8_t* mask_u8 = buf_mask.data();

    // 6. QImage (Format_RGB888 = 13) + smart pointers (shared/unique/live weak/expired weak)
    std::vector<uint8_t> qimg_buf = { 10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120 };
    QImageData qimg_data{ 2, 2, 6, 13, qimg_buf.data() };
    QImage qt_img{ &qimg_data };
    auto sp_qimg = std::make_shared<QImage>(QImage{ &qimg_data });
    auto up_qimg = std::make_unique<QImage>(QImage{ &qimg_data });
    std::weak_ptr<QImage> wp_qimg_live = sp_qimg;
    std::weak_ptr<QImage> wp_qimg_expired;
    {
        auto temp_sp = std::make_shared<QImage>(QImage{ &qimg_data });
        wp_qimg_expired = temp_sp;
    }

    // 7. ROS 2 sensor_msgs::msg::Image (rgb8 2x2)
    sensor_msgs::msg::Image ros_img;
    ros_img.width = 2;
    ros_img.height = 2;
    ros_img.encoding = "rgb8";
    ros_img.is_bigendian = 0;
    ros_img.step = 6;
    ros_img.data = { 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12 };

    // 8. std::vector<cv::Point3f> & std::array<cv::Point3d, 2>
    std::vector<cv::Point3f> cv_pts_vec = { { 1.f, 2.f, 3.f }, { 4.f, 5.f, 6.f } };
    std::array<cv::Point3d, 2> cv_pts_arr = { { { -1.0, -2.0, -3.0 }, { 7.0, 8.0, 9.0 } } };

    // 9. Qt5 QVector<QVector3D> & Qt6 QList<QVector3D>
    QVectorQt5Buffer<QVector3D, 2> qvec5_storage{ { 2, 0, static_cast<int64_t>(sizeof(QArrayDataQt5)) }, { { 1.f, 2.f, 3.f }, { 4.f, 5.f, 6.f } } };
    QVector<QVector3D> qt5_vec3d{ &qvec5_storage.header };
    QVector3D qt6_items[2] = { { 7.f, 8.f, 9.f }, { 10.f, 11.f, 12.f } };
    QList<QVector3D> qt6_list3d{ { qt6_items, 2 } };

    // 10. ROS 2 sensor_msgs::msg::PointCloud2 (2 points: XYZ float32 + packed RGB uint32)
    sensor_msgs::msg::PointCloud2 ros_pc2;
    ros_pc2.width = 2;
    ros_pc2.height = 1;
    ros_pc2.is_bigendian = 0;
    ros_pc2.point_step = 16;
    ros_pc2.row_step = 32;
    ros_pc2.fields = {
        { "x", 0, 7, 1 },
        { "y", 4, 7, 1 },
        { "z", 8, 7, 1 },
        { "rgb", 12, 6, 1 }
    };
    ros_pc2.data.resize(32, 0);
    auto write_f32 = [&](size_t off, float v) {
        const auto* p = reinterpret_cast<const uint8_t*>(&v);
        for (size_t i = 0; i < 4; ++i) { ros_pc2.data[off + i] = p[i]; }
    };
    auto write_u32 = [&](size_t off, uint32_t v) {
        const auto* p = reinterpret_cast<const uint8_t*>(&v);
        for (size_t i = 0; i < 4; ++i) { ros_pc2.data[off + i] = p[i]; }
    };
    write_f32(0, 1.f); write_f32(4, 2.f); write_f32(8, 3.f); write_u32(12, 0x00FF2244U);
    write_f32(16, 4.f); write_f32(20, 5.f); write_f32(24, 6.f); write_u32(28, 0x00112233U);

    // 11. C++ curves: vector smart/raw pointers, C arrays, Qt scalar/polygon/QVector2D
    auto sp_vec_f = std::make_shared<std::vector<float>>(buf_a);
    std::weak_ptr<std::vector<float>> wp_vec_f_live = sp_vec_f;
    std::weak_ptr<std::vector<float>> wp_vec_f_expired;
    {
        auto temp_vec = std::make_shared<std::vector<float>>(buf_a);
        wp_vec_f_expired = temp_vec;
    }
    std::vector<float>* ptr_vec_f = &buf_a;

    float c_arr_1d[4] = { 1.5f, 2.5f, 3.5f, 4.5f };
    float (*ptr_c_arr)[4] = &c_arr_1d;
    std::shared_ptr<float[4]> sp_c_arr(new float[4]{ 1.5f, 2.5f, 3.5f, 4.5f });
    char c_str[8] = "hello";

    QVectorQt5Buffer<double, 3> qvec5_d_storage{ { 3, 0, static_cast<int64_t>(sizeof(QArrayDataQt5)) }, { 0.5, 1.5, 2.5 } };
    QVector<double> qt5_vec_d{ &qvec5_d_storage.header };
    float qt6_f_items[3] = { -2.f, 0.f, 4.f };
    QList<float> qt6_list_f{ { qt6_f_items, 3 } };

    QVectorQt5Buffer<QPointF, 3> qpoly_storage{ { 3, 0, static_cast<int64_t>(sizeof(QArrayDataQt5)) }, { { 0.0, 1.0 }, { 10.0, 11.0 }, { 20.0, 21.0 } } };
    QPolygonF qt_poly;
    qt_poly.d = &qpoly_storage.header;
    auto sp_poly = std::make_shared<QPolygonF>(qt_poly);

    QVectorQt5Buffer<QVector2D, 2> qvec5_2d_storage{ { 2, 0, static_cast<int64_t>(sizeof(QArrayDataQt5)) }, { { 1.f, 2.f }, { 3.f, 4.f } } };
    QVector<QVector2D> qt5_vec2d{ &qvec5_2d_storage.header };
    QVector2D qt6_2d_items[2] = { { 5.f, 6.f }, { 7.f, 8.f } };
    QList<QVector2D> qt6_list2d{ { qt6_2d_items, 2 } };

    std::cout << "CI_CPP_SMOKE_READY\n"; // BP_CI_CPP_SMOKE
    return (eigen_col_dyn.m_storage.m_rows +
            eigen_line_1d.m_storage.m_rows +
            eigen_scatter_2d.m_storage.m_rows +
            static_cast<int64_t>(torch_batch_nchw.impl_.target_->sizes_and_strides_.size_) +
            static_cast<int64_t>(pcl_rgb.points.size() + o3d_pc.points_.size()) +
            static_cast<int64_t>(raw_a[0] + raw_b[0] + mask_u8[1]) +
            qt_img.d->width + sp_qimg->d->width + up_qimg->d->width +
            (wp_qimg_live.expired() ? 0 : 1) + (wp_qimg_expired.expired() ? 1 : 0) +
            static_cast<int64_t>(ros_img.width + cv_pts_vec.size() + cv_pts_arr.size()) +
            qt5_vec3d.d->size + qt6_list3d.d.size + static_cast<int64_t>(ros_pc2.width) +
            static_cast<int64_t>(sp_vec_f->size() + (wp_vec_f_live.expired() ? 0 : 1) + (wp_vec_f_expired.expired() ? 1 : 0) + ptr_vec_f->size()) +
            static_cast<int64_t>(c_arr_1d[0] + (*ptr_c_arr)[0] + sp_c_arr[0] + c_str[0]) +
            qt5_vec_d.d->size + qt6_list_f.d.size + qt_poly.d->size + sp_poly->d->size +
            qt5_vec2d.d->size + qt6_list2d.d.size) > 0 ? 0 : 1;
}
