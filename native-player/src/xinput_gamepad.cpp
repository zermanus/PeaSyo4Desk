#include "xinput_gamepad.h"

#include <algorithm>
#include <cmath>
#include <mmsystem.h>

#ifndef CREATE_WAITABLE_TIMER_HIGH_RESOLUTION
#define CREATE_WAITABLE_TIMER_HIGH_RESOLUTION 0x00000002
#endif

namespace peasyo::native {

namespace {

constexpr DWORD kSlotCount = 4;
constexpr double kDisconnectedProbeIntervalMs = 500.0;
constexpr double kExitChordHoldMs = 400.0;
constexpr uint8_t kTriggerDeadzone = 8;

uint32_t mapActionIndexToMask(int32_t idx, const GamepadMappingConfig& m) {
    if (idx < 0) return 0;
    if (idx == m.a) return ControllerButtons::CROSS;
    if (idx == m.b) return ControllerButtons::MOON;
    if (idx == m.x) return ControllerButtons::BOX;
    if (idx == m.y) return ControllerButtons::PYRAMID;
    if (idx == m.leftShoulder) return ControllerButtons::L1;
    if (idx == m.rightShoulder) return ControllerButtons::R1;
    if (idx == m.view) return ControllerButtons::SHARE;
    if (idx == m.menu) return ControllerButtons::OPTIONS;
    if (idx == m.leftThumb) return ControllerButtons::L3;
    if (idx == m.rightThumb) return ControllerButtons::R3;
    if (idx == m.dpadUp) return ControllerButtons::DPAD_UP;
    if (idx == m.dpadDown) return ControllerButtons::DPAD_DOWN;
    if (idx == m.dpadLeft) return ControllerButtons::DPAD_LEFT;
    if (idx == m.dpadRight) return ControllerButtons::DPAD_RIGHT;
    if (idx == m.nexus) return ControllerButtons::PS;
    if (idx == m.touchpad) return ControllerButtons::TOUCHPAD;
    return 0;
}

} // namespace

XInputGamepad::XInputGamepad() = default;

XInputGamepad::~XInputGamepad() {
    stop();
}

bool XInputGamepad::probeAnyConnected() {
    XINPUT_STATE st = {};
    for (DWORD i = 0; i < kSlotCount; ++i) {
        if (XInputGetState(i, &st) == ERROR_SUCCESS) {
            return true;
        }
    }
    return false;
}

bool XInputGamepad::start(
    const GamepadMappingConfig& mapping,
    bool enableRumble,
    float rumbleIntensity,
    XInputCallbacks callbacks
) {
    if (running_.load()) {
        return true;
    }
    mapping_ = mapping;
    enableRumble_ = enableRumble;
    rumbleIntensity_ = std::clamp(rumbleIntensity, 0.1f, 2.0f);
    callbacks_ = std::move(callbacks);

    stopRequested_.store(false);
    running_.store(true);
    pollThread_ = std::thread(&XInputGamepad::pollThreadMain, this);
    return true;
}

void XInputGamepad::stop() {
    if (!running_.load() && !pollThread_.joinable()) {
        return;
    }
    stopRequested_.store(true);
    if (pollThread_.joinable()) {
        pollThread_.join();
    }
    int slot = activeSlot_.load();
    if (slot >= 0 && slot < static_cast<int>(kSlotCount)) {
        XINPUT_VIBRATION zero = {};
        XInputSetState(static_cast<DWORD>(slot), &zero);
    }
    running_.store(false);
    connected_.store(false);
    activeSlot_.store(-1);
}

void XInputGamepad::setRumble(float low, float high, uint32_t durationMs) {
    if (!enableRumble_) {
        return;
    }
    const float l = std::clamp(low * rumbleIntensity_, 0.0f, 1.0f);
    const float h = std::clamp(high * rumbleIntensity_, 0.0f, 1.0f);
    const WORD leftMotor = static_cast<WORD>(std::lround(l * 65535.0f));
    const WORD rightMotor = static_cast<WORD>(std::lround(h * 65535.0f));
    const uint32_t clampedDur = std::min<uint32_t>(durationMs, 5000);
    const int64_t endQpc = (clampedDur > 0 && (leftMotor > 0 || rightMotor > 0))
        ? (queryQpcNow() + (queryQpcFreq() * static_cast<int64_t>(clampedDur)) / 1000LL)
        : 0;

    std::lock_guard<std::mutex> lock(rumbleMutex_);
    rumbleLeftMotor_ = leftMotor;
    rumbleRightMotor_ = rightMotor;
    rumbleEndQpc_ = endQpc;
    rumbleActive_ = (leftMotor > 0 || rightMotor > 0) && clampedDur > 0;
    rumbleDirty_ = true;
}

void XInputGamepad::applyRumbleLocked(int slot) {
    if (slot < 0 || slot >= static_cast<int>(kSlotCount)) {
        return;
    }
    const int64_t now = queryQpcNow();
    if (rumbleActive_ && rumbleEndQpc_ > 0 && now >= rumbleEndQpc_) {
        rumbleActive_ = false;
        rumbleLeftMotor_ = 0;
        rumbleRightMotor_ = 0;
        rumbleEndQpc_ = 0;
        rumbleDirty_ = true;
    }
    if (!rumbleDirty_) {
        return;
    }
    rumbleDirty_ = false;
    XINPUT_VIBRATION vib = {};
    vib.wLeftMotorSpeed = rumbleActive_ ? rumbleLeftMotor_ : 0;
    vib.wRightMotorSpeed = rumbleActive_ ? rumbleRightMotor_ : 0;
    XInputSetState(static_cast<DWORD>(slot), &vib);
}

int16_t XInputGamepad::normalizeStickAxis(SHORT raw, bool invertY) const {
    float norm = (raw < 0)
        ? (static_cast<float>(raw) / 32768.0f)
        : (static_cast<float>(raw) / 32767.0f);
    if (invertY) {
        norm = -norm;
    }

    const float dz = std::clamp(mapping_.deadZone, 0.0f, 0.5f);
    const float absNorm = std::fabs(norm);
    if (absNorm <= dz) {
        return 0;
    }

    // Smooth radial-style rescale after deadzone
    float scaled = (absNorm - dz) / std::max(0.001f, 1.0f - dz);
    if (mapping_.edgeCompensation > 0.0f) {
        scaled = std::min(1.0f, scaled * (1.0f + mapping_.edgeCompensation));
    }
    float signedVal = (norm < 0.0f ? -1.0f : 1.0f) * std::clamp(scaled, 0.0f, 1.0f);
    if (signedVal <= -1.0f) return -32768;
    return static_cast<int16_t>(std::lround(signedVal * 32767.0f));
}

GamepadState XInputGamepad::translateState(const XINPUT_STATE& xs, bool& outHudChord, bool& outExitChord) {
    const WORD w = xs.Gamepad.wButtons;
    GamepadState st;

    const bool back = (w & XINPUT_GAMEPAD_BACK) != 0;
    const bool start = (w & XINPUT_GAMEPAD_START) != 0;
    const bool lb = (w & XINPUT_GAMEPAD_LEFT_SHOULDER) != 0;
    const bool rb = (w & XINPUT_GAMEPAD_RIGHT_SHOULDER) != 0;
    const bool btnY = (w & XINPUT_GAMEPAD_Y) != 0;

    // ROG Ally handheld chords
    const bool psChord = back && start && !lb && !rb;
    const bool touchpadChord = back && lb && !start && !rb;
    outHudChord = back && btnY && !start && !lb && !rb;
    outExitChord = back && start && lb && rb;

    if (outExitChord) {
        // Don't leak chord buttons into PS5 while holding exit chord
        return st;
    }

    if ((w & XINPUT_GAMEPAD_A) != 0)              st.buttons |= mapActionIndexToMask(0, mapping_);
    if ((w & XINPUT_GAMEPAD_B) != 0)              st.buttons |= mapActionIndexToMask(1, mapping_);
    if ((w & XINPUT_GAMEPAD_X) != 0)              st.buttons |= mapActionIndexToMask(2, mapping_);
    if (btnY && !outHudChord)                     st.buttons |= mapActionIndexToMask(3, mapping_);
    if (lb && !touchpadChord)                     st.buttons |= mapActionIndexToMask(4, mapping_);
    if (rb)                                       st.buttons |= mapActionIndexToMask(5, mapping_);
    if (back && !psChord && !touchpadChord && !outHudChord) st.buttons |= mapActionIndexToMask(8, mapping_);
    if (start && !psChord)                        st.buttons |= mapActionIndexToMask(9, mapping_);
    if ((w & XINPUT_GAMEPAD_LEFT_THUMB) != 0)     st.buttons |= mapActionIndexToMask(10, mapping_);
    if ((w & XINPUT_GAMEPAD_RIGHT_THUMB) != 0)    st.buttons |= mapActionIndexToMask(11, mapping_);
    if ((w & XINPUT_GAMEPAD_DPAD_UP) != 0)        st.buttons |= mapActionIndexToMask(12, mapping_);
    if ((w & XINPUT_GAMEPAD_DPAD_DOWN) != 0)      st.buttons |= mapActionIndexToMask(13, mapping_);
    if ((w & XINPUT_GAMEPAD_DPAD_LEFT) != 0)      st.buttons |= mapActionIndexToMask(14, mapping_);
    if ((w & XINPUT_GAMEPAD_DPAD_RIGHT) != 0)     st.buttons |= mapActionIndexToMask(15, mapping_);

    if (psChord) {
        st.buttons |= ControllerButtons::PS;
    }
    if (touchpadChord) {
        st.buttons |= ControllerButtons::TOUCHPAD;
    }

    uint8_t lt = xs.Gamepad.bLeftTrigger;
    uint8_t rt = xs.Gamepad.bRightTrigger;
    st.l2State = (lt > kTriggerDeadzone) ? lt : 0;
    st.r2State = (rt > kTriggerDeadzone) ? rt : 0;
    if (st.l2State > 0) st.buttons |= ControllerButtons::L2_ANALOG;
    if (st.r2State > 0) st.buttons |= ControllerButtons::R2_ANALOG;

    // XInput Y axis is +up/-down; PS5 Remote Play Y axis is +down/-up
    st.leftX = normalizeStickAxis(xs.Gamepad.sThumbLX, false);
    st.leftY = normalizeStickAxis(xs.Gamepad.sThumbLY, true);
    st.rightX = normalizeStickAxis(xs.Gamepad.sThumbRX, false);
    st.rightY = normalizeStickAxis(xs.Gamepad.sThumbRY, true);

    return st;
}

void XInputGamepad::pollThreadMain() {
    timeBeginPeriod(1);
    SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);

    HANDLE timer = CreateWaitableTimerExW(
        nullptr,
        nullptr,
        CREATE_WAITABLE_TIMER_HIGH_RESOLUTION,
        TIMER_ALL_ACCESS
    );
    if (!timer) {
        timer = CreateWaitableTimerW(nullptr, FALSE, nullptr);
    }

    if (timer) {
        LARGE_INTEGER due = {};
        due.QuadPart = -10000; // 1ms
        SetWaitableTimer(timer, &due, 1, nullptr, nullptr, FALSE);
    }

    int slot = -1;
    int64_t lastProbeQpc = 0;
    bool hasLastState = false;
    GamepadState lastState;
    bool lastHudChord = false;
    int64_t exitChordStartQpc = 0;
    bool exitChordFired = false;

    while (!stopRequested_.load()) {
        if (slot < 0) {
            int64_t now = queryQpcNow();
            if (lastProbeQpc == 0 || qpcDeltaMs(lastProbeQpc, now) >= kDisconnectedProbeIntervalMs) {
                lastProbeQpc = now;
                XINPUT_STATE st = {};
                for (DWORD i = 0; i < kSlotCount; ++i) {
                    if (XInputGetState(i, &st) == ERROR_SUCCESS) {
                        slot = static_cast<int>(i);
                        activeSlot_.store(slot);
                        connected_.store(true);
                        break;
                    }
                }
            }
        }

        if (slot >= 0) {
            XINPUT_STATE xs = {};
            DWORD res = XInputGetState(static_cast<DWORD>(slot), &xs);
            if (res == ERROR_SUCCESS) {
                bool hudChord = false;
                bool exitChord = false;
                GamepadState next = translateState(xs, hudChord, exitChord);

                if (hudChord && !lastHudChord && callbacks_.onHudToggleChord) {
                    callbacks_.onHudToggleChord();
                }
                lastHudChord = hudChord;

                if (exitChord) {
                    if (exitChordStartQpc == 0) {
                        exitChordStartQpc = queryQpcNow();
                        exitChordFired = false;
                    } else if (!exitChordFired && qpcDeltaMs(exitChordStartQpc, queryQpcNow()) >= kExitChordHoldMs) {
                        exitChordFired = true;
                        if (callbacks_.onExitChord) {
                            callbacks_.onExitChord();
                        }
                    }
                } else {
                    exitChordStartQpc = 0;
                    exitChordFired = false;
                }

                if (!hasLastState || next != lastState) {
                    lastState = next;
                    hasLastState = true;
                    if (callbacks_.onStateChange) {
                        callbacks_.onStateChange(next);
                    }
                }

                {
                    std::lock_guard<std::mutex> lock(rumbleMutex_);
                    applyRumbleLocked(slot);
                }
            } else {
                // Device disconnected
                slot = -1;
                activeSlot_.store(-1);
                connected_.store(false);
                lastProbeQpc = queryQpcNow();
                GamepadState neutral;
                if (hasLastState && lastState != neutral) {
                    lastState = neutral;
                    if (callbacks_.onStateChange) {
                        callbacks_.onStateChange(neutral);
                    }
                }
            }
        }

        if (timer) {
            WaitForSingleObject(timer, 2);
        } else {
            std::this_thread::sleep_for(std::chrono::milliseconds(1));
        }
    }

    if (timer) {
        CloseHandle(timer);
    }
    timeEndPeriod(1);
}

} // namespace peasyo::native
