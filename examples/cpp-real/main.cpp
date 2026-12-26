#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <iostream>
#include <limits>
#include <memory>
#include <string>
#include <vector>

#if defined(_MSC_VER)
#include <intrin.h>
#endif

#ifdef IMAGE_WATCH_HAS_OPENCV
#include <opencv2/core.hpp>
#include <opencv2/imgproc.hpp>
#endif

#ifdef IMAGE_WATCH_HAS_EIGEN
#include <Eigen/Dense>
#endif

#ifdef IMAGE_WATCH_HAS_QT
#include <QImage>
#include <QList>
#include <QPointF>
#include <QPolygonF>
#include <QVector>
#include <QVector2D>
#include <QVector3D>
#endif

#ifdef IMAGE_WATCH_HAS_PCL
#include <pcl/point_cloud.h>
#include <pcl/point_types.h>
#endif

#ifdef IMAGE_WATCH_HAS_TORCH
#include <torch/torch.h>
#endif

#ifdef IMAGE_WATCH_HAS_OPEN3D
#include <open3d/Open3D.h>
#endif

namespace {

constexpr double kPi = 3.14159265358979323846;

void printActiveBackends(int step, int totalSteps) {
    std::cout << "[Image Watch C++ Real-Deps] step " << (step + 1) << "/" << totalSteps << " | backends:";
#ifdef IMAGE_WATCH_HAS_OPENCV
    std::cout << " OpenCV=" << CV_VERSION;
#endif
#ifdef IMAGE_WATCH_HAS_EIGEN
    std::cout << " Eigen=" << EIGEN_WORLD_VERSION << "." << EIGEN_MAJOR_VERSION << "." << EIGEN_MINOR_VERSION;
#endif
#ifdef IMAGE_WATCH_HAS_QT
    std::cout << " Qt=" << QT_VERSION_STR;
#endif
#ifdef IMAGE_WATCH_HAS_PCL
    std::cout << " PCL=" << PCL_VERSION_PRETTY;
#endif
#ifdef IMAGE_WATCH_HAS_TORCH
    std::cout << " LibTorch";
#endif
#ifdef IMAGE_WATCH_HAS_OPEN3D
    std::cout << " Open3D";
#endif
    std::cout << std::endl;
}

} // namespace

int main(int argc, char** argv) {
    bool noBreak = false;
    int steps = -1;
    for (int i = 1; i < argc; ++i) {
        const std::string arg(argv[i]);
        if (arg == "--no-break") {
            noBreak = true;
        } else if (arg == "--steps" && i + 1 < argc) {
            steps = std::max(1, std::atoi(argv[++i]));
        }
    }
    if (steps < 0) {
        steps = noBreak ? 1 : 3;
    }

    int checksum = 0;

    // Synthetic RGB-D perception / SLAM loop producing 2D images, 3D point clouds,
    // and 1D/2D curves in the same stack frame on every iteration.
    for (int step = 0; step < steps; ++step) {
        const float phase = static_cast<float>(step) * 0.6f;

        // ---------------------------------------------------------------------
        // Always-on standard C++ curves & raw buffers (@mem / @diff / @overlay)
        // ---------------------------------------------------------------------
        std::vector<float> std_vec_error_1d(64);
        std::array<double, 64> std_arr_signal_1d{};
        float c_arr_signal_1d[64]{};
        for (size_t i = 0; i < 64; ++i) {
            const float t = static_cast<float>(i) / 63.0f;
            std_vec_error_1d[i] = (i >= 28 && i <= 31)
                ? std::numeric_limits<float>::quiet_NaN()
                : std::exp(-2.2f * t) * std::sin(t * static_cast<float>(6.0 * kPi) + phase);
            std_arr_signal_1d[i] = std::cos(static_cast<double>(t) * 4.0 * kPi + phase) * 0.8;
            c_arr_signal_1d[i] = 0.1f * static_cast<float>(i) + 0.4f * std::sin(t * 10.0f + phase);
        }
        char c_str_ignored[32] = "not_a_plot_curve_literal";

        constexpr int kRawW = 32, kRawH = 24, kRawStride = 128;
        std::vector<float> raw_a_buf(static_cast<size_t>(kRawW * kRawH));
        std::vector<float> raw_b_buf(static_cast<size_t>(kRawW * kRawH));
        std::vector<uint8_t> raw_mask_buf(static_cast<size_t>(kRawW * kRawH), 0);
        std::vector<uint8_t> raw_rgb_strided_buf(static_cast<size_t>(kRawStride * kRawH), 0xCC);
        for (int y = 0; y < kRawH; ++y) {
            for (int x = 0; x < kRawW; ++x) {
                const size_t idx = static_cast<size_t>(y * kRawW + x);
                const float dx = static_cast<float>(x - kRawW / 2);
                const float dy = static_cast<float>(y - kRawH / 2);
                const float r = std::sqrt(dx * dx + dy * dy);
                raw_a_buf[idx] = std::sin(r * 0.55f + phase) * 0.5f + 0.5f;
                raw_b_buf[idx] = raw_a_buf[idx] + (r < 7.0f ? 0.25f : -0.05f);
                raw_mask_buf[idx] = r < 7.0f ? 255 : (r < 11.0f ? 128 : 0);

                const size_t rowBase = static_cast<size_t>(y * kRawStride + x * 3);
                raw_rgb_strided_buf[rowBase + 0] = static_cast<uint8_t>(x * 8);
                raw_rgb_strided_buf[rowBase + 1] = static_cast<uint8_t>(y * 10);
                raw_rgb_strided_buf[rowBase + 2] = static_cast<uint8_t>(r < 8.0f ? 240 : 35);
            }
        }
        float* raw_a_ptr = raw_a_buf.data();
        float* raw_b_ptr = raw_b_buf.data();
        uint8_t* raw_mask_ptr = raw_mask_buf.data();
        uint8_t* raw_rgb_strided_ptr = raw_rgb_strided_buf.data();

        checksum += static_cast<int>(std_vec_error_1d.size() + std_arr_signal_1d.size() +
            c_arr_signal_1d[0] + c_str_ignored[0] + raw_a_ptr[0] + raw_b_ptr[0] +
            raw_mask_ptr[0] + raw_rgb_strided_ptr[0]);

        // ---------------------------------------------------------------------
        // OpenCV (real cv::Mat, CV_16U/32F/32FC2, 4D blob, ROI, smart ptr, Point3)
        // ---------------------------------------------------------------------
#ifdef IMAGE_WATCH_HAS_OPENCV
        constexpr int kCvW = 64, kCvH = 48;
        cv::Mat cv_bgr(kCvH, kCvW, CV_8UC3);
        cv::Mat cv_depth_u16(kCvH, kCvW, CV_16UC1);
        cv::Mat cv_float_nan_inf(kCvH, kCvW, CV_32FC1);
        cv::Mat cv_flow_2ch(kCvH, kCvW, CV_32FC2);
        for (int y = 0; y < kCvH; ++y) {
            auto* bgrRow = cv_bgr.ptr<cv::Vec3b>(y);
            auto* depRow = cv_depth_u16.ptr<std::uint16_t>(y);
            auto* f32Row = cv_float_nan_inf.ptr<float>(y);
            auto* flowRow = cv_flow_2ch.ptr<cv::Vec2f>(y);
            for (int x = 0; x < kCvW; ++x) {
                const float fx = static_cast<float>(x) / static_cast<float>(kCvW - 1);
                const float fy = static_cast<float>(y) / static_cast<float>(kCvH - 1);
                const float dx = fx - 0.5f;
                const float dy = fy - 0.5f;
                const float r = std::sqrt(dx * dx + dy * dy);
                const uint8_t b = static_cast<uint8_t>(fx * 255.0f);
                const uint8_t g = static_cast<uint8_t>(fy * 255.0f);
                const uint8_t red = static_cast<uint8_t>(127.0f + 127.0f * std::sin(r * 18.0f - phase));
                bgrRow[x] = cv::Vec3b(b, g, red);

                const float depthMeters = 1.0f + 1.8f * r + 0.25f * std::sin(fx * 6.0f + phase);
                depRow[x] = static_cast<std::uint16_t>(std::clamp(depthMeters * 1000.0f, 0.0f, 65535.0f));

                float fval = std::sin(fx * 8.0f + phase) * std::cos(fy * 6.0f);
                if (y >= 4 && y < 8 && x >= 4 && x < 10) { fval = std::numeric_limits<float>::quiet_NaN(); }
                else if (y >= 10 && y < 14 && x >= 4 && x < 10) { fval = std::numeric_limits<float>::infinity(); }
                else if (y >= 16 && y < 20 && x >= 4 && x < 10) { fval = -std::numeric_limits<float>::infinity(); }
                f32Row[x] = fval;

                flowRow[x] = cv::Vec2f(-dy * 10.0f, dx * 10.0f);
            }
        }

        cv::Mat cv_gray;
        cv::cvtColor(cv_bgr, cv_gray, cv::COLOR_BGR2GRAY);
        cv::Mat cv_edges;
        cv::Canny(cv_gray, cv_edges, 50.0, 140.0);
        cv::Mat cv_roi = cv_bgr(cv::Rect(8, 6, 32, 24));
        cv::Mat cv_typed_bgr_owned = cv_roi.clone();
        cv::Mat_<cv::Vec3b> cv_typed_bgr = cv_typed_bgr_owned;

        const int blobDims[4] = { 2, 3, 16, 16 };
        cv::Mat cv_dnn_blob(4, blobDims, CV_32F);
        for (int n = 0; n < 2; ++n) {
            for (int c = 0; c < 3; ++c) {
                for (int y = 0; y < 16; ++y) {
                    for (int x = 0; x < 16; ++x) {
                        const int idx[4] = { n, c, y, x };
                        cv_dnn_blob.at<float>(idx) =
                            static_cast<float>((n * 90 + c * 60 + x * 8 + y * 6 + step * 15) % 256) / 255.0f;
                    }
                }
            }
        }

        auto sp_cv_mat = std::make_shared<cv::Mat>(cv_typed_bgr_owned);
        auto up_cv_mat = std::make_unique<cv::Mat>(cv_edges);
        std::weak_ptr<cv::Mat> wp_cv_live = sp_cv_mat;
        std::weak_ptr<cv::Mat> wp_cv_expired;
        {
            auto tmp = std::make_shared<cv::Mat>(cv_typed_bgr_owned);
            wp_cv_expired = tmp;
        }
        cv::Mat* ptr_cv_mat = &cv_typed_bgr_owned;
        cv::Ptr<cv::Mat> cv_ptr_mat = cv::makePtr<cv::Mat>(cv_typed_bgr_owned);

        // Back-project depth map into a 3D OpenCV point cloud
        std::vector<cv::Point3f> cv_cloud_f;
        for (int y = 0; y < kCvH; y += 6) {
            for (int x = 0; x < kCvW; x += 8) {
                const float z = static_cast<float>(cv_depth_u16.at<std::uint16_t>(y, x)) * 0.001f;
                const float px = (static_cast<float>(x) - kCvW * 0.5f) * z / 40.0f;
                const float py = (static_cast<float>(y) - kCvH * 0.5f) * z / 40.0f;
                cv_cloud_f.emplace_back(px, py, z);
            }
        }
        std::array<cv::Point3d, 32> cv_cloud_arr_d{};
        for (size_t i = 0; i < cv_cloud_arr_d.size(); ++i) {
            const double a = static_cast<double>(i) * 0.25 + phase;
            cv_cloud_arr_d[i] = cv::Point3d(std::cos(a) * 1.5, std::sin(a) * 1.5, static_cast<double>(i) * 0.06 - 0.9);
        }

        checksum += cv_bgr.rows + cv_gray.rows + cv_edges.rows + cv_depth_u16.rows +
            cv_float_nan_inf.rows + cv_flow_2ch.rows + cv_dnn_blob.dims + cv_roi.rows +
            cv_typed_bgr.rows + sp_cv_mat->rows + up_cv_mat->rows +
            (wp_cv_live.expired() ? 0 : 1) + (wp_cv_expired.expired() ? 1 : 0) +
            ptr_cv_mat->rows + cv_ptr_mat->rows +
            static_cast<int>(cv_cloud_f.size() + cv_cloud_arr_d.size());
#endif

        // ---------------------------------------------------------------------
        // Eigen3 (real MatrixXf ColMajor/RowMajor, ArrayXXf, Map, VectorXf, MatrixX2f)
        // ---------------------------------------------------------------------
#ifdef IMAGE_WATCH_HAS_EIGEN
        constexpr int kEigH = 16, kEigW = 24;
        Eigen::MatrixXf eigen_heatmap_col(kEigH, kEigW);
        Eigen::Matrix<float, Eigen::Dynamic, Eigen::Dynamic, Eigen::RowMajor> eigen_heatmap_row(kEigH, kEigW);
        Eigen::ArrayXXf eigen_array_2d(kEigH, kEigW);
        std::vector<float> eigen_map_backing(static_cast<size_t>(kEigH * kEigW));
        for (int y = 0; y < kEigH; ++y) {
            for (int x = 0; x < kEigW; ++x) {
                const float fx = static_cast<float>(x) / static_cast<float>(kEigW - 1);
                const float fy = static_cast<float>(y) / static_cast<float>(kEigH - 1);
                const float v = std::sin(fx * 6.0f + phase) * std::cos(fy * 4.0f) * 50.0f + 50.0f;
                eigen_heatmap_col(y, x) = v;
                eigen_heatmap_row(y, x) = v * 0.85f + (x == y ? 15.0f : 0.0f);
                eigen_array_2d(y, x) = std::sqrt(std::max(0.0f, v));
                eigen_map_backing[static_cast<size_t>(x * kEigH + y)] = v;
            }
        }
        Eigen::Map<Eigen::MatrixXf> eigen_map_2d(eigen_map_backing.data(), kEigH, kEigW);

        Eigen::VectorXf eigen_residual_1d(48);
        for (int i = 0; i < eigen_residual_1d.size(); ++i) {
            const float t = static_cast<float>(i) / 47.0f;
            eigen_residual_1d(i) = std::exp(-2.0f * t) * std::sin(t * 18.0f + phase);
        }

        Eigen::MatrixX2f eigen_traj_2d(36, 2);
        for (int i = 0; i < eigen_traj_2d.rows(); ++i) {
            const float a = static_cast<float>(i) * 0.3f + phase;
            const float r = 0.2f + 0.05f * static_cast<float>(i);
            eigen_traj_2d(i, 0) = r * std::cos(a);
            eigen_traj_2d(i, 1) = r * std::sin(a);
        }

        auto sp_eigen = std::make_shared<Eigen::MatrixXf>(eigen_heatmap_col);
        std::weak_ptr<Eigen::MatrixXf> wp_eigen_live = sp_eigen;
        std::weak_ptr<Eigen::MatrixXf> wp_eigen_expired;
        {
            auto tmp = std::make_shared<Eigen::MatrixXf>(eigen_heatmap_col);
            wp_eigen_expired = tmp;
        }

        checksum += static_cast<int>(eigen_heatmap_col.rows() + eigen_heatmap_row.rows() +
            eigen_array_2d.rows() + eigen_map_2d.rows() + eigen_residual_1d.size() +
            eigen_traj_2d.rows() + sp_eigen->rows() +
            (wp_eigen_live.expired() ? 0 : 1) + (wp_eigen_expired.expired() ? 1 : 0));
#endif

        // ---------------------------------------------------------------------
        // Qt6 / Qt5 (real QImage headless, QVector<QVector3D>, QList<float>, QPolygonF, QList<QVector2D>)
        // ---------------------------------------------------------------------
#ifdef IMAGE_WATCH_HAS_QT
        constexpr int kQtW = 32, kQtH = 24;
        QImage qt_rgb_img(kQtW, kQtH, QImage::Format_RGB888);
        QImage qt_gray16_img(kQtW, kQtH, QImage::Format_Grayscale16);
        for (int y = 0; y < kQtH; ++y) {
            auto* rgbLine = qt_rgb_img.scanLine(y);
            auto* g16Line = reinterpret_cast<quint16*>(qt_gray16_img.scanLine(y));
            for (int x = 0; x < kQtW; ++x) {
                rgbLine[x * 3 + 0] = static_cast<uchar>((x * 255) / (kQtW - 1));
                rgbLine[x * 3 + 1] = static_cast<uchar>((y * 255) / (kQtH - 1));
                rgbLine[x * 3 + 2] = static_cast<uchar>(((x / 4 + y / 4 + step) % 2) ? 220 : 40);
                g16Line[x] = static_cast<quint16>(((x + y) * 65535) / (kQtW + kQtH - 2));
            }
        }
        auto sp_qt_img = std::make_shared<QImage>(qt_rgb_img);

        QVector<QVector3D> qt_cloud_3d;
        QList<float> qt_signal_1d;
        QPolygonF qt_contour_2d;
        QList<QVector2D> qt_keypoints_2d;
        for (int i = 0; i < 32; ++i) {
            const float t = static_cast<float>(i) * 0.3f + phase;
            qt_cloud_3d.append(QVector3D(std::cos(t), std::sin(t), static_cast<float>(i) * 0.08f));
            qt_signal_1d.append(std::sin(t) * std::exp(-static_cast<float>(i) * 0.03f));
            qt_contour_2d.append(QPointF(std::cos(t) * 4.0, std::sin(t) * 2.5));
            qt_keypoints_2d.append(QVector2D(static_cast<float>(i) * 0.5f, std::cos(t) * 1.8f));
        }

        checksum += qt_rgb_img.width() + qt_gray16_img.width() + sp_qt_img->width() +
            static_cast<int>(qt_cloud_3d.size() + qt_signal_1d.size() +
                             qt_contour_2d.size() + qt_keypoints_2d.size());
#endif

        // ---------------------------------------------------------------------
        // PCL (real PointCloud<PointXYZ / PointXYZRGB / PointXYZI> + ::Ptr)
        // ---------------------------------------------------------------------
#ifdef IMAGE_WATCH_HAS_PCL
        pcl::PointCloud<pcl::PointXYZ> pcl_xyz;
        pcl::PointCloud<pcl::PointXYZRGB> pcl_rgb;
        pcl::PointCloud<pcl::PointXYZI> pcl_xyzi;
        constexpr size_t kPclN = 64;
        pcl_xyz.reserve(kPclN);
        pcl_rgb.reserve(kPclN);
        pcl_xyzi.reserve(kPclN);
        for (size_t i = 0; i < kPclN; ++i) {
            const float u = static_cast<float>(i) / static_cast<float>(kPclN - 1);
            const float a = u * static_cast<float>(6.0 * kPi) + phase;
            const float x = (1.1f + 0.4f * u) * std::cos(a);
            const float y = (1.1f + 0.4f * u) * std::sin(a);
            const float z = u * 2.4f - 1.2f;
            pcl_xyz.push_back(pcl::PointXYZ(x, y, z));
            pcl::PointXYZRGB prgb;
            prgb.x = x + 0.2f;
            prgb.y = y;
            prgb.z = z;
            prgb.r = static_cast<std::uint8_t>(u * 255.0f);
            prgb.g = static_cast<std::uint8_t>((1.0f - u) * 255.0f);
            prgb.b = 180;
            pcl_rgb.push_back(prgb);
            pcl::PointXYZI pi;
            pi.x = x - 0.2f;
            pi.y = y;
            pi.z = z;
            pi.intensity = u * 100.0f;
            pcl_xyzi.push_back(pi);
        }
        pcl::PointCloud<pcl::PointXYZRGB>::Ptr pcl_rgb_ptr(new pcl::PointCloud<pcl::PointXYZRGB>(pcl_rgb));

        checksum += static_cast<int>(pcl_xyz.size() + pcl_rgb.size() + pcl_xyzi.size() + pcl_rgb_ptr->size());
#endif

        // ---------------------------------------------------------------------
        // Optional LibTorch & Open3D
        // ---------------------------------------------------------------------
#ifdef IMAGE_WATCH_HAS_TORCH
        at::Tensor torch_nchw = torch::rand({ 2, 3, 16, 16 }, torch::TensorOptions().dtype(torch::kFloat32));
        at::Tensor torch_signal_1d = torch::linspace(0.0, 12.0, 64).sin();
        checksum += static_cast<int>(torch_nchw.dim() + torch_signal_1d.size(0));
#endif

#ifdef IMAGE_WATCH_HAS_OPEN3D
        open3d::geometry::PointCloud o3d_cloud;
        for (int i = 0; i < 64; ++i) {
            const double u = static_cast<double>(i) / 63.0;
            const double a = u * 6.0 * kPi + phase;
            o3d_cloud.points_.emplace_back(std::cos(a), std::sin(a), u * 2.0 - 1.0);
            o3d_cloud.colors_.emplace_back(u, 1.0 - u, 0.6);
        }
        checksum += static_cast<int>(o3d_cloud.points_.size());
#endif

        printActiveBackends(step, steps); // BP_CPP_REAL_SAMPLE
        if (!noBreak && step == 0) {
#if defined(_MSC_VER)
            __debugbreak();
#else
            __builtin_trap();
#endif
        }
    }

    return checksum > 0 ? 0 : 1;
}
