#pragma once

#include <cstdint>
#include <functional>
#include <string>
#include <windows.h>

namespace peasyo::native {

enum class VideoCodec : int32_t {
    H264 = 0,
    H265 = 1,
    H265_HDR = 2,
};

enum class VideoFormatMode : int32_t {
    Default = 0, // Aspect fit (letterbox/pillarbox)
    Stretch = 1, // Fill entire window
    Zoom = 2,    // Aspect fill (crop edges)
};

// PS5 controller button bitmasks matching peasyo-lib
namespace ControllerButtons {
    constexpr uint32_t CROSS      = 1u << 0;
    constexpr uint32_t MOON       = 1u << 1;
    constexpr uint32_t BOX        = 1u << 2;
    constexpr uint32_t PYRAMID    = 1u << 3;
    constexpr uint32_t DPAD_LEFT  = 1u << 4;
    constexpr uint32_t DPAD_RIGHT = 1u << 5;
    constexpr uint32_t DPAD_UP    = 1u << 6;
    constexpr uint32_t DPAD_DOWN  = 1u << 7;
    constexpr uint32_t L1         = 1u << 8;
    constexpr uint32_t R1         = 1u << 9;
    constexpr uint32_t L3         = 1u << 10;
    constexpr uint32_t R3         = 1u << 11;
    constexpr uint32_t OPTIONS    = 1u << 12;
    constexpr uint32_t SHARE      = 1u << 13;
    constexpr uint32_t TOUCHPAD   = 1u << 14;
    constexpr uint32_t PS         = 1u << 15;
    constexpr uint32_t L2_ANALOG  = 1u << 16;
    constexpr uint32_t R2_ANALOG  = 1u << 17;
}

struct ControllerTouch {
    int32_t id = -1;
    uint16_t x = 0;
    uint16_t y = 0;

    bool operator==(const ControllerTouch& o) const {
        return id == o.id && x == o.x && y == o.y;
    }
    bool operator!=(const ControllerTouch& o) const { return !(*this == o); }
};

struct GamepadState {
    uint32_t buttons = 0;
    uint8_t l2State = 0;
    uint8_t r2State = 0;
    int16_t leftX = 0;
    int16_t leftY = 0;
    int16_t rightX = 0;
    int16_t rightY = 0;
    uint8_t touchIdNext = 0;
    ControllerTouch touches[2] = {};
    bool hasTouch = false;

    bool operator==(const GamepadState& o) const {
        return buttons == o.buttons &&
               l2State == o.l2State &&
               r2State == o.r2State &&
               leftX == o.leftX &&
               leftY == o.leftY &&
               rightX == o.rightX &&
               rightY == o.rightY &&
               touchIdNext == o.touchIdNext &&
               touches[0] == o.touches[0] &&
               touches[1] == o.touches[1] &&
               hasTouch == o.hasTouch;
    }
    bool operator!=(const GamepadState& o) const { return !(*this == o); }
};

// Mirrors PeaSyo native_gamepad_maping button index scheme (standard gamepad indices)
struct GamepadMappingConfig {
    int32_t a = 0;
    int32_t b = 1;
    int32_t x = 2;
    int32_t y = 3;
    int32_t leftShoulder = 4;
    int32_t rightShoulder = 5;
    int32_t leftTrigger = 6;
    int32_t rightTrigger = 7;
    int32_t view = 8;
    int32_t menu = 9;
    int32_t leftThumb = 10;
    int32_t rightThumb = 11;
    int32_t dpadUp = 12;
    int32_t dpadDown = 13;
    int32_t dpadLeft = 14;
    int32_t dpadRight = 15;
    int32_t nexus = 16;
    int32_t touchpad = 17;
    float deadZone = 0.08f;
    float edgeCompensation = 0.0f;
};

struct WindowClientBounds {
    int32_t x = 0;
    int32_t y = 0;
    uint32_t width = 0;
    uint32_t height = 0;
    uint32_t dpi = 96;
    bool minimized = false;
    bool visible = false;
    bool fullscreen = true;
};

enum class TouchpadPosition : int32_t {
    Top = 0,
    Center = 1,
    Bottom = 2,
};

struct TouchpadOverlayConfig {
    TouchpadPosition position = TouchpadPosition::Center;
    float scale = 1.0f;
    float opacity = 0.6f;
    bool enabled = true;
};

struct VideoStreamConfig {
    uint32_t width = 1920;
    uint32_t height = 1080;
    uint32_t fps = 60;
    VideoCodec codec = VideoCodec::H264;
    bool fullscreen = true;
    bool allowTearing = true;
    bool showHud = false;
    VideoFormatMode videoFormat = VideoFormatMode::Default;
    float brightness = 1.0f;
    std::string title = "PeaSyo Native D3D11";
    TouchpadOverlayConfig touchpad;
};

struct AudioStreamConfig {
    uint32_t channels = 2;
    uint32_t sampleRate = 48000;
    uint32_t frameSamples = 480; // 10ms typical PS5 Opus frame
};

struct PlayerConfig {
    VideoStreamConfig video;
    AudioStreamConfig audio;
    GamepadMappingConfig gamepad;
    bool enableXInput = true;
    bool enableDualSense = true;
    bool enableRumble = true;
    float rumbleIntensity = 1.0f;
    bool isPs5 = true;
};

struct PlayerCapabilities {
    bool supported = false;
    bool h264 = false;
    bool hevc = false;
    bool hevcHdr = false;
    bool opusMft = false;
    bool tearingSupported = false;
    bool hdrDisplaySupported = false;
    uint32_t refreshRateHz = 60;
    std::string adapterName;
};

struct NetStats {
    double rttMs = 0.0;
    double packetLossRatio = 0.0;
    double measuredBitrateMbps = 0.0;
};

struct NativeStatsSnapshot {
    double fps = 0.0;
    uint64_t decodedFrames = 0;
    uint64_t presentedFrames = 0;
    uint64_t droppedFrames = 0;
    uint64_t framesLost = 0;
    double queueAvgMs = 0.0;
    double decodeAvgMs = 0.0;
    double renderAvgMs = 0.0;
    double clientTotalAvgMs = 0.0;
    double audioBufferedMs = 0.0;
    uint64_t audioUnderruns = 0;
    uint64_t audioTrims = 0;
    double rttMs = 0.0;
    double packetLossRatio = 0.0;
    double bitrateMbps = 0.0;
    bool tearingActive = false;
    bool hdrOutputActive = false;
    bool hwDecodeActive = false;
    std::string codecName;
    uint32_t width = 0;
    uint32_t height = 0;
    uint32_t refreshRateHz = 60;
    bool xinputConnected = false;
    bool dualsenseConnected = false;
    double inputRateHz = 0.0;
    bool hudVisible = false;
    bool muted = false;
    bool fullscreen = true;
};

inline int64_t queryQpcNow() {
    LARGE_INTEGER li;
    QueryPerformanceCounter(&li);
    return li.QuadPart;
}

inline int64_t queryQpcFreq() {
    static int64_t freq = []() {
        LARGE_INTEGER li;
        QueryPerformanceFrequency(&li);
        return li.QuadPart > 0 ? li.QuadPart : 10000000LL;
    }();
    return freq;
}

inline double qpcDeltaMs(int64_t startQpc, int64_t endQpc) {
    if (startQpc <= 0 || endQpc <= startQpc) {
        return 0.0;
    }
    return static_cast<double>(endQpc - startQpc) * 1000.0 / static_cast<double>(queryQpcFreq());
}

inline const char* videoCodecToName(VideoCodec codec) {
    switch (codec) {
        case VideoCodec::H264: return "H264";
        case VideoCodec::H265: return "H265";
        case VideoCodec::H265_HDR: return "H265_HDR";
    }
    return "UNKNOWN";
}

// Lightweight exponential moving average tracker for timing stats
struct TimingEma {
    double value = 0.0;
    bool primed = false;

    void push(double sampleMs, double alpha = 0.12) {
        if (sampleMs < 0.0 || sampleMs > 10000.0) {
            return;
        }
        if (!primed) {
            value = sampleMs;
            primed = true;
        } else {
            value = value * (1.0 - alpha) + sampleMs * alpha;
        }
    }

    void reset() {
        value = 0.0;
        primed = false;
    }
};

} // namespace peasyo::native
