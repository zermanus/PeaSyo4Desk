#include "native_player.h"

namespace peasyo::native {

NativePlayer::NativePlayer() = default;

NativePlayer::~NativePlayer() {
    stop();
}

PlayerCapabilities NativePlayer::getCapabilities() {
    PlayerCapabilities caps;
    auto d3d = D3D11Renderer::probeCapabilities();
    auto vid = MfVideoDecoder::probeCapabilities();
    bool opus = AudioEngine::probeOpusMft();

    caps.supported = d3d.ok && (vid.h264 || vid.hevc);
    caps.h264 = vid.h264;
    caps.hevc = vid.hevc;
    caps.hevcHdr = vid.hevcHdr;
    caps.opusMft = opus;
    caps.tearingSupported = d3d.tearingSupported;
    caps.hdrDisplaySupported = d3d.hdrDisplaySupported;
    caps.refreshRateHz = d3d.refreshRateHz;
    caps.adapterName = d3d.adapterName;
    return caps;
}

bool NativePlayer::start(const PlayerConfig& config, NativePlayerCallbacks callbacks, std::string& errorOut) {
    if (started_.load()) {
        return true;
    }

    config_ = config;
    callbacks_ = std::move(callbacks);

    D3D11RendererCallbacks renderCbs;
    renderCbs.onExitRequested = [this]() {
        emitEvent({ "exit", false, "" });
    };
    renderCbs.onMenuRequested = [this]() {
        emitEvent({ "menu_requested", true, "" });
    };
    renderCbs.onHudToggled = [this](bool visible) {
        emitEvent({ "hud_toggled", visible, "" });
    };
    renderCbs.onMuteToggleRequested = [this]() {
        bool next = !audioEngine_.isMuted();
        audioEngine_.setMuted(next);
        emitEvent({ "mute_toggled", next, "" });
    };
    renderCbs.onFullscreenToggled = [this](bool fs) {
        emitEvent({ "fullscreen_toggled", fs, "" });
    };
    renderCbs.onWindowBoundsChanged = [this](const WindowClientBounds& b) {
        char buf[160] = {};
        std::snprintf(
            buf, sizeof(buf),
            "%d,%d,%u,%u,%u,%d,%d,%d",
            b.x, b.y, b.width, b.height, b.dpi,
            b.minimized ? 1 : 0,
            b.visible ? 1 : 0,
            b.fullscreen ? 1 : 0
        );
        emitEvent({ "window_bounds", b.visible && !b.minimized, buf });
    };
    renderCbs.onFirstFramePresented = [this](const std::string& diag) {
        emitEvent({
            "first_frame",
            true,
            std::string("hw=") + (videoDecoder_.isHardwareAccelerated() ? "1" : "0") +
                " async=" + (videoDecoder_.isAsyncMft() ? "1" : "0") + " " + diag
        });
    };
    renderCbs.onTouchStateChange = [this](const TouchInputSnapshot& snap) {
        {
            std::lock_guard<std::mutex> lock(inputMutex_);
            touchState_ = snap;
        }
        emitMergedControllerState();
    };
    renderCbs.onError = [this](const std::string& msg) {
        emitEvent({ "error", false, msg });
    };
    renderCbs.getHudStats = [this]() {
        return getStats();
    };

    if (!renderer_.start(config_.video, std::move(renderCbs), errorOut)) {
        return false;
    }

    if (!videoDecoder_.init(
            config_.video,
            &renderer_,
            [this](const std::string& msg) { emitEvent({ "error", false, msg }); },
            errorOut)) {
        renderer_.shutdown();
        return false;
    }

    if (!videoDecoder_.start(errorOut)) {
        videoDecoder_.shutdown();
        renderer_.shutdown();
        return false;
    }

    // Audio is best-effort: don't abort video stream if audio endpoint isn't present
    std::string audioErr;
    if (audioEngine_.configure(config_.audio, audioErr)) {
        audioEngine_.start(audioErr);
    }

    if (config_.enableXInput) {
        XInputCallbacks xcbs;
        xcbs.onStateChange = [this](const GamepadState& st) {
            {
                std::lock_guard<std::mutex> lock(inputMutex_);
                xinputState_ = st;
            }
            emitMergedControllerState();
        };
        xcbs.onHudToggleChord = [this]() {
            bool next = !renderer_.isHudVisible();
            renderer_.setHudVisible(next);
            emitEvent({ "hud_toggled", next, "" });
        };
        xcbs.onExitChord = [this]() {
            emitEvent({ "exit", false, "" });
        };
        xinput_.start(config_.gamepad, config_.enableRumble, config_.rumbleIntensity, std::move(xcbs));
    }

    started_.store(true);
    return true;
}

void NativePlayer::stop() {
    if (!started_.exchange(false)) {
        return;
    }
    xinput_.stop();
    audioEngine_.shutdown();
    videoDecoder_.shutdown();
    renderer_.shutdown();
}

void NativePlayer::pushVideoSample(const uint8_t* data, size_t size, uint32_t framesLost) {
    if (!started_.load()) return;
    videoDecoder_.pushSample(data, size, framesLost);
}

bool NativePlayer::configureAudio(const AudioStreamConfig& config, std::string& errorOut) {
    audioEngine_.stop();
    if (!audioEngine_.configure(config, errorOut)) {
        return false;
    }
    return audioEngine_.start(errorOut);
}

bool NativePlayer::pushAudioOpus(const uint8_t* data, size_t size) {
    if (!started_.load()) return false;
    return audioEngine_.pushOpusPacket(data, size);
}

void NativePlayer::setRumble(float low, float high, uint32_t durationMs) {
    xinput_.setRumble(low, high, durationMs);
}

void NativePlayer::updateNetStats(const NetStats& stats) {
    std::lock_guard<std::mutex> lock(netStatsMutex_);
    netStats_ = stats;
}

void NativePlayer::setHudVisible(bool visible) {
    renderer_.setHudVisible(visible);
}

void NativePlayer::setMuted(bool muted) {
    audioEngine_.setMuted(muted);
}

void NativePlayer::setFullscreen(bool fullscreen) {
    renderer_.setFullscreen(fullscreen);
}

void NativePlayer::setVideoFormat(VideoFormatMode mode) {
    renderer_.setVideoFormat(mode);
}

void NativePlayer::setBrightness(float brightness) {
    renderer_.setBrightness(brightness);
}

void NativePlayer::setWindowVisible(bool visible) {
    renderer_.setWindowVisible(visible);
}

void NativePlayer::focusWindow() {
    renderer_.focusWindow();
}

WindowClientBounds NativePlayer::getWindowBounds() const {
    return renderer_.getWindowBounds();
}

bool NativePlayer::attachOverlayHwnd(uintptr_t overlayHwnd) {
    return renderer_.attachOverlayHwnd(overlayHwnd);
}

void NativePlayer::setOverlayOpen(bool open) {
    renderer_.setOverlayOpen(open);
}

void NativePlayer::setTouchpadConfig(const TouchpadOverlayConfig& config, uint32_t previewMs) {
    renderer_.setTouchpadConfig(config, previewMs);
}

void NativePlayer::emitMergedControllerState() {
    if (!callbacks_.onControllerState) return;
    GamepadState merged;
    {
        std::lock_guard<std::mutex> lock(inputMutex_);
        merged = xinputState_;
        merged.touchIdNext = touchState_.touchIdNext;
        merged.touches[0] = touchState_.touches[0];
        merged.touches[1] = touchState_.touches[1];
        merged.hasTouch = (touchState_.touches[0].id >= 0 || touchState_.touches[1].id >= 0);
        if (touchState_.buttonPressed) {
            merged.buttons |= ControllerButtons::TOUCHPAD;
        }
    }
    callbacks_.onControllerState(merged);
}

void NativePlayer::emitEvent(const NativePlayerEvent& ev) {
    if (callbacks_.onEvent) {
        callbacks_.onEvent(ev);
    }
}

NativeStatsSnapshot NativePlayer::getStats() const {
    NativeStatsSnapshot st;
    st.fps = renderer_.getPresentFps();
    st.decodedFrames = videoDecoder_.getDecodedFrames();
    st.presentedFrames = renderer_.getPresentedFrames();
    st.droppedFrames = renderer_.getDroppedFrames() + videoDecoder_.getDroppedPackets();
    st.framesLost = videoDecoder_.getFramesLost();
    st.queueAvgMs = renderer_.getQueueAvgMs();
    st.decodeAvgMs = renderer_.getDecodeAvgMs();
    st.renderAvgMs = renderer_.getRenderAvgMs();
    st.clientTotalAvgMs = renderer_.getClientTotalAvgMs();
    st.audioBufferedMs = audioEngine_.getBufferedMs();
    st.audioUnderruns = audioEngine_.getUnderruns();
    st.audioTrims = audioEngine_.getTrims();
    {
        std::lock_guard<std::mutex> lock(netStatsMutex_);
        st.rttMs = netStats_.rttMs;
        st.packetLossRatio = netStats_.packetLossRatio;
        st.bitrateMbps = netStats_.measuredBitrateMbps;
    }
    st.tearingActive = renderer_.isTearingActive();
    st.hdrOutputActive = renderer_.isHdrOutputActive();
    st.hwDecodeActive = videoDecoder_.isHardwareAccelerated();
    st.codecName = videoCodecToName(config_.video.codec);
    st.width = config_.video.width;
    st.height = config_.video.height;
    st.refreshRateHz = renderer_.getRefreshRateHz();
    st.xinputConnected = xinput_.isConnected();
    st.hudVisible = renderer_.isHudVisible();
    st.muted = audioEngine_.isMuted();
    st.fullscreen = renderer_.isFullscreen();
    return st;
}

} // namespace peasyo::native
