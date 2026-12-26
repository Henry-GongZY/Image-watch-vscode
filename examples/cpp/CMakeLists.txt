cmake_minimum_required(VERSION 3.16)

project(image_watch_cpp_sample LANGUAGES CXX)

option(IMAGE_WATCH_FORCE_MOCK "Build self-contained OpenCV 5 ABI fixture instead of linking system OpenCV" OFF)

set(OpenCV_FOUND FALSE)
if(NOT IMAGE_WATCH_FORCE_MOCK)
    # CUDA support is optional. Homebrew's macOS build provides the core CUDA
    # interfaces but does not ship the separate cudaarithm component.
    find_package(OpenCV QUIET COMPONENTS core imgproc)

    # Ubuntu's modular libopencv-core-dev / libopencv-imgproc-dev packages ship
    # headers & libraries without OpenCVConfig.cmake (which is in libopencv-dev).
    if(NOT OpenCV_FOUND)
        find_path(OPENCV_FALLBACK_INCLUDE_DIR
            NAMES opencv2/core.hpp
            PATH_SUFFIXES opencv4 opencv5)
        find_library(OPENCV_FALLBACK_CORE NAMES opencv_core)
        find_library(OPENCV_FALLBACK_IMGPROC NAMES opencv_imgproc)
        if(OPENCV_FALLBACK_INCLUDE_DIR AND OPENCV_FALLBACK_CORE AND OPENCV_FALLBACK_IMGPROC)
            set(OpenCV_FOUND TRUE)
            set(OpenCV_INCLUDE_DIRS "${OPENCV_FALLBACK_INCLUDE_DIR}")
            set(OpenCV_LIBS "${OPENCV_FALLBACK_CORE}" "${OPENCV_FALLBACK_IMGPROC}")
            get_filename_component(OpenCV_LIBRARY_DIRS "${OPENCV_FALLBACK_CORE}" DIRECTORY)
            message(STATUS "Detected system OpenCV headers/libs via fallback: ${OpenCV_INCLUDE_DIRS}")
        endif()
    endif()
endif()

if(OpenCV_FOUND)
    message(STATUS "Building the sample with system OpenCV")
    set(IMAGE_WATCH_SAMPLE_SOURCE main.cpp)
else()
    message(STATUS "OpenCV development files not found (or IMAGE_WATCH_FORCE_MOCK=ON); building the self-contained cv::Mat fixture")
    set(IMAGE_WATCH_SAMPLE_SOURCE mock_main.cpp)
endif()

add_executable(image_watch_cpp_sample ${IMAGE_WATCH_SAMPLE_SOURCE})
target_compile_features(image_watch_cpp_sample PRIVATE cxx_std_17)

if(OpenCV_FOUND)
    target_link_libraries(image_watch_cpp_sample PRIVATE ${OpenCV_LIBS})
    target_include_directories(image_watch_cpp_sample PRIVATE ${OpenCV_INCLUDE_DIRS})

    # Keep the CUDA warp module optional. The sample remains buildable with
    # core/imgproc-only OpenCV, while linking cudawarping makes the native
    # cv::cuda::resize symbol available to the debugger expression evaluator.
    find_path(OpenCV_CUDAWARPING_INCLUDE_DIR
        opencv2/cudawarping.hpp
        PATHS ${OpenCV_INCLUDE_DIRS}
        NO_DEFAULT_PATH)
    find_library(OpenCV_CUDAWARPING_LIBRARY
        NAMES opencv_cudawarping
        PATHS ${OpenCV_LIBRARY_DIRS}
        NO_DEFAULT_PATH)
    if(OpenCV_CUDAWARPING_INCLUDE_DIR AND OpenCV_CUDAWARPING_LIBRARY)
        target_link_libraries(image_watch_cpp_sample PRIVATE ${OpenCV_CUDAWARPING_LIBRARY})
        target_compile_definitions(image_watch_cpp_sample PRIVATE IMAGE_WATCH_HAS_CUDAWARPING=1)
    endif()
endif()
