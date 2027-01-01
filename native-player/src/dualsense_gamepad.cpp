#include "dualsense_gamepad.h"

#include <windows.h>
#include <avrt.h>
#include <hidsdi.h>
#include <setupapi.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstring>
#include <string>
#include <vector>

namespace peasyo::native {

namespace {

constexpr USHORT kSonyVendorId = 0x054C;
constexpr USHORT kDualSenseProductId = 0x0CE6;
constexpr USHORT kDualSenseEdgeProductId = 0x0DF2;
constexpr USHORT kUsagePageGenericDesktop = 0x0001;
constexpr USHORT kUsageIdGamepad = 0x0005;

constexpr uint8_t kReportIdUsb = 0x01;
constexpr uint8_t kReportIdBtFull = 0x31;
constexpr uint8_t kOutputReportIdUsb = 0x02;
constexpr uint8_t kOutputReportIdBt = 0x31;
constexpr uint8_t kBtFeatureCalibrationId = 0x05;

constexpr uint8_t kDpadNeutral = 0x08;
constexpr uint8_t kTriggerDeadzone = 8;
constexpr uint8_t kTouchInactiveMask = 0x80;
constexpr double kDisconnectedProbeIntervalMs = 500.0;
constexpr size_t kTriggerParamBytes = 10;
constexpr size_t kUsbOutputReportBytes = 48;
constexpr size_t kBtOutputReportBytes = 78;

struct OpenedDualSense {
    HANDLE handle = INVALID_HANDLE_VALUE;
    bool canWrite = false;
    bool isBluetooth = false;
    uint16_t productId = 0;
    uint16_t inputReportLen = 64;
    uint16_t outputReportLen = 48;
    uint16_t featureReportLen = 64;
};

void setBit(std::array<uint8_t, 47>& state, size_t index, uint8_t bit, bool enabled) {
    if (enabled) {
        state[index] |= static_cast<uint8_t>(1u << bit);
    } else {
        state[index] &= static_cast<uint8_t>(~(1u << bit));
    }
}

uint32_t computeBtOutputCrc32(uint8_t reportId, const uint8_t* payload, size_t payloadLenExcludingCrc) {
    static const std::array<uint32_t, 256> kTable = []() {
        std::array<uint32_t, 256> t{};
        for (uint32_t n = 0; n < 256; ++n) {
            uint32_t val = n;
            for (int bit = 0; bit < 8; ++bit) {
                val = (val & 1u) ? (0xEDB88320u ^ (val >> 1)) : (val >> 1);
            }
            t[n] = val;
        }
        return t;
    }();

    uint32_t crc = 0xFFFFFFFFu;
    const uint8_t prefix[2] = { 0xA2, reportId };
    for (uint8_t b : prefix) {
        crc = (crc >> 8) ^ kTable[(crc ^ b) & 0xFFu];
    }
    for (size_t i = 0; i < payloadLenExcludingCrc; ++i) {
        crc = (crc >> 8) ^ kTable[(crc ^ payload[i]) & 0xFFu];
    }
    return crc ^ 0xFFFFFFFFu;
}

void initDefaultOutputState(std::array<uint8_t, 47>& state) {
    state.fill(0);
    state[1] = 0xF7;
    state[45] = 0xFF;
}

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

bool isDualSensePid(USHORT pid) {
    return pid == kDualSenseProductId || pid == kDualSenseEdgeProductId;
}

OpenedDualSense findDualSenseDevice(bool probeOnly) {
    OpenedDualSense found;
    GUID hidGuid = {};
    HidD_GetHidGuid(&hidGuid);

    HDEVINFO devInfo = SetupDiGetClassDevsW(
        &hidGuid,
        nullptr,
        nullptr,
        DIGCF_PRESENT | DIGCF_DEVICEINTERFACE
    );
    if (devInfo == INVALID_HANDLE_VALUE) {
        return found;
    }

    SP_DEVICE_INTERFACE_DATA ifData = {};
    ifData.cbSize = sizeof(ifData);

    for (DWORD idx = 0; SetupDiEnumDeviceInterfaces(devInfo, nullptr, &hidGuid, idx, &ifData); ++idx) {
        DWORD needed = 0;
        SetupDiGetDeviceInterfaceDetailW(devInfo, &ifData, nullptr, 0, &needed, nullptr);
        if (needed == 0) {
            continue;
        }

        std::vector<uint8_t> detailBuf(needed);
        auto* detail = reinterpret_cast<SP_DEVICE_INTERFACE_DETAIL_DATA_W*>(detailBuf.data());
        detail->cbSize = sizeof(SP_DEVICE_INTERFACE_DETAIL_DATA_W);
        if (!SetupDiGetDeviceInterfaceDetailW(devInfo, &ifData, detail, needed, nullptr, nullptr)) {
            continue;
        }

        bool canWrite = false;
        HANDLE h = CreateFileW(
            detail->DevicePath,
            probeOnly ? 0 : (GENERIC_READ | GENERIC_WRITE),
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            nullptr,
            OPEN_EXISTING,
            FILE_FLAG_OVERLAPPED,
            nullptr
        );
        if (!probeOnly && h != INVALID_HANDLE_VALUE) {
            canWrite = true;
        }
        if (h == INVALID_HANDLE_VALUE) {
            h = CreateFileW(
                detail->DevicePath,
                GENERIC_READ,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                nullptr,
                OPEN_EXISTING,
                FILE_FLAG_OVERLAPPED,
                nullptr
            );
        }
        if (h == INVALID_HANDLE_VALUE) {
            continue;
        }

        HIDD_ATTRIBUTES attrs = {};
        attrs.Size = sizeof(attrs);
        bool matched = false;
        bool isBt = false;
        uint16_t inLen = 64;
        uint16_t outLen = 48;
        uint16_t featLen = 64;

        if (HidD_GetAttributes(h, &attrs) &&
            attrs.VendorID == kSonyVendorId &&
            isDualSensePid(attrs.ProductID)) {
            PHIDP_PREPARSED_DATA preparsed = nullptr;
            if (HidD_GetPreparsedData(h, &preparsed) && preparsed) {
                HIDP_CAPS caps = {};
                if (HidP_GetCaps(preparsed, &caps) == HIDP_STATUS_SUCCESS &&
                    caps.UsagePage == kUsagePageGenericDesktop &&
                    caps.Usage == kUsageIdGamepad) {
                    matched = true;
                    inLen = caps.InputReportByteLength > 0 ? caps.InputReportByteLength : 64;
                    outLen = caps.OutputReportByteLength > 0 ? caps.OutputReportByteLength : 48;
                    featLen = caps.FeatureReportByteLength > 0 ? caps.FeatureReportByteLength : 64;
                    isBt = (inLen > 64);
                }
                HidD_FreePreparsedData(preparsed);
            }
        }

        if (matched) {
            found.isBluetooth = isBt;
            found.productId = attrs.ProductID;
            found.inputReportLen = inLen;
            found.outputReportLen = outLen;
            found.featureReportLen = featLen;
            found.canWrite = canWrite;
            if (probeOnly) {
                CloseHandle(h);
                found.handle = nullptr; // non-INVALID sentinel
            } else {
                found.handle = h;
            }
            break;
        }

        CloseHandle(h);
    }

    SetupDiDestroyDeviceInfoList(devInfo);
    return found;
}

} // namespace

DualSenseGamepad::DualSenseGamepad() {
    initDefaultOutputState(outputState_);
    stopEvent_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    writeWakeEvent_ = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    initialProbeEvent_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
}

DualSenseGamepad::~DualSenseGamepad() {
    stop();
    if (stopEvent_) {
        CloseHandle(stopEvent_);
        stopEvent_ = nullptr;
    }
    if (writeWakeEvent_) {
        CloseHandle(writeWakeEvent_);
        writeWakeEvent_ = nullptr;
    }
    if (initialProbeEvent_) {
        CloseHandle(initialProbeEvent_);
        initialProbeEvent_ = nullptr;
    }
}

DualSenseProbeInfo DualSenseGamepad::probeConnected() {
    DualSenseProbeInfo info;
    OpenedDualSense dev = findDualSenseDevice(true);
    if (dev.handle != INVALID_HANDLE_VALUE) {
        info.connected = true;
        info.isBluetooth = dev.isBluetooth;
        info.productId = dev.productId;
    }
    return info;
}

bool DualSenseGamepad::start(
    const GamepadMappingConfig& mapping,
    bool enableRumble,
    float rumbleIntensity,
    bool isPs5,
    DualSenseCallbacks callbacks
) {
    if (running_.load()) {
        return true;
    }
    mapping_ = mapping;
    enableRumble_ = enableRumble;
    rumbleIntensity_ = std::clamp(rumbleIntensity, 0.1f, 2.0f);
    isPs5_ = isPs5;
    callbacks_ = std::move(callbacks);

    {
        std::lock_guard<std::mutex> lock(outputMutex_);
        initDefaultOutputState(outputState_);
        outputDirty_ = false;
        rumbleActive_ = false;
        rumbleEndQpc_ = 0;
        lastRumbleWeak_ = 0;
        lastRumbleStrong_ = 0;
    }

    resetTouchTracking();
    reportCount_.store(0);
    inputRateHz_.store(0.0);
    connected_.store(false);
    isBluetooth_.store(false);
    stopRequested_.store(false);
    if (stopEvent_) ResetEvent(stopEvent_);
    if (writeWakeEvent_) ResetEvent(writeWakeEvent_);
    if (initialProbeEvent_) ResetEvent(initialProbeEvent_);

    running_.store(true);
    ioThread_ = std::thread(&DualSenseGamepad::ioThreadMain, this);
    if (initialProbeEvent_) {
        WaitForSingleObject(initialProbeEvent_, 250);
    }
    return true;
}

void DualSenseGamepad::stop() {
    if (!running_.load() && !ioThread_.joinable()) {
        return;
    }
    stopRequested_.store(true);
    if (stopEvent_) {
        SetEvent(stopEvent_);
    }
    if (initialProbeEvent_) {
        SetEvent(initialProbeEvent_);
    }
    if (ioThread_.joinable()) {
        ioThread_.join();
    }
    running_.store(false);
    connected_.store(false);
    isBluetooth_.store(false);
    inputRateHz_.store(0.0);
}

void DualSenseGamepad::setRumble(float low, float high, uint32_t durationMs) {
    if (!enableRumble_) {
        return;
    }
    const float l = std::clamp(low * rumbleIntensity_, 0.0f, 1.0f);
    const float h = std::clamp(high * rumbleIntensity_, 0.0f, 1.0f);
    const uint8_t strongMotor = static_cast<uint8_t>(std::lround(l * 255.0f));
    const uint8_t weakMotor = static_cast<uint8_t>(std::lround(h * 255.0f));
    const uint32_t clampedDur = std::min<uint32_t>(durationMs, 5000);
    const bool active = (weakMotor > 0 || strongMotor > 0) && clampedDur > 0;
    const int64_t endQpc = active
        ? (queryQpcNow() + (queryQpcFreq() * static_cast<int64_t>(clampedDur)) / 1000LL)
        : 0;

    bool shouldWake = false;
    {
        std::lock_guard<std::mutex> lock(outputMutex_);
        if (weakMotor != lastRumbleWeak_ || strongMotor != lastRumbleStrong_ || active != rumbleActive_) {
            outputState_[2] = weakMotor;
            outputState_[3] = strongMotor;
            setBit(outputState_, 0, 0, true);
            setBit(outputState_, 0, 1, true);
            lastRumbleWeak_ = weakMotor;
            lastRumbleStrong_ = strongMotor;
            outputDirty_ = true;
            shouldWake = true;
        }
        rumbleActive_ = active;
        rumbleEndQpc_ = endQpc;
    }

    if (shouldWake && writeWakeEvent_) {
        SetEvent(writeWakeEvent_);
    }
}

void DualSenseGamepad::setTriggerEffects(
    bool hasLeft,
    uint8_t typeLeft,
    const uint8_t* leftParams,
    size_t leftLen,
    bool hasRight,
    uint8_t typeRight,
    const uint8_t* rightParams,
    size_t rightLen
) {
    if (!hasLeft && !hasRight) {
        return;
    }

    std::array<uint8_t, kTriggerParamBytes> normLeft{};
    std::array<uint8_t, kTriggerParamBytes> normRight{};
    if (hasLeft && leftParams && leftLen > 0) {
        std::memcpy(normLeft.data(), leftParams, std::min(leftLen, kTriggerParamBytes));
    }
    if (hasRight && rightParams && rightLen > 0) {
        std::memcpy(normRight.data(), rightParams, std::min(rightLen, kTriggerParamBytes));
    }

    bool changed = false;
    {
        std::lock_guard<std::mutex> lock(outputMutex_);
        if (hasRight) {
            if (outputState_[10] != typeRight ||
                std::memcmp(outputState_.data() + 11, normRight.data(), kTriggerParamBytes) != 0) {
                outputState_[10] = typeRight;
                std::memcpy(outputState_.data() + 11, normRight.data(), kTriggerParamBytes);
                setBit(outputState_, 0, 2, true);
                changed = true;
            }
        }
        if (hasLeft) {
            if (outputState_[21] != typeLeft ||
                std::memcmp(outputState_.data() + 22, normLeft.data(), kTriggerParamBytes) != 0) {
                outputState_[21] = typeLeft;
                std::memcpy(outputState_.data() + 22, normLeft.data(), kTriggerParamBytes);
                setBit(outputState_, 0, 3, true);
                changed = true;
            }
        }
        if (changed) {
            outputDirty_ = true;
        }
    }

    if (changed && writeWakeEvent_) {
        SetEvent(writeWakeEvent_);
    }
}

void DualSenseGamepad::setLedColor(uint8_t r, uint8_t g, uint8_t b) {
    bool changed = false;
    {
        std::lock_guard<std::mutex> lock(outputMutex_);
        if (outputState_[44] != r || outputState_[45] != g || outputState_[46] != b) {
            outputState_[44] = r;
            outputState_[45] = g;
            outputState_[46] = b;
            setBit(outputState_, 1, 2, true);
            setBit(outputState_, 1, 3, false);
            outputDirty_ = true;
            changed = true;
        }
    }
    if (changed && writeWakeEvent_) {
        SetEvent(writeWakeEvent_);
    }
}

void DualSenseGamepad::resetTouchTracking() {
    touchIdNext_ = 0;
    activeTouchIds_[0] = -1;
    activeTouchIds_[1] = -1;
}

int16_t DualSenseGamepad::normalizeStickAxis(uint8_t raw) const {
    // DualSense HID: 0 = left/up, 255 = right/down (matches PS5 Remote Play polarity directly)
    float norm = (static_cast<float>(raw) - 127.5f) / 127.5f;
    const float dz = std::clamp(mapping_.deadZone, 0.0f, 0.5f);
    const float absNorm = std::fabs(norm);
    if (absNorm <= dz) {
        return 0;
    }

    float scaled = (absNorm - dz) / std::max(0.001f, 1.0f - dz);
    if (mapping_.edgeCompensation > 0.0f) {
        scaled = std::min(1.0f, scaled * (1.0f + mapping_.edgeCompensation));
    }
    float signedVal = (norm < 0.0f ? -1.0f : 1.0f) * std::clamp(scaled, 0.0f, 1.0f);
    if (signedVal <= -1.0f) return -32768;
    return static_cast<int16_t>(std::lround(signedVal * 32767.0f));
}

void DualSenseGamepad::parseTouchState(const uint8_t* buf, size_t len, size_t touchOff, GamepadState& outState) {
    if (len < touchOff + 8) {
        outState.touchIdNext = touchIdNext_;
        outState.hasTouch = false;
        return;
    }

    bool anyActive = false;
    for (int slot = 0; slot < 2; ++slot) {
        const size_t off = touchOff + static_cast<size_t>(slot) * 4;
        const uint8_t rawId = buf[off];
        if ((rawId & kTouchInactiveMask) != 0) {
            activeTouchIds_[slot] = -1;
            outState.touches[slot].id = -1;
            outState.touches[slot].x = 0;
            outState.touches[slot].y = 0;
            continue;
        }

        if (activeTouchIds_[slot] < 0) {
            activeTouchIds_[slot] = static_cast<int32_t>(touchIdNext_);
            touchIdNext_ = static_cast<uint8_t>((touchIdNext_ + 1) & 0x7F);
        }

        const uint16_t rawX = static_cast<uint16_t>(((buf[off + 2] & 0x0F) << 8) | buf[off + 1]);
        const uint16_t rawY = static_cast<uint16_t>((buf[off + 3] << 4) | (buf[off + 2] >> 4));
        const uint16_t clampedX = std::min<uint16_t>(rawX, 1919);
        uint16_t clampedY = std::min<uint16_t>(rawY, 1079);
        if (!isPs5_) {
            clampedY = static_cast<uint16_t>(std::lround((static_cast<float>(clampedY) / 1079.0f) * 941.0f));
        }

        outState.touches[slot].id = activeTouchIds_[slot];
        outState.touches[slot].x = clampedX;
        outState.touches[slot].y = clampedY;
        anyActive = true;
    }

    outState.touchIdNext = touchIdNext_;
    outState.hasTouch = anyActive;
}

bool DualSenseGamepad::parseInputReport(const uint8_t* buf, DWORD len, bool isBluetooth, GamepadState& outState) {
    if (!buf || len < 10) {
        return false;
    }

    const uint8_t reportId = buf[0];
    size_t base = 0;
    size_t touchOff = 0;
    bool hasTouchData = false;
    bool isBtShort = false;

    if (!isBluetooth && reportId == kReportIdUsb && len >= 41) {
        // Win32 ReadFile includes reportId at buf[0]
        base = 1;
        touchOff = 33;
        hasTouchData = true;
    } else if (isBluetooth && reportId == kReportIdBtFull && len >= 42) {
        base = 2;
        touchOff = 34;
        hasTouchData = true;
    } else if (isBluetooth && reportId == kReportIdUsb && len >= 10) {
        // Compact BT fallback report: [0]=0x01, [1..4]=axes, [5..7]=buttons, [8..9]=triggers
        isBtShort = true;
    } else if (reportId == kReportIdUsb && len >= 41) {
        base = 1;
        touchOff = 33;
        hasTouchData = true;
    } else {
        return false;
    }

    GamepadState st;
    if (isBtShort) {
        st.leftX = normalizeStickAxis(buf[1]);
        st.leftY = normalizeStickAxis(buf[2]);
        st.rightX = normalizeStickAxis(buf[3]);
        st.rightY = normalizeStickAxis(buf[4]);

        const uint8_t k0 = buf[5];
        const uint8_t k1 = buf[6];
        const uint8_t k2 = buf[7];
        const uint8_t dpad = k0 & 0x0F;
        if (dpad != kDpadNeutral) {
            if (dpad == 0 || dpad == 1 || dpad == 7) st.buttons |= mapActionIndexToMask(12, mapping_);
            if (dpad == 1 || dpad == 2 || dpad == 3) st.buttons |= mapActionIndexToMask(15, mapping_);
            if (dpad == 3 || dpad == 4 || dpad == 5) st.buttons |= mapActionIndexToMask(13, mapping_);
            if (dpad == 5 || dpad == 6 || dpad == 7) st.buttons |= mapActionIndexToMask(14, mapping_);
        }
        if (k0 & 0x10) st.buttons |= mapActionIndexToMask(2, mapping_);
        if (k0 & 0x20) st.buttons |= mapActionIndexToMask(0, mapping_);
        if (k0 & 0x40) st.buttons |= mapActionIndexToMask(1, mapping_);
        if (k0 & 0x80) st.buttons |= mapActionIndexToMask(3, mapping_);
        if (k1 & 0x01) st.buttons |= mapActionIndexToMask(4, mapping_);
        if (k1 & 0x02) st.buttons |= mapActionIndexToMask(5, mapping_);
        if (k1 & 0x10) st.buttons |= mapActionIndexToMask(8, mapping_);
        if (k1 & 0x20) st.buttons |= mapActionIndexToMask(9, mapping_);
        if (k1 & 0x40) st.buttons |= mapActionIndexToMask(10, mapping_);
        if (k1 & 0x80) st.buttons |= mapActionIndexToMask(11, mapping_);
        if (k2 & 0x01) st.buttons |= mapActionIndexToMask(16, mapping_);
        if (k2 & 0x02) st.buttons |= mapActionIndexToMask(17, mapping_);

        const uint8_t l2 = buf[8];
        const uint8_t r2 = buf[9];
        st.l2State = (l2 > kTriggerDeadzone) ? l2 : 0;
        st.r2State = (r2 > kTriggerDeadzone) ? r2 : 0;
        if (st.l2State > 0 || (k1 & 0x04) != 0) st.buttons |= ControllerButtons::L2_ANALOG;
        if (st.r2State > 0 || (k1 & 0x08) != 0) st.buttons |= ControllerButtons::R2_ANALOG;
        st.touchIdNext = touchIdNext_;
        outState = st;
        return true;
    }

    st.leftX = normalizeStickAxis(buf[base + 0]);
    st.leftY = normalizeStickAxis(buf[base + 1]);
    st.rightX = normalizeStickAxis(buf[base + 2]);
    st.rightY = normalizeStickAxis(buf[base + 3]);

    const uint8_t l2 = buf[base + 4];
    const uint8_t r2 = buf[base + 5];
    const uint8_t k0 = buf[base + 7];
    const uint8_t k1 = buf[base + 8];
    const uint8_t k2 = buf[base + 9];

    const uint8_t dpad = k0 & 0x0F;
    if (dpad != kDpadNeutral) {
        if (dpad == 0 || dpad == 1 || dpad == 7) st.buttons |= mapActionIndexToMask(12, mapping_); // Up
        if (dpad == 1 || dpad == 2 || dpad == 3) st.buttons |= mapActionIndexToMask(15, mapping_); // Right
        if (dpad == 3 || dpad == 4 || dpad == 5) st.buttons |= mapActionIndexToMask(13, mapping_); // Down
        if (dpad == 5 || dpad == 6 || dpad == 7) st.buttons |= mapActionIndexToMask(14, mapping_); // Left
    }
    if (k0 & 0x10) st.buttons |= mapActionIndexToMask(2, mapping_);  // Square
    if (k0 & 0x20) st.buttons |= mapActionIndexToMask(0, mapping_);  // Cross
    if (k0 & 0x40) st.buttons |= mapActionIndexToMask(1, mapping_);  // Circle
    if (k0 & 0x80) st.buttons |= mapActionIndexToMask(3, mapping_);  // Triangle
    if (k1 & 0x01) st.buttons |= mapActionIndexToMask(4, mapping_);  // L1
    if (k1 & 0x02) st.buttons |= mapActionIndexToMask(5, mapping_);  // R1
    if (k1 & 0x10) st.buttons |= mapActionIndexToMask(8, mapping_);  // Create
    if (k1 & 0x20) st.buttons |= mapActionIndexToMask(9, mapping_);  // Options
    if (k1 & 0x40) st.buttons |= mapActionIndexToMask(10, mapping_); // L3
    if (k1 & 0x80) st.buttons |= mapActionIndexToMask(11, mapping_); // R3
    if (k2 & 0x01) st.buttons |= mapActionIndexToMask(16, mapping_); // PS
    if (k2 & 0x02) st.buttons |= mapActionIndexToMask(17, mapping_); // Touchpad click

    st.l2State = (l2 > kTriggerDeadzone) ? l2 : 0;
    st.r2State = (r2 > kTriggerDeadzone) ? r2 : 0;
    if (st.l2State > 0 || (k1 & 0x04) != 0) st.buttons |= ControllerButtons::L2_ANALOG;
    if (st.r2State > 0 || (k1 & 0x08) != 0) st.buttons |= ControllerButtons::R2_ANALOG;

    if (hasTouchData) {
        parseTouchState(buf, static_cast<size_t>(len), touchOff, st);
    } else {
        st.touchIdNext = touchIdNext_;
    }

    outState = st;
    return true;
}

bool DualSenseGamepad::sendOutputReport(
    HANDLE handle,
    bool isBluetooth,
    uint16_t outputReportLen,
    OVERLAPPED& ovWrite,
    HANDLE writeEvent,
    const std::array<uint8_t, 47>& state,
    uint8_t& btOutputSeq
) {
    if (handle == INVALID_HANDLE_VALUE) {
        return false;
    }

    std::array<uint8_t, kBtOutputReportBytes> btBuf{};
    std::array<uint8_t, 64> usbBuf{};
    const uint8_t* ptr = nullptr;
    DWORD totalLen = 0;

    if (isBluetooth) {
        btBuf[0] = kOutputReportIdBt;
        btBuf[1] = static_cast<uint8_t>((btOutputSeq & 0x0F) << 4);
        btBuf[2] = 0x10;
        std::memcpy(btBuf.data() + 3, state.data(), state.size());
        const uint32_t crc = computeBtOutputCrc32(kOutputReportIdBt, btBuf.data() + 1, kBtOutputReportBytes - 5);
        btBuf[kBtOutputReportBytes - 4] = static_cast<uint8_t>(crc & 0xFFu);
        btBuf[kBtOutputReportBytes - 3] = static_cast<uint8_t>((crc >> 8) & 0xFFu);
        btBuf[kBtOutputReportBytes - 2] = static_cast<uint8_t>((crc >> 16) & 0xFFu);
        btBuf[kBtOutputReportBytes - 1] = static_cast<uint8_t>((crc >> 24) & 0xFFu);
        btOutputSeq = static_cast<uint8_t>((btOutputSeq + 1) & 0xFFu);
        ptr = btBuf.data();
        totalLen = static_cast<DWORD>(btBuf.size());
    } else {
        usbBuf[0] = kOutputReportIdUsb;
        std::memcpy(usbBuf.data() + 1, state.data(), state.size());
        ptr = usbBuf.data();
        totalLen = static_cast<DWORD>(std::clamp<size_t>(outputReportLen, kUsbOutputReportBytes, usbBuf.size()));
    }

    ResetEvent(writeEvent);
    std::memset(&ovWrite, 0, sizeof(ovWrite));
    ovWrite.hEvent = writeEvent;

    DWORD written = 0;
    BOOL ok = WriteFile(handle, ptr, totalLen, &written, &ovWrite);
    if (!ok) {
        DWORD err = GetLastError();
        if (err != ERROR_IO_PENDING) {
            return false;
        }
        HANDLE waits[2] = { stopEvent_, writeEvent };
        DWORD waitRes = WaitForMultipleObjects(2, waits, FALSE, 20);
        if (waitRes == WAIT_OBJECT_0 + 1) {
            return GetOverlappedResult(handle, &ovWrite, &written, FALSE) != FALSE;
        }
        CancelIoEx(handle, &ovWrite);
        DWORD ignored = 0;
        GetOverlappedResult(handle, &ovWrite, &ignored, TRUE);
        return false;
    }
    return true;
}

void DualSenseGamepad::ioThreadMain() {
    DWORD mmcssIdx = 0;
    HANDLE mmcssHandle = AvSetMmThreadCharacteristicsW(L"Games", &mmcssIdx);
    SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);

    HANDLE readEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    HANDLE writeEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    bool initialProbeSignaled = false;
    auto signalInitialProbe = [&]() {
        if (!initialProbeSignaled) {
            initialProbeSignaled = true;
            if (initialProbeEvent_) {
                SetEvent(initialProbeEvent_);
            }
        }
    };

    if (!readEvent || !writeEvent) {
        signalInitialProbe();
        if (readEvent) CloseHandle(readEvent);
        if (writeEvent) CloseHandle(writeEvent);
        if (mmcssHandle) AvRevertMmThreadCharacteristics(mmcssHandle);
        return;
    }

    while (!stopRequested_.load()) {
        OpenedDualSense dev = findDualSenseDevice(false);
        if (dev.handle == INVALID_HANDLE_VALUE) {
            signalInitialProbe();
            if (WaitForSingleObject(stopEvent_, static_cast<DWORD>(kDisconnectedProbeIntervalMs)) == WAIT_OBJECT_0) {
                break;
            }
            continue;
        }

        // Minimize kernel HID input buffering so every report reflects the latest state
        HidD_SetNumInputBuffers(dev.handle, 2);

        // Request Feature Report 0x05 on Bluetooth to unlock full 78-byte Report 0x31 (with touchpad)
        if (dev.isBluetooth) {
            std::vector<uint8_t> feat(std::max<size_t>(dev.featureReportLen, 64), 0);
            feat[0] = kBtFeatureCalibrationId;
            HidD_GetFeature(dev.handle, feat.data(), static_cast<ULONG>(feat.size()));
        }

        resetTouchTracking();
        connected_.store(true);
        isBluetooth_.store(dev.isBluetooth);
        inputRateHz_.store(0.0);
        signalInitialProbe();

        bool hasLastState = false;
        GamepadState lastState;
        uint8_t btOutputSeq = 0;
        int64_t rateWindowStartQpc = queryQpcNow();
        uint64_t rateWindowCount = 0;
        int64_t lastEmitQpc = 0;

        {
            std::lock_guard<std::mutex> lock(outputMutex_);
            initDefaultOutputState(outputState_);
            outputDirty_ = false;
            rumbleActive_ = false;
            rumbleEndQpc_ = 0;
            lastRumbleWeak_ = 0;
            lastRumbleStrong_ = 0;
        }

        std::vector<uint8_t> readBuf(std::max<size_t>(dev.inputReportLen, 128), 0);
        OVERLAPPED ovRead = {};
        OVERLAPPED ovWrite = {};
        bool readPending = false;
        bool deviceAlive = true;

        auto handleInputBytes = [&](DWORD bytesRead) {
            if (bytesRead == 0) {
                return;
            }
            reportCount_.fetch_add(1);
            rateWindowCount += 1;
            const int64_t nowQpc = queryQpcNow();
            const double elapsedMs = qpcDeltaMs(rateWindowStartQpc, nowQpc);
            if (elapsedMs >= 500.0) {
                inputRateHz_.store(static_cast<double>(rateWindowCount) * 1000.0 / elapsedMs);
                rateWindowStartQpc = nowQpc;
                rateWindowCount = 0;
            }
            GamepadState next;
            if (!parseInputReport(readBuf.data(), bytesRead, dev.isBluetooth, next)) {
                return;
            }
            if (!hasLastState) {
                lastState = next;
                hasLastState = true;
                lastEmitQpc = nowQpc;
                if (callbacks_.onStateChange) {
                    callbacks_.onStateChange(next);
                }
                return;
            }
            if (next == lastState) {
                return;
            }

            const bool isDiscreteEdge =
                (next.buttons != lastState.buttons) ||
                ((next.l2State == 0) != (lastState.l2State == 0)) ||
                ((next.r2State == 0) != (lastState.r2State == 0)) ||
                ((next.leftX == 0) != (lastState.leftX == 0)) ||
                ((next.leftY == 0) != (lastState.leftY == 0)) ||
                ((next.rightX == 0) != (lastState.rightX == 0)) ||
                ((next.rightY == 0) != (lastState.rightY == 0)) ||
                (next.hasTouch != lastState.hasTouch) ||
                (next.touches[0].id != lastState.touches[0].id) ||
                (next.touches[1].id != lastState.touches[1].id);

            const int32_t maxStickDelta = std::max({
                std::abs(static_cast<int>(next.leftX) - static_cast<int>(lastState.leftX)),
                std::abs(static_cast<int>(next.leftY) - static_cast<int>(lastState.leftY)),
                std::abs(static_cast<int>(next.rightX) - static_cast<int>(lastState.rightX)),
                std::abs(static_cast<int>(next.rightY) - static_cast<int>(lastState.rightY)),
            });
            const int32_t maxTrigDelta = std::max(
                std::abs(static_cast<int>(next.l2State) - static_cast<int>(lastState.l2State)),
                std::abs(static_cast<int>(next.r2State) - static_cast<int>(lastState.r2State))
            );
            int32_t maxTouchDelta = 0;
            for (int i = 0; i < 2; ++i) {
                if (next.touches[i].id >= 0 && lastState.touches[i].id == next.touches[i].id) {
                    maxTouchDelta = std::max({
                        maxTouchDelta,
                        std::abs(static_cast<int>(next.touches[i].x) - static_cast<int>(lastState.touches[i].x)),
                        std::abs(static_cast<int>(next.touches[i].y) - static_cast<int>(lastState.touches[i].y)),
                    });
                }
            }

            const double sinceLastEmitMs = (lastEmitQpc > 0) ? qpcDeltaMs(lastEmitQpc, nowQpc) : 1000.0;
            bool shouldEmit = false;
            if (isDiscreteEdge || maxStickDelta >= 2048 || maxTrigDelta >= 16) {
                shouldEmit = true;
            } else if (maxStickDelta < 300 && maxTrigDelta < 2 && maxTouchDelta < 4) {
                shouldEmit = (sinceLastEmitMs >= 16.0);
            } else {
                shouldEmit = (sinceLastEmitMs >= 8.0);
            }

            if (shouldEmit) {
                lastState = next;
                lastEmitQpc = nowQpc;
                if (callbacks_.onStateChange) {
                    callbacks_.onStateChange(next);
                }
            }
        };

        auto armRead = [&]() -> bool {
            ResetEvent(readEvent);
            std::memset(&ovRead, 0, sizeof(ovRead));
            ovRead.hEvent = readEvent;
            DWORD bytesRead = 0;
            BOOL ok = ReadFile(dev.handle, readBuf.data(), static_cast<DWORD>(readBuf.size()), &bytesRead, &ovRead);
            if (ok) {
                // Completed synchronously; handle immediately
                readPending = false;
                handleInputBytes(bytesRead);
                return true;
            }
            DWORD err = GetLastError();
            if (err == ERROR_IO_PENDING) {
                readPending = true;
                return true;
            }
            return false;
        };

        auto flushPendingOutput = [&]() {
            if (!dev.canWrite) return;
            std::array<uint8_t, 47> snapshot{};
            bool shouldSend = false;
            const int64_t nowQpc = queryQpcNow();
            {
                std::lock_guard<std::mutex> lock(outputMutex_);
                if (rumbleActive_ && rumbleEndQpc_ > 0 && nowQpc >= rumbleEndQpc_) {
                    rumbleActive_ = false;
                    rumbleEndQpc_ = 0;
                    outputState_[2] = 0;
                    outputState_[3] = 0;
                    setBit(outputState_, 0, 0, true);
                    setBit(outputState_, 0, 1, true);
                    lastRumbleWeak_ = 0;
                    lastRumbleStrong_ = 0;
                    outputDirty_ = true;
                }
                if (outputDirty_) {
                    snapshot = outputState_;
                    // Clear one-shot modifier bits after snapshotting (matching dualsenseHid.ts)
                    setBit(outputState_, 0, 2, false);
                    setBit(outputState_, 0, 3, false);
                    setBit(outputState_, 1, 2, false);
                    outputDirty_ = false;
                    shouldSend = true;
                }
            }
            if (shouldSend) {
                sendOutputReport(dev.handle, dev.isBluetooth, dev.outputReportLen, ovWrite, writeEvent, snapshot, btOutputSeq);
            }
        };

        while (!stopRequested_.load() && deviceAlive) {
            if (!readPending) {
                if (!armRead()) {
                    deviceAlive = false;
                    break;
                }
                if (!readPending) {
                    // Synchronous read completed; also flush any pending output without starving writes
                    flushPendingOutput();
                    continue;
                }
            }

            bool waitRumble = false;
            {
                std::lock_guard<std::mutex> lock(outputMutex_);
                waitRumble = rumbleActive_;
            }
            const DWORD waitMs = waitRumble ? 15u : 250u;
            HANDLE handles[3] = { stopEvent_, readEvent, writeWakeEvent_ };
            DWORD waitRes = WaitForMultipleObjects(3, handles, FALSE, waitMs);

            if (waitRes == WAIT_OBJECT_0 || stopRequested_.load()) {
                break;
            }

            if (waitRes == WAIT_OBJECT_0 + 1) {
                DWORD bytesRead = 0;
                BOOL ok = GetOverlappedResult(dev.handle, &ovRead, &bytesRead, FALSE);
                readPending = false;
                if (!ok) {
                    deviceAlive = false;
                    break;
                }
                handleInputBytes(bytesRead);
                // Check output expiry/dirty without waiting for next idle cycle
                flushPendingOutput();
            } else if (waitRes == WAIT_OBJECT_0 + 2 || waitRes == WAIT_TIMEOUT) {
                flushPendingOutput();
            }
        }

        // Cancel pending overlapped reads before closing handle or sending final reset
        if (readPending) {
            CancelIoEx(dev.handle, &ovRead);
            DWORD ignored = 0;
            GetOverlappedResult(dev.handle, &ovRead, &ignored, TRUE);
        }

        // Best-effort neutral rumble and triggers-off on exit while device is still alive
        if (dev.canWrite && deviceAlive) {
            std::array<uint8_t, 47> resetState{};
            initDefaultOutputState(resetState);
            setBit(resetState, 0, 0, true);
            setBit(resetState, 0, 1, true);
            setBit(resetState, 0, 2, true);
            setBit(resetState, 0, 3, true);
            sendOutputReport(dev.handle, dev.isBluetooth, dev.outputReportLen, ovWrite, writeEvent, resetState, btOutputSeq);
        }

        CancelIoEx(dev.handle, nullptr);
        CloseHandle(dev.handle);

        connected_.store(false);
        isBluetooth_.store(false);
        inputRateHz_.store(0.0);

        if (!deviceAlive && hasLastState) {
            GamepadState neutral;
            if (lastState != neutral && callbacks_.onStateChange) {
                callbacks_.onStateChange(neutral);
            }
        }
    }

    signalInitialProbe();
    CloseHandle(readEvent);
    CloseHandle(writeEvent);
    if (mmcssHandle) {
        AvRevertMmThreadCharacteristics(mmcssHandle);
    }
}

} // namespace peasyo::native
