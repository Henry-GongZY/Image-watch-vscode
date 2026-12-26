cmake_minimum_required(VERSION 3.16)
project(image_watch_cpp_multimodal LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

add_executable(image_watch_cpp_multimodal main.cpp)

if(MSVC)
    target_compile_options(image_watch_cpp_multimodal PRIVATE /W3 /Zi /Od)
else()
    target_compile_options(image_watch_cpp_multimodal PRIVATE -Wall -Wextra -g -O0)
endif()
