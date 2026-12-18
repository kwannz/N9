cmake_minimum_required(VERSION 3.22.1)

project(n9highlights LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(N9_HIGHLIGHTS_ROOT "${CMAKE_SOURCE_DIR}/..")

add_library(
  n9highlights SHARED
  src/main/cpp/cpp-adapter.cpp
  "${N9_HIGHLIGHTS_ROOT}/cpp/HybridN9Highlights.cpp"
  "${N9_HIGHLIGHTS_ROOT}/cpp/Utf16ToUtf8.cpp"
  "${N9_HIGHLIGHTS_ROOT}/cpp/n9_highlights.c"
  "${N9_HIGHLIGHTS_ROOT}/Vendor/highlights/highlights.c"
  "${N9_HIGHLIGHTS_ROOT}/Vendor/wasm2c/wasm-rt-impl.c"
  "${N9_HIGHLIGHTS_ROOT}/Vendor/wasm2c/wasm-rt-mem-impl.c"
)

include(${CMAKE_SOURCE_DIR}/../nitrogen/generated/android/n9highlights+autolinking.cmake)

target_include_directories(
  n9highlights
  PRIVATE "${N9_HIGHLIGHTS_ROOT}/cpp" "${N9_HIGHLIGHTS_ROOT}/Vendor"
          "${N9_HIGHLIGHTS_ROOT}/Vendor/highlights" "${N9_HIGHLIGHTS_ROOT}/Vendor/wasm2c"
)

# Plain malloc memory with explicit bounds checks: no guard-page signal
# handlers competing with ART's.
target_compile_definitions(
  n9highlights PRIVATE WASM_RT_USE_MMAP=0 WASM_RT_MEMCHECK_BOUNDS_CHECK=1
                       WASM_RT_SKIP_SIGNAL_RECOVERY=1
)

# The lexers are generated code; keep them fast in debug builds too.
target_compile_options(n9highlights PRIVATE -O2)

target_link_options(
  n9highlights PRIVATE "-Wl,-z,common-page-size=16384" "-Wl,-z,max-page-size=16384"
)
