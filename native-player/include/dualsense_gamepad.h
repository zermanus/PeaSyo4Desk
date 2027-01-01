#pragma once

#include "player_types.h"

#include <array>
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <mutex>
#include <thread>

#include <windows.h>

namespace peasyo::native {

struct DualSenseCallbacks {
    std::function<void(const GamepadState&)> onStateChange;
};

struct DualSenseProbeInfo {
    bool connected = false;
    bool isBluetooth = false;
    uint16_t productId = 0;
};

class DualSenseGamepad {
public:
    DualSenseGamepad();
    ~DualSenseGamepad();

    DualSenseGamepad(const DualSenseGamepad&) = delete;
    DualSenseGamepad& operator=(const DualSenseGamepad&) = delete;

    static DualSenseProbeInfo probeConnected();

    bool start(
        const GamepadMappingConfig& mapping,
        bool enableRumble,
        float rumbleIntensity,
        bool isPs5,
        DualSenseCallbacks callbacks
    );
    void stop();

    void setRumble(float low, float high, uint32_t durationMs);
    void setTriggerEffects(
        bool hasLeft,
        uint8_t typeLeft,
        const uint8_t* leftParams,
        size_t leftLen,
        bool hasRight,
        uint8_t typeRight,
        const uint8_t* rightParams,
        size_t rightLen
    );
    void setLedColor(uint8_t r, uint8_t g, uint8_t b);

    bool isConnected() const { return connected_.load(); }
    bool isBluetooth() const { return isBluetooth_.load(); }
    double getInputRateHz() const { return inputRateHz_.load(); }
    uint64_t getReportCount() const { return reportCount_.load(); }

private:
    void ioThreadMain();
    bool parseInputReport(const uint8_t* buf, DWORD len, bool isBluetooth, GamepadState& outState);
    int16_t normalizeStickAxis(uint8_t raw) const;
    void parseTouchState(const uint8_t* buf, size_t len, size_t touchOff, GamepadState& outState);
    void resetTouchTracking();
    bool sendOutputReport(
        HANDLE handle,
        bool isBluetooth,
        uint16_t outputReportLen,
        OVERLAPPED& ovWrite,
        HANDLE writeEvent,
        const std::array<uint8_t, 47>& state,
        uint8_t& btOutputSeq
    );

    GamepadMappingConfig mapping_;
    DualSenseCallbacks callbacks_;
    bool enableRumble_ = true;
    float rumbleIntensity_ = 1.0f;
    bool isPs5_ = true;

    HANDLE stopEvent_ = nullptr;
    HANDLE writeWakeEvent_ = nullptr;
    HANDLE initialProbeEvent_ = nullptr;

    std::atomic<bool> running_{false};
    std::atomic<bool> stopRequested_{false};
    std::atomic<bool> connected_{false};
    std::atomic<bool> isBluetooth_{false};
    std::atomic<double> inputRateHz_{0.0};
    std::atomic<uint64_t> reportCount_{0};
    std::thread ioThread_;

    // Rolling touchpad session ID tracking (owned exclusively by ioThread_)
    uint8_t touchIdNext_ = 0;
    int32_t activeTouchIds_[2] = { -1, -1 };

    // Shared output report state (protected by outputMutex_)
    std::mutex outputMutex_;
    std::array<uint8_t, 47> outputState_{};
    bool outputDirty_ = false;
    bool rumbleActive_ = false;
    int64_t rumbleEndQpc_ = 0;
    uint8_t lastRumbleWeak_ = 0;
    uint8_t lastRumbleStrong_ = 0;
};

} // namespace peasyo::native
