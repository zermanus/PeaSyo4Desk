cmake_minimum_required(VERSION 3.20)
project(peasyo_native_player LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

if(NOT WIN32)
    message(FATAL_ERROR "peasyo-native-player currently supports Windows x64 only.")
endif()

add_compile_definitions(
    NOMINMAX
    WIN32_LEAN_AND_MEAN
    UNICODE
    _UNICODE
    _CRT_SECURE_NO_WARNINGS
)

if(MSVC)
    add_compile_options(/O2 /EHsc /W3 /MP /utf-8)
endif()

set(CORE_SOURCES
    src/d3d11_renderer.cpp
    src/mf_video_decoder.cpp
    src/audio_engine.cpp
    src/xinput_gamepad.cpp
    src/dualsense_gamepad.cpp
    src/native_player.cpp
)

set(WINDOWS_LIBS
    d3d11
    dxgi
    d3dcompiler
    mfplat
    mfuuid
    mf
    xinput
    hid
    setupapi
    ole32
    winmm
    avrt
    user32
    gdi32
    dwmapi
    shell32
)

# Node-API native addon (.node)
add_library(peasyo-native-player SHARED
    ${CORE_SOURCES}
    src/napi_dyn.cpp
    src/addon.cpp
)

target_include_directories(peasyo-native-player PRIVATE
    ${CMAKE_CURRENT_SOURCE_DIR}/include
)

target_link_libraries(peasyo-native-player PRIVATE ${WINDOWS_LIBS})

set_target_properties(peasyo-native-player PROPERTIES
    PREFIX ""
    SUFFIX ".node"
    OUTPUT_NAME "peasyo-native-player.win32-x64-msvc"
    WINDOWS_EXPORT_ALL_SYMBOLS OFF
)

# Standalone hardware smoke test executable (no Node-API dependency)
add_executable(native_player_smoke_test
    ${CORE_SOURCES}
    tests/smoke_test.cpp
)

target_include_directories(native_player_smoke_test PRIVATE
    ${CMAKE_CURRENT_SOURCE_DIR}/include
)

target_link_libraries(native_player_smoke_test PRIVATE ${WINDOWS_LIBS})
