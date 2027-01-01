#pragma once

#include "audio_engine.h"
#include "d3d11_renderer.h"
#include "dualsense_gamepad.h"
#include "mf_video_decoder.h"
#include "player_types.h"
#include "xinput_gamepad.h"

#include <atomic>
#include <functional>
#include <mutex>
#include <string>

namespace peasyo::native {

struct NativePlayerEvent {
    std::string type; // "exit", "hud_toggled", "mute_toggled", "fullscreen_toggled", "first_frame", "error"
    bool boolValue = false;
    std::string message;
};

struct NativePlayerCallbacks {
    std::function<void(const GamepadState&)> onControllerState;
    std::function<void(const NativePlayerEvent&)> onEvent;
};

class NativePlayer {
public:
    NativePlayer();
    ~NativePlayer();

    NativePlayer(const NativePlayer&) = delete;
    NativePlayer& operator=(const NativePlayer&) = delete;

    static PlayerCapabilities getCapabilities();

    bool start(const PlayerConfig& config, NativePlayerCallbacks callbacks, std::string& errorOut);
    void stop();

    void pushVideoSample(const uint8_t* data, size_t size, uint32_t framesLost = 0);
    bool configureAudio(const AudioStreamConfig& config, std::string& errorOut);
    bool pushAudioOpus(const uint8_t* data, size_t size);
    void setRumble(float low, float high, uint32_t durationMs);
    void setDualSenseTriggerEffects(
        bool hasLeft,
        uint8_t typeLeft,
        const uint8_t* leftParams,
        size_t leftLen,
        bool hasRight,
        uint8_t typeRight,
        const uint8_t* rightParams,
        size_t rightLen
    );
    void setDualSenseLed(uint8_t r, uint8_t g, uint8_t b);
    void updateNetStats(const NetStats& stats);

    void setHudVisible(bool visible);
    void setMuted(bool muted);
    void setFullscreen(bool fullscreen);
    void setVideoFormat(VideoFormatMode mode);
    void setBrightness(float brightness);
    void setWindowVisible(bool visible);
    void focusWindow();

    WindowClientBounds getWindowBounds() const;
    bool attachOverlayHwnd(uintptr_t overlayHwnd);
    void setOverlayOpen(bool open);
    void setTouchpadConfig(const TouchpadOverlayConfig& config, uint32_t previewMs = 0);

    NativeStatsSnapshot getStats() const;

private:
    enum class ActiveGamepadSource {
        None,
        XInput,
        DualSense,
    };

    void emitMergedControllerState();
    void emitEvent(const NativePlayerEvent& ev);

    PlayerConfig config_;
    NativePlayerCallbacks callbacks_;

    D3D11Renderer renderer_;
    MfVideoDecoder videoDecoder_;
    AudioEngine audioEngine_;
    XInputGamepad xinput_;
    DualSenseGamepad dualsense_;

    std::atomic<bool> started_{false};
    mutable std::mutex netStatsMutex_;
    NetStats netStats_;

    std::mutex inputMutex_;
    GamepadState xinputState_;
    GamepadState dualsenseState_;
    ActiveGamepadSource lastActiveGamepad_ = ActiveGamepadSource::None;
    TouchInputSnapshot touchState_;
};

} // namespace peasyo::native
