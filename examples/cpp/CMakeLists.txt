cmake_minimum_required(VERSION 3.16)

project(image_watch_cpp_sample LANGUAGES CXX)

# CUDA support is optional. Homebrew's macOS build provides the core CUDA
# interfaces but does not ship the separate cudaarithm component.
find_package(OpenCV QUIET COMPONENTS core imgproc)

if(OpenCV_FOUND)
    message(STATUS "Building the sample with system OpenCV")
    set(IMAGE_WATCH_SAMPLE_SOURCE main.cpp)
else()
    message(STATUS "OpenCV development files not found; building the self-contained cv::Mat fixture")
    set(IMAGE_WATCH_SAMPLE_SOURCE mock_main.cpp)
endif()

add_executable(image_watch_cpp_sample ${IMAGE_WATCH_SAMPLE_SOURCE})
target_compile_features(image_watch_cpp_sample PRIVATE cxx_std_17)

if(OpenCV_FOUND)
    target_link_libraries(image_watch_cpp_sample PRIVATE ${OpenCV_LIBS})
    target_include_directories(image_watch_cpp_sample PRIVATE ${OpenCV_INCLUDE_DIRS})
endif()
