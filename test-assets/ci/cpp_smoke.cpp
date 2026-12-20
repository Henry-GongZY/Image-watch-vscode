#include <cstdint>
#include <iostream>
#include <vector>

// Minimal ABI-exact replicas of Eigen, LibTorch (c10::TensorImpl), PCL, Open3D,
// and raw image/mask buffers for self-contained live GDB DAP CI smoke testing.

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

int main() {
    // 1. Eigen dynamic column-major float 2x3:
    // Row 0: [10, 20, 30], Row 1: [40, 50, 60]
    std::vector<float> eigen_dyn_buf = { 10.f, 40.f, 20.f, 50.f, 30.f, 60.f };
    Eigen::Matrix<float, -1, -1, 0> eigen_col_dyn;
    eigen_col_dyn.m_storage.m_data = eigen_dyn_buf.data();
    eigen_col_dyn.m_storage.m_rows = 2;
    eigen_col_dyn.m_storage.m_cols = 3;

    // 2. LibTorch CPU 4D NCHW float32 tensor [2, 3, 2, 2]
    // Batch 0 values: 1..4 / 10..40 / 100..103
    // Batch 1 values: 5..8 / 50..80 / 200..203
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

    // 5. Raw float32 buffers & uint8 mask for @mem/@diff/@overlay
    std::vector<float> buf_a = { 10.f, 20.f, 30.f, 40.f };
    std::vector<float> buf_b = { 5.f, 10.f, 15.f, 20.f };
    std::vector<uint8_t> buf_mask = { 0, 255, 0, 255 };
    float* raw_a = buf_a.data();
    float* raw_b = buf_b.data();
    uint8_t* mask_u8 = buf_mask.data();

    std::cout << "CI_CPP_SMOKE_READY\n"; // BP_CI_CPP_SMOKE
    return (eigen_col_dyn.m_storage.m_rows +
            static_cast<int64_t>(torch_batch_nchw.impl_.target_->sizes_and_strides_.size_) +
            static_cast<int64_t>(pcl_rgb.points.size() + o3d_pc.points_.size()) +
            static_cast<int64_t>(raw_a[0] + raw_b[0] + mask_u8[1])) > 0 ? 0 : 1;
}
