#pragma once

#include "player_types.h"

#include <atomic>
#include <cstdint>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include <audioclient.h>
#include <mfapi.h>
#include <mftransform.h>
#include <mmdeviceapi.h>
#include <wrl/client.h>

namespace peasyo::native {

class AudioEngine {
public:
    AudioEngine();
    ~AudioEngine();

    AudioEngine(const AudioEngine&) = delete;
    AudioEngine& operator=(const AudioEngine&) = delete;

    static bool probeOpusMft();

    bool configure(const AudioStreamConfig& config, std::string& errorOut);
    bool start(std::string& errorOut);
    void stop();
    void shutdown();

    // Thread-safe: called from peasyo-lib onAudioFrame callback
    bool pushOpusPacket(const uint8_t* data, size_t size);

    void setMuted(bool muted) { muted_.store(muted); }
    bool isMuted() const { return muted_.load(); }
    void toggleMute() { muted_.store(!muted_.load()); }

    double getBufferedMs() const;
    uint64_t getUnderruns() const { return underruns_.load(); }
    uint64_t getTrims() const { return trims_.load(); }
    uint32_t getDevicePeriodFrames() const { return devicePeriodFrames_.load(); }

    // Exposed for smoke test verification
    bool testDecodeOpusPacket(const uint8_t* data, size_t size, std::vector<float>& outPcm, std::string& errorOut);

private:
    bool initOpusDecoder(const AudioStreamConfig& config, std::string& errorOut);
    bool decodeOpusInternal(const uint8_t* data, size_t size, std::vector<float>& outPcm);
    void releaseOpusDecoder();
    void wasapiThreadMain();
    void pushPcmFrames(const float* samples, size_t frameCount);
    size_t popPcmFrames(float* outSamples, size_t maxFrames);
    size_t bufferedFrames() const;
    void clearRing();

    AudioStreamConfig config_;
    bool mfStarted_ = false;
    bool configured_ = false;

    std::mutex decoderMutex_;
    Microsoft::WRL::ComPtr<IMFTransform> opusMft_;
    uint32_t outputChannels_ = 2;
    uint32_t outputSampleRate_ = 48000;
    int64_t nextPts100ns_ = 0;

    // Lock-free SPSC float32 interleaved ring buffer (capacity in frames)
    std::vector<float> ringData_;
    size_t ringCapacityFrames_ = 0;
    size_t ringChannels_ = 2;
    std::atomic<size_t> writeFrame_{0};
    std::atomic<size_t> readFrame_{0};
    bool playbackPrimed_ = false;

    std::atomic<bool> muted_{false};
    std::atomic<bool> running_{false};
    std::atomic<bool> stopRequested_{false};
    std::thread audioThread_;
    HANDLE stopEvent_ = nullptr;

    std::atomic<uint64_t> underruns_{0};
    std::atomic<uint64_t> trims_{0};
    std::atomic<uint32_t> devicePeriodFrames_{0};
};

} // namespace peasyo::native
