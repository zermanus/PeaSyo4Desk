#pragma once

#include "player_types.h"

#include <atomic>
#include <cstdint>
#include <functional>
#include <mutex>
#include <thread>

#include <windows.h>
#include <xinput.h>

namespace peasyo::native {

struct XInputCallbacks {
    std::function<void(const GamepadState&)> onStateChange;
    std::function<void()> onHudToggleChord;
    std::function<void()> onExitChord;
};

class XInputGamepad {
public:
    XInputGamepad();
    ~XInputGamepad();

    XInputGamepad(const XInputGamepad&) = delete;
    XInputGamepad& operator=(const XInputGamepad&) = delete;

    // Quick probe for any connected XInput controller
    static bool probeAnyConnected();

    bool start(const GamepadMappingConfig& mapping, bool enableRumble, float rumbleIntensity, XInputCallbacks callbacks);
    void stop();

    void setRumble(float low, float high, uint32_t durationMs);
    bool isConnected() const { return connected_.load(); }
    int getActiveSlot() const { return activeSlot_.load(); }

private:
    void pollThreadMain();
    GamepadState translateState(const XINPUT_STATE& xs, bool& outHudChord, bool& outExitChord);
    int16_t normalizeStickAxis(SHORT raw, bool invertY) const;
    void applyRumbleLocked(int slot);

    GamepadMappingConfig mapping_;
    XInputCallbacks callbacks_;
    bool enableRumble_ = true;
    float rumbleIntensity_ = 1.0f;

    std::atomic<bool> running_{false};
    std::atomic<bool> stopRequested_{false};
    std::atomic<bool> connected_{false};
    std::atomic<int> activeSlot_{-1};
    std::thread pollThread_;

    std::mutex rumbleMutex_;
    WORD rumbleLeftMotor_ = 0;
    WORD rumbleRightMotor_ = 0;
    int64_t rumbleEndQpc_ = 0;
    bool rumbleActive_ = false;
    bool rumbleDirty_ = false;
};

} // namespace peasyo::native
