#pragma once

#include "player_types.h"

#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <functional>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include <d3d11.h>
#include <mfapi.h>
#include <mfobjects.h>
#include <mftransform.h>
#include <wrl/client.h>

namespace peasyo::native {

class D3D11Renderer;

struct VideoCodecProbeResult {
    bool h264 = false;
    bool hevc = false;
    bool hevcHdr = false;
};

class MfVideoDecoder {
public:
    MfVideoDecoder();
    ~MfVideoDecoder();

    MfVideoDecoder(const MfVideoDecoder&) = delete;
    MfVideoDecoder& operator=(const MfVideoDecoder&) = delete;

    static VideoCodecProbeResult probeCapabilities();
    static bool testBurstQueueResilience(std::string& detailOut);

    bool init(
        const VideoStreamConfig& config,
        D3D11Renderer* renderer,
        std::function<void(const std::string&)> onError,
        std::string& errorOut
    );
    bool start(std::string& errorOut);
    void stop();
    void shutdown();

    // Thread-safe: called from peasyo-lib onVideoSample callback
    void pushSample(const uint8_t* data, size_t size, uint32_t framesLost = 0);

    // Synchronous test helper for smoke test
    bool isHardwareAccelerated() const { return hwAccelActive_.load(); }
    bool isAsyncMft() const { return isAsync_; }
    uint64_t getDecodedFrames() const { return decodedFrames_.load(); }
    uint64_t getFramesLost() const { return framesLost_.load(); }
    uint64_t getDroppedPackets() const { return droppedPackets_.load(); }

private:
    struct PendingSample {
        std::vector<uint8_t> data;
        int64_t pushedAtQpc = 0;
        bool isKeyFrame = false;
        bool hasConfig = false;
    };

    struct NalInfo {
        bool hasConfig = false;
        bool hasSlice = false;
        bool isKeyFrame = false;
        size_t firstSliceOffset = 0;
    };

    NalInfo inspectNalHeaders(const uint8_t* data, size_t size) const;
    bool createMftInstance(VideoCodec codec, std::string& errorOut);
    bool configureMediaTypes(std::string& errorOut);
    bool selectOutputType(bool allowStreamChange, std::string& errorOut);
    void updateOutputDimensions();
    void handleOutputSample(IMFSample* sample, int64_t pushedAtQpc, int64_t decodeStartQpc);
    void flushDecoder();
    void decodeThreadMain();
    void runSyncDecodeLoop();
    void runAsyncDecodeLoop();
    bool feedSampleToMft(const PendingSample& pending, int64_t& outDecodeStartQpc);
    bool drainSyncOutputs(int64_t pushedAtQpc, int64_t decodeStartQpc);

    VideoStreamConfig config_;
    D3D11Renderer* renderer_ = nullptr;
    std::function<void(const std::string&)> onError_;

    bool mfStarted_ = false;
    bool isAsync_ = false;
    bool d3dAware_ = false;
    std::atomic<bool> hwAccelActive_{false};

    Microsoft::WRL::ComPtr<IMFDXGIDeviceManager> dxgiManager_;
    UINT resetToken_ = 0;
    Microsoft::WRL::ComPtr<IMFTransform> mft_;
    Microsoft::WRL::ComPtr<IMFMediaEventGenerator> eventGen_;

    uint32_t codedW_ = 1920;
    uint32_t codedH_ = 1080;
    uint32_t displayW_ = 1920;
    uint32_t displayH_ = 1080;
    uint32_t cropLeft_ = 0;
    uint32_t cropTop_ = 0;
    DXGI_FORMAT outputFormat_ = DXGI_FORMAT_NV12;
    int64_t nextPts100ns_ = 0;
    int64_t frameDuration100ns_ = 166667;

    std::mutex queueMutex_;
    std::condition_variable queueCv_;
    std::deque<PendingSample> sampleQueue_;
    std::vector<uint8_t> cachedConfig_;
    bool awaitingKeyFrame_ = true;
    int64_t awaitingKeyFrameDeadlineQpc_ = 0;
    bool pendingFlush_ = false;
    bool reportedGpuSubmitFailure_ = false;

    std::thread decodeThread_;
    std::atomic<bool> running_{false};
    std::atomic<bool> stopRequested_{false};

    std::atomic<uint64_t> decodedFrames_{0};
    std::atomic<uint64_t> framesLost_{0};
    std::atomic<uint64_t> droppedPackets_{0};
    int64_t lastFedPushedQpc_ = 0;
    int64_t lastFedDecodeStartQpc_ = 0;
};

} // namespace peasyo::native
