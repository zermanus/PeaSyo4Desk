#include "mf_video_decoder.h"
#include "d3d11_renderer.h"

#include <algorithm>
#include <avrt.h>
#include <codecapi.h>
#include <cstdio>
#include <cstring>
#include <mferror.h>
#include <mfidl.h>
#include <oleauto.h>
#include <strmif.h>

using Microsoft::WRL::ComPtr;

namespace peasyo::native {

namespace {

constexpr size_t kMaxPendingEncodedFrames = 90;
constexpr double kAwaitingKeyFrameTimeoutMs = 500.0;
constexpr size_t kMaxHeaderScanBytes = 4096;

// Standard Media Foundation decoder CLSID for H.264
const CLSID kCLSID_CMSH264DecoderMFT =
    { 0x62ce7e72, 0x4c71, 0x4d20, { 0xb1, 0x5d, 0x45, 0x28, 0x31, 0xa8, 0x7d, 0x9d } };

std::string formatHr(const char* prefix, HRESULT hr) {
    char buf[256] = {};
    std::snprintf(buf, sizeof(buf), "%s (HRESULT=0x%08X)", prefix, static_cast<unsigned>(hr));
    return buf;
}

bool probeSubtype(const GUID& subtype) {
    MFT_REGISTER_TYPE_INFO inputInfo = { MFMediaType_Video, subtype };
    IMFActivate** activates = nullptr;
    UINT32 count = 0;
    UINT32 flags = MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_ASYNCMFT |
                   MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER;
    HRESULT hr = MFTEnumEx(MFT_CATEGORY_VIDEO_DECODER, flags, &inputInfo, nullptr, &activates, &count);
    bool found = SUCCEEDED(hr) && count > 0;
    if (activates) {
        for (UINT32 i = 0; i < count; ++i) {
            if (activates[i]) activates[i]->Release();
        }
        CoTaskMemFree(activates);
    }
    return found;
}

bool isHardwareActivate(IMFActivate* activate) {
    UINT32 hwFlag = 0;
    if (SUCCEEDED(activate->GetUINT32(MF_TRANSFORM_FLAGS_Attribute, &hwFlag))) {
        return (hwFlag & MFT_ENUM_FLAG_HARDWARE) != 0;
    }
    return false;
}

GUID codecToSubtype(VideoCodec codec) {
    return (codec == VideoCodec::H264) ? MFVideoFormat_H264 : MFVideoFormat_HEVC;
}

} // namespace

MfVideoDecoder::MfVideoDecoder() = default;

MfVideoDecoder::~MfVideoDecoder() {
    stop();
    shutdown();
}

VideoCodecProbeResult MfVideoDecoder::probeCapabilities() {
    VideoCodecProbeResult res;
    HRESULT hr = MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET);
    if (FAILED(hr)) {
        return res;
    }

    res.h264 = probeSubtype(MFVideoFormat_H264);
    if (!res.h264) {
        ComPtr<IMFTransform> mft;
        if (SUCCEEDED(CoCreateInstance(kCLSID_CMSH264DecoderMFT, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(mft.GetAddressOf())))) {
            res.h264 = true;
        }
    }
    res.hevc = probeSubtype(MFVideoFormat_HEVC);
    res.hevcHdr = res.hevc;

    MFShutdown();
    return res;
}

MfVideoDecoder::NalInfo MfVideoDecoder::inspectNalHeaders(const uint8_t* data, size_t size) const {
    NalInfo info;
    if (!data || size < 4) {
        return info;
    }

    const bool isHevc = (config_.codec != VideoCodec::H264);
    const size_t scanLimit = std::min(size, kMaxHeaderScanBytes);

    size_t i = 0;
    while (i + 3 < scanLimit) {
        size_t nalStart = 0;
        if (data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1) {
            nalStart = i + 3;
        } else if (i + 4 < scanLimit && data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 0 && data[i + 3] == 1) {
            nalStart = i + 4;
        } else {
            ++i;
            continue;
        }

        if (nalStart >= size) break;

        if (isHevc) {
            uint8_t nalType = (data[nalStart] >> 1) & 0x3F;
            if (nalType == 32 || nalType == 33 || nalType == 34) {
                info.hasConfig = true;
            } else if (nalType >= 16 && nalType <= 21) {
                info.isKeyFrame = true;
                info.hasSlice = true;
                info.firstSliceOffset = i;
                break; // First VCL slice reached
            } else if (nalType <= 31) {
                info.hasSlice = true;
                info.firstSliceOffset = i;
                break; // First VCL slice reached
            }
        } else {
            uint8_t nalType = data[nalStart] & 0x1F;
            if (nalType == 7 || nalType == 8) {
                info.hasConfig = true;
            } else if (nalType == 5) {
                info.isKeyFrame = true;
                info.hasSlice = true;
                info.firstSliceOffset = i;
                break;
            } else if (nalType == 1 || nalType == 2) {
                info.hasSlice = true;
                info.firstSliceOffset = i;
                break;
            }
        }
        i = nalStart + 1;
    }

    return info;
}

bool MfVideoDecoder::createMftInstance(VideoCodec codec, std::string& errorOut) {
    MFT_REGISTER_TYPE_INFO inputInfo = { MFMediaType_Video, codecToSubtype(codec) };
    IMFActivate** activates = nullptr;
    UINT32 count = 0;

    // 1. Prefer hardware decoder MFTs first
    HRESULT hr = MFTEnumEx(
        MFT_CATEGORY_VIDEO_DECODER,
        MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_ASYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER,
        &inputInfo,
        nullptr,
        &activates,
        &count
    );

    if (SUCCEEDED(hr) && count > 0) {
        for (UINT32 i = 0; i < count; ++i) {
            if (SUCCEEDED(activates[i]->ActivateObject(IID_PPV_ARGS(mft_.ReleaseAndGetAddressOf())))) {
                hwAccelActive_.store(true);
                break;
            }
        }
    }
    if (activates) {
        for (UINT32 i = 0; i < count; ++i) activates[i]->Release();
        CoTaskMemFree(activates);
        activates = nullptr;
        count = 0;
    }

    // 2. Fallback to any registered decoder (sync or async, e.g., Microsoft H264 Decoder MFT)
    if (!mft_) {
        if (codec == VideoCodec::H264) {
            hr = CoCreateInstance(kCLSID_CMSH264DecoderMFT, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(mft_.ReleaseAndGetAddressOf()));
            if (SUCCEEDED(hr)) {
                hwAccelActive_.store(false);
            }
        }
        if (!mft_) {
            hr = MFTEnumEx(
                MFT_CATEGORY_VIDEO_DECODER,
                MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_ASYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER,
                &inputInfo,
                nullptr,
                &activates,
                &count
            );
            if (SUCCEEDED(hr) && count > 0) {
                for (UINT32 i = 0; i < count; ++i) {
                    if (SUCCEEDED(activates[i]->ActivateObject(IID_PPV_ARGS(mft_.ReleaseAndGetAddressOf())))) {
                        hwAccelActive_.store(isHardwareActivate(activates[i]));
                        break;
                    }
                }
            }
            if (activates) {
                for (UINT32 i = 0; i < count; ++i) activates[i]->Release();
                CoTaskMemFree(activates);
            }
        }
    }

    if (!mft_) {
        errorOut = std::string("No Media Foundation decoder available for codec ") + videoCodecToName(codec);
        return false;
    }

    // Unlock async MFT if needed
    ComPtr<IMFAttributes> attrs;
    if (SUCCEEDED(mft_->GetAttributes(attrs.GetAddressOf())) && attrs) {
        UINT32 asyncVal = 0;
        if (SUCCEEDED(attrs->GetUINT32(MF_TRANSFORM_ASYNC, &asyncVal)) && asyncVal != 0) {
            attrs->SetUINT32(MF_TRANSFORM_ASYNC_UNLOCK, TRUE);
            isAsync_ = true;
            mft_.As(&eventGen_);
        }

        // Enable low-latency attribute on the MFT itself
        attrs->SetUINT32(MF_LOW_LATENCY, TRUE);

        UINT32 d3d11Aware = 0;
        if (SUCCEEDED(attrs->GetUINT32(MF_SA_D3D11_AWARE, &d3d11Aware)) && d3d11Aware != 0) {
            d3dAware_ = true;
        }
    }

    // Enable low-latency mode via ICodecAPI (critical for zero-frame DPB decoding!)
    ComPtr<ICodecAPI> codecApi;
    if (SUCCEEDED(mft_.As(&codecApi)) && codecApi) {
        VARIANT var;
        VariantInit(&var);
        var.vt = VT_BOOL;
        var.boolVal = VARIANT_TRUE;
        codecApi->SetValue(&CODECAPI_AVLowLatencyMode, &var);
        VariantClear(&var);
    }

    return true;
}

bool MfVideoDecoder::configureMediaTypes(std::string& errorOut) {
    // Bind D3D11 device manager if supported
    if (d3dAware_ && dxgiManager_) {
        HRESULT hr = mft_->ProcessMessage(
            MFT_MESSAGE_SET_D3D_MANAGER,
            reinterpret_cast<ULONG_PTR>(dxgiManager_.Get())
        );
        if (SUCCEEDED(hr)) {
            hwAccelActive_.store(true);
        }
    }

    ComPtr<IMFMediaType> inType;
    HRESULT hr = MFCreateMediaType(inType.GetAddressOf());
    if (FAILED(hr)) { errorOut = formatHr("MFCreateMediaType(in) failed", hr); return false; }

    inType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
    inType->SetGUID(MF_MT_SUBTYPE, codecToSubtype(config_.codec));
    inType->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
    MFSetAttributeSize(inType.Get(), MF_MT_FRAME_SIZE, std::max(16u, config_.width), std::max(16u, config_.height));
    MFSetAttributeRatio(inType.Get(), MF_MT_FRAME_RATE, std::max(1u, config_.fps), 1);

    hr = mft_->SetInputType(0, inType.Get(), 0);
    if (FAILED(hr)) {
        errorOut = formatHr("MFT SetInputType failed", hr);
        return false;
    }

    return selectOutputType(false, errorOut);
}

bool MfVideoDecoder::selectOutputType(bool, std::string& errorOut) {
    const GUID preferredSubtype = (config_.codec == VideoCodec::H265_HDR) ? MFVideoFormat_P010 : MFVideoFormat_NV12;
    const GUID fallbackSubtype = MFVideoFormat_NV12;

    ComPtr<IMFMediaType> chosen;
    for (int pass = 0; pass < 2 && !chosen; ++pass) {
        const GUID want = (pass == 0) ? preferredSubtype : fallbackSubtype;
        for (DWORD idx = 0; ; ++idx) {
            ComPtr<IMFMediaType> cand;
            HRESULT hr = mft_->GetOutputAvailableType(0, idx, cand.GetAddressOf());
            if (FAILED(hr)) break;
            GUID sub = {};
            if (SUCCEEDED(cand->GetGUID(MF_MT_SUBTYPE, &sub)) && sub == want) {
                chosen = cand;
                outputFormat_ = (want == MFVideoFormat_P010) ? DXGI_FORMAT_P010 : DXGI_FORMAT_NV12;
                break;
            }
        }
    }

    if (!chosen) {
        errorOut = "No compatible NV12/P010 output media type exposed by video decoder MFT.";
        return false;
    }

    HRESULT hr = mft_->SetOutputType(0, chosen.Get(), 0);
    if (FAILED(hr)) {
        errorOut = formatHr("MFT SetOutputType failed", hr);
        return false;
    }

    updateOutputDimensions();
    return true;
}

void MfVideoDecoder::updateOutputDimensions() {
    ComPtr<IMFMediaType> outType;
    if (FAILED(mft_->GetOutputCurrentType(0, outType.GetAddressOf())) || !outType) {
        return;
    }

    GUID sub = {};
    if (SUCCEEDED(outType->GetGUID(MF_MT_SUBTYPE, &sub))) {
        outputFormat_ = (sub == MFVideoFormat_P010) ? DXGI_FORMAT_P010 : DXGI_FORMAT_NV12;
    }

    UINT32 w = 0, h = 0;
    if (SUCCEEDED(MFGetAttributeSize(outType.Get(), MF_MT_FRAME_SIZE, &w, &h)) && w > 0 && h > 0) {
        codedW_ = w;
        codedH_ = h;
        displayW_ = w;
        displayH_ = h;
        cropLeft_ = 0;
        cropTop_ = 0;
    }

    MFVideoArea area = {};
    UINT32 blobSize = 0;
    if (SUCCEEDED(outType->GetBlob(MF_MT_MINIMUM_DISPLAY_APERTURE, reinterpret_cast<UINT8*>(&area), sizeof(area), &blobSize)) &&
        blobSize == sizeof(area) && area.Area.cx > 0 && area.Area.cy > 0) {
        cropLeft_ = static_cast<uint32_t>(std::max<LONG>(0, area.OffsetX.value));
        cropTop_ = static_cast<uint32_t>(std::max<LONG>(0, area.OffsetY.value));
        displayW_ = static_cast<uint32_t>(area.Area.cx);
        displayH_ = static_cast<uint32_t>(area.Area.cy);
    } else if (config_.width > 0 && config_.height > 0 && config_.width <= codedW_ && config_.height <= codedH_) {
        displayW_ = config_.width;
        displayH_ = config_.height;
    }
}

bool MfVideoDecoder::init(
    const VideoStreamConfig& config,
    D3D11Renderer* renderer,
    std::function<void(const std::string&)> onError,
    std::string& errorOut
) {
    config_ = config;
    renderer_ = renderer;
    onError_ = std::move(onError);
    codedW_ = config.width;
    codedH_ = config.height;
    displayW_ = config.width;
    displayH_ = config.height;
    frameDuration100ns_ = 10000000LL / std::max<uint32_t>(1, config.fps);
    reportedGpuSubmitFailure_ = false;

    HRESULT hr = MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET);
    if (FAILED(hr)) {
        errorOut = formatHr("MFStartup failed", hr);
        return false;
    }
    mfStarted_ = true;

    if (renderer_ && renderer_->getDevice()) {
        hr = MFCreateDXGIDeviceManager(&resetToken_, dxgiManager_.ReleaseAndGetAddressOf());
        if (SUCCEEDED(hr) && dxgiManager_) {
            dxgiManager_->ResetDevice(renderer_->getDevice(), resetToken_);
        }
    }

    if (!createMftInstance(config_.codec, errorOut)) {
        return false;
    }
    if (!configureMediaTypes(errorOut)) {
        return false;
    }

    mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0);
    mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0);
    return true;
}

bool MfVideoDecoder::start(std::string& errorOut) {
    if (!mft_) {
        errorOut = "MfVideoDecoder is not initialized.";
        return false;
    }
    if (running_.load()) {
        return true;
    }
    stopRequested_.store(false);
    running_.store(true);
    decodeThread_ = std::thread(&MfVideoDecoder::decodeThreadMain, this);
    return true;
}

void MfVideoDecoder::stop() {
    if (!running_.load() && !decodeThread_.joinable()) {
        return;
    }
    stopRequested_.store(true);
    queueCv_.notify_all();
    if (mft_) {
        mft_->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
    }
    if (decodeThread_.joinable()) {
        decodeThread_.join();
    }
    running_.store(false);
}

void MfVideoDecoder::shutdown() {
    stop();
    if (mft_) {
        mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
        mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
    }
    eventGen_.Reset();
    mft_.Reset();
    dxgiManager_.Reset();
    if (mfStarted_) {
        MFShutdown();
        mfStarted_ = false;
    }
    std::lock_guard<std::mutex> lock(queueMutex_);
    sampleQueue_.clear();
    cachedConfig_.clear();
    awaitingKeyFrame_ = true;
    awaitingKeyFrameDeadlineQpc_ = 0;
    pendingFlush_ = false;
    reportedGpuSubmitFailure_ = false;
}

void MfVideoDecoder::flushDecoder() {
    if (mft_) {
        mft_->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
    }
    awaitingKeyFrame_ = true;
}

void MfVideoDecoder::pushSample(const uint8_t* data, size_t size, uint32_t framesLost) {
    if (framesLost > 0) {
        framesLost_.fetch_add(framesLost);
    }
    if (!data || size == 0 || !running_.load()) {
        return;
    }

    NalInfo info = inspectNalHeaders(data, size);
    int64_t nowQpc = queryQpcNow();

    std::lock_guard<std::mutex> lock(queueMutex_);
    if (info.hasConfig) {
        if (!info.hasSlice) {
            cachedConfig_.assign(data, data + size);
        } else if (info.firstSliceOffset > 0 && info.firstSliceOffset <= size) {
            cachedConfig_.assign(data, data + info.firstSliceOffset);
        }
    }
    if (!info.hasSlice) {
        return;
    }

    if (awaitingKeyFrame_) {
        if (info.isKeyFrame) {
            awaitingKeyFrame_ = false;
            awaitingKeyFrameDeadlineQpc_ = 0;
        } else if (awaitingKeyFrameDeadlineQpc_ > 0 && nowQpc >= awaitingKeyFrameDeadlineQpc_) {
            awaitingKeyFrame_ = false;
            awaitingKeyFrameDeadlineQpc_ = 0;
        } else {
            return;
        }
    }

    // Extreme stall recovery (>1.5s queued): prefer snapping to newest IDR, otherwise bounded keyframe wait
    if (sampleQueue_.size() >= kMaxPendingEncodedFrames) {
        if (info.isKeyFrame) {
            droppedPackets_.fetch_add(sampleQueue_.size());
            sampleQueue_.clear();
            pendingFlush_ = true;
        } else {
            size_t newestKeyIdx = sampleQueue_.size();
            for (size_t i = sampleQueue_.size(); i > 0; --i) {
                if (sampleQueue_[i - 1].isKeyFrame) {
                    newestKeyIdx = i - 1;
                    break;
                }
            }
            if (newestKeyIdx < sampleQueue_.size() && newestKeyIdx > 0) {
                droppedPackets_.fetch_add(newestKeyIdx);
                sampleQueue_.erase(
                    sampleQueue_.begin(),
                    sampleQueue_.begin() + static_cast<ptrdiff_t>(newestKeyIdx)
                );
                pendingFlush_ = true;
            } else {
                droppedPackets_.fetch_add(sampleQueue_.size());
                sampleQueue_.clear();
                pendingFlush_ = true;
                awaitingKeyFrame_ = true;
                awaitingKeyFrameDeadlineQpc_ =
                    nowQpc + (queryQpcFreq() * static_cast<int64_t>(kAwaitingKeyFrameTimeoutMs)) / 1000LL;
                return;
            }
        }
    }

    PendingSample pending;
    pending.pushedAtQpc = nowQpc;
    pending.isKeyFrame = info.isKeyFrame;
    pending.hasConfig = info.hasConfig;

    if (info.isKeyFrame && !info.hasConfig && !cachedConfig_.empty()) {
        pending.data.reserve(cachedConfig_.size() + size);
        pending.data.insert(pending.data.end(), cachedConfig_.begin(), cachedConfig_.end());
        pending.data.insert(pending.data.end(), data, data + size);
        pending.hasConfig = true;
    } else {
        pending.data.assign(data, data + size);
    }

    sampleQueue_.push_back(std::move(pending));
    queueCv_.notify_one();
}

bool MfVideoDecoder::feedSampleToMft(const PendingSample& pending, int64_t& outDecodeStartQpc) {
    ComPtr<IMFMediaBuffer> buf;
    HRESULT hr = MFCreateMemoryBuffer(static_cast<DWORD>(pending.data.size()), buf.GetAddressOf());
    if (FAILED(hr)) return false;

    BYTE* dst = nullptr;
    if (FAILED(buf->Lock(&dst, nullptr, nullptr))) return false;
    std::memcpy(dst, pending.data.data(), pending.data.size());
    buf->Unlock();
    buf->SetCurrentLength(static_cast<DWORD>(pending.data.size()));

    ComPtr<IMFSample> sample;
    hr = MFCreateSample(sample.GetAddressOf());
    if (FAILED(hr)) return false;

    sample->AddBuffer(buf.Get());
    sample->SetSampleTime(nextPts100ns_);
    sample->SetSampleDuration(frameDuration100ns_);
    if (pending.isKeyFrame) {
        sample->SetUINT32(MFSampleExtension_CleanPoint, TRUE);
    }
    nextPts100ns_ += frameDuration100ns_;

    outDecodeStartQpc = queryQpcNow();
    hr = mft_->ProcessInput(0, sample.Get(), 0);
    if (hr == MF_E_NOTACCEPTING) {
        return false;
    }
    return SUCCEEDED(hr);
}

void MfVideoDecoder::handleOutputSample(IMFSample* sample, int64_t pushedAtQpc, int64_t decodeStartQpc) {
    if (!sample) return;
    int64_t decodeDoneQpc = queryQpcNow();
    decodedFrames_.fetch_add(1);

    if (!renderer_) return;

    ComPtr<IMFMediaBuffer> buf;
    if (FAILED(sample->GetBufferByIndex(0, buf.GetAddressOf())) || !buf) {
        return;
    }

    // Fast path: zero-copy GPU texture from D3D11VA hardware decoder
    ComPtr<IMFDXGIBuffer> dxgiBuf;
    if (SUCCEEDED(buf.As(&dxgiBuf)) && dxgiBuf) {
        ComPtr<ID3D11Texture2D> srcTex;
        if (SUCCEEDED(dxgiBuf->GetResource(IID_PPV_ARGS(srcTex.GetAddressOf()))) && srcTex) {
            UINT subIdx = 0;
            dxgiBuf->GetSubresourceIndex(&subIdx);
            D3D11_TEXTURE2D_DESC desc = {};
            srcTex->GetDesc(&desc);
            uint32_t texW = desc.Width;
            uint32_t texH = desc.Height;
            uint32_t dispW = std::min(displayW_, texW);
            uint32_t dispH = std::min(displayH_, texH);
            bool submitted = renderer_->submitDecodedGpuFrame(
                srcTex.Get(),
                subIdx,
                texW,
                texH,
                dispW,
                dispH,
                std::min(cropLeft_, texW - 1),
                std::min(cropTop_, texH - 1),
                desc.Format,
                pushedAtQpc,
                decodeStartQpc,
                decodeDoneQpc
            );
            if (!submitted && !reportedGpuSubmitFailure_) {
                reportedGpuSubmitFailure_ = true;
                if (onError_) {
                    onError_(
                        "submitDecodedGpuFrame failed (fmt=" + std::to_string(desc.Format) +
                        ", size=" + std::to_string(texW) + "x" + std::to_string(texH) +
                        ", sub=" + std::to_string(subIdx) + ")"
                    );
                }
            }
            return;
        }
    }

    // Fallback path: CPU buffer upload (software MFT)
    ComPtr<IMF2DBuffer> buf2d;
    if (SUCCEEDED(buf.As(&buf2d)) && buf2d) {
        BYTE* scan0 = nullptr;
        LONG pitch = 0;
        if (SUCCEEDED(buf2d->Lock2D(&scan0, &pitch)) && scan0 && pitch > 0) {
            uint32_t w = std::min(displayW_, codedW_);
            uint32_t h = std::min(displayH_, codedH_);
            const uint8_t* uv = scan0 + static_cast<size_t>(pitch) * codedH_;
            renderer_->submitCpuNv12Frame(scan0, pitch, uv, pitch, w, h, pushedAtQpc, decodeStartQpc, decodeDoneQpc);
            buf2d->Unlock2D();
        }
        return;
    }

    BYTE* ptr = nullptr;
    DWORD maxLen = 0, curLen = 0;
    if (SUCCEEDED(buf->Lock(&ptr, &maxLen, &curLen)) && ptr) {
        size_t expected = static_cast<size_t>(codedW_) * codedH_ * 3 / 2;
        if (curLen >= expected) {
            uint32_t w = std::min(displayW_, codedW_);
            uint32_t h = std::min(displayH_, codedH_);
            const uint8_t* uv = ptr + static_cast<size_t>(codedW_) * codedH_;
            renderer_->submitCpuNv12Frame(ptr, static_cast<int>(codedW_), uv, static_cast<int>(codedW_), w, h, pushedAtQpc, decodeStartQpc, decodeDoneQpc);
        }
        buf->Unlock();
    }
}

bool MfVideoDecoder::drainSyncOutputs(int64_t pushedAtQpc, int64_t decodeStartQpc) {
    MFT_OUTPUT_STREAM_INFO streamInfo = {};
    if (FAILED(mft_->GetOutputStreamInfo(0, &streamInfo))) {
        return false;
    }
    const bool mftProvidesSamples =
        (streamInfo.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES)) != 0;

    while (!stopRequested_.load()) {
        MFT_OUTPUT_DATA_BUFFER outBuf = {};
        ComPtr<IMFSample> callerSample;
        if (!mftProvidesSamples) {
            if (FAILED(MFCreateSample(callerSample.GetAddressOf()))) return false;
            ComPtr<IMFMediaBuffer> memBuf;
            DWORD sz = std::max<DWORD>(streamInfo.cbSize, codedW_ * codedH_ * 2);
            if (FAILED(MFCreateMemoryBuffer(sz, memBuf.GetAddressOf()))) return false;
            callerSample->AddBuffer(memBuf.Get());
            outBuf.pSample = callerSample.Get();
        }

        DWORD status = 0;
        HRESULT hr = mft_->ProcessOutput(0, 1, &outBuf, &status);
        if (outBuf.pEvents) {
            outBuf.pEvents->Release();
        }

        if (hr == MF_E_TRANSFORM_NEED_MORE_INPUT) {
            return true;
        }
        if (hr == MF_E_TRANSFORM_STREAM_CHANGE) {
            std::string err;
            selectOutputType(true, err);
            continue;
        }
        if (FAILED(hr)) {
            return false;
        }

        if (outBuf.pSample) {
            handleOutputSample(outBuf.pSample, pushedAtQpc, decodeStartQpc);
            if (mftProvidesSamples) {
                outBuf.pSample->Release();
            }
        }
    }
    return true;
}

void MfVideoDecoder::decodeThreadMain() {
    CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    DWORD mmcssIdx = 0;
    HANDLE mmcssHandle = AvSetMmThreadCharacteristicsW(L"Games", &mmcssIdx);
    SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);

    if (isAsync_ && eventGen_) {
        runAsyncDecodeLoop();
    } else {
        runSyncDecodeLoop();
    }

    if (mmcssHandle) {
        AvRevertMmThreadCharacteristics(mmcssHandle);
    }
    CoUninitialize();
}

void MfVideoDecoder::runSyncDecodeLoop() {
    while (!stopRequested_.load()) {
        PendingSample pending;
        bool doFlush = false;
        {
            std::unique_lock<std::mutex> lock(queueMutex_);
            queueCv_.wait_for(lock, std::chrono::milliseconds(16), [this]() {
                return stopRequested_.load() || !sampleQueue_.empty();
            });
            if (stopRequested_.load()) break;
            if (sampleQueue_.empty()) continue;
            doFlush = pendingFlush_;
            pendingFlush_ = false;
            pending = std::move(sampleQueue_.front());
            sampleQueue_.pop_front();
        }

        if (doFlush && mft_) {
            mft_->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
        }

        int64_t decodeStartQpc = queryQpcNow();
        if (!feedSampleToMft(pending, decodeStartQpc)) {
            drainSyncOutputs(pending.pushedAtQpc, decodeStartQpc);
            feedSampleToMft(pending, decodeStartQpc);
        }
        drainSyncOutputs(pending.pushedAtQpc, decodeStartQpc);
    }
}

void MfVideoDecoder::runAsyncDecodeLoop() {
    // Track timestamps for async outputs (FIFO order matching low-latency decode)
    std::deque<std::pair<int64_t, int64_t>> inFlightTimestamps;
    bool needInput = false;

    while (!stopRequested_.load()) {
        // Non-blocking drain of all pending MFT events
        bool gotEvent = false;
        while (!stopRequested_.load()) {
            ComPtr<IMFMediaEvent> ev;
            HRESULT hr = eventGen_->GetEvent(MF_EVENT_FLAG_NO_WAIT, ev.GetAddressOf());
            if (hr == MF_E_NO_EVENTS_AVAILABLE) {
                break;
            }
            if (FAILED(hr)) {
                break;
            }
            gotEvent = true;

            MediaEventType meType = MEUnknown;
            ev->GetType(&meType);

            if (meType == METransformNeedInput) {
                needInput = true;
            } else if (meType == METransformHaveOutput) {
                int64_t pushedAtQpc = 0;
                int64_t decodeStartQpc = 0;
                if (!inFlightTimestamps.empty()) {
                    pushedAtQpc = inFlightTimestamps.front().first;
                    decodeStartQpc = inFlightTimestamps.front().second;
                    inFlightTimestamps.pop_front();
                }
                drainSyncOutputs(pushedAtQpc, decodeStartQpc);
            }
        }

        if (stopRequested_.load()) break;

        if (needInput) {
            PendingSample pending;
            bool hasSample = false;
            bool doFlush = false;
            {
                std::lock_guard<std::mutex> lock(queueMutex_);
                if (!sampleQueue_.empty()) {
                    doFlush = pendingFlush_;
                    pendingFlush_ = false;
                    pending = std::move(sampleQueue_.front());
                    sampleQueue_.pop_front();
                    hasSample = true;
                }
            }
            if (hasSample) {
                if (doFlush && mft_) {
                    mft_->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
                    inFlightTimestamps.clear();
                }
                needInput = false;
                int64_t decodeStartQpc = queryQpcNow();
                if (feedSampleToMft(pending, decodeStartQpc)) {
                    inFlightTimestamps.emplace_back(pending.pushedAtQpc, decodeStartQpc);
                    if (inFlightTimestamps.size() > 16) {
                        inFlightTimestamps.pop_front();
                    }
                } else {
                    needInput = true;
                }
                continue;
            }
        }

        if (!gotEvent) {
            std::unique_lock<std::mutex> lock(queueMutex_);
            queueCv_.wait_for(lock, std::chrono::milliseconds(1), [this, needInput]() {
                return stopRequested_.load() || (needInput && !sampleQueue_.empty());
            });
        }
    }
}

bool MfVideoDecoder::testBurstQueueResilience(std::string& detailOut) {
    MfVideoDecoder dec;
    dec.config_.codec = VideoCodec::H265_HDR;
    dec.running_.store(true);

    // Minimal HEVC IDR (VPS nalType 32 + IDR_W_RADL nalType 19)
    const uint8_t idrSample[] = {
        0x00, 0x00, 0x00, 0x01, 0x40, 0x01,
        0x00, 0x00, 0x00, 0x01, 0x26, 0x01, 0xAA
    };
    // Minimal HEVC trail-R P-frame (nalType 1)
    const uint8_t pSample[] = {
        0x00, 0x00, 0x00, 0x01, 0x02, 0x01, 0xBB
    };

    dec.pushSample(idrSample, sizeof(idrSample), 0);
    for (int i = 0; i < 25; ++i) {
        dec.pushSample(pSample, sizeof(pSample), 0);
    }

    const bool burstOk =
        (dec.getDroppedPackets() == 0) &&
        (dec.sampleQueue_.size() == 26) &&
        (dec.cachedConfig_.size() == 6);

    // Push 70 more P-frames so total hits 90 and triggers overflow
    for (int i = 0; i < 70; ++i) {
        dec.pushSample(pSample, sizeof(pSample), 0);
    }

    const bool overflowOk =
        (dec.getDroppedPackets() == 90) &&
        dec.awaitingKeyFrame_ &&
        dec.pendingFlush_ &&
        (dec.awaitingKeyFrameDeadlineQpc_ > 0);

    // Verify bounded recovery after deadline instead of permanent 0-FPS deadlock
    dec.awaitingKeyFrameDeadlineQpc_ = queryQpcNow() - 1;
    dec.pushSample(pSample, sizeof(pSample), 0);

    const bool recoveryOk =
        (!dec.awaitingKeyFrame_) &&
        (dec.sampleQueue_.size() == 1);

    dec.running_.store(false);

    char buf[224] = {};
    std::snprintf(
        buf, sizeof(buf),
        "burst26=%s overflow90=%s recovery=%s dropped=%llu q=%zu cfg=%zu",
        burstOk ? "OK" : "FAIL",
        overflowOk ? "OK" : "FAIL",
        recoveryOk ? "OK" : "FAIL",
        static_cast<unsigned long long>(dec.getDroppedPackets()),
        dec.sampleQueue_.size(),
        dec.cachedConfig_.size()
    );
    detailOut = buf;
    return burstOk && overflowOk && recoveryOk;
}

} // namespace peasyo::native
