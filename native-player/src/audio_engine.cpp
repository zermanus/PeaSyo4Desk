#include "audio_engine.h"

#include <algorithm>
#include <avrt.h>
#include <cstdio>
#include <cstring>
#include <mferror.h>
#include <mfidl.h>

using Microsoft::WRL::ComPtr;

namespace peasyo::native {

namespace {

// Windows inbox Microsoft Opus Audio Decoder MFT
// {63e17c10-2d43-4c42-8fe3-8d8b63e46a6a}
const CLSID kCLSID_CMSOpusDecoderMFT =
    { 0x63e17c10, 0x2d43, 0x4c42, { 0x8f, 0xe3, 0x8d, 0x8b, 0x63, 0xe4, 0x6a, 0x6a } };

constexpr double kTargetStartBufferMs = 16.0;
constexpr double kMaxBufferBeforeTrimMs = 45.0;
constexpr double kTrimDownToMs = 20.0;
constexpr size_t kRingCapacityMs = 200;
constexpr size_t kCrossfadeFrames = 64;

std::string formatHr(const char* prefix, HRESULT hr) {
    char buf[256] = {};
    std::snprintf(buf, sizeof(buf), "%s (HRESULT=0x%08X)", prefix, static_cast<unsigned>(hr));
    return buf;
}

std::vector<uint8_t> buildOpusHead(uint8_t channels, uint32_t sampleRate) {
    std::vector<uint8_t> head(19, 0);
    std::memcpy(head.data(), "OpusHead", 8);
    head[8] = 1; // version
    head[9] = channels;
    // pre-skip = 0 (LE)
    head[10] = 0;
    head[11] = 0;
    // input sample rate (LE)
    head[12] = static_cast<uint8_t>(sampleRate & 0xFF);
    head[13] = static_cast<uint8_t>((sampleRate >> 8) & 0xFF);
    head[14] = static_cast<uint8_t>((sampleRate >> 16) & 0xFF);
    head[15] = static_cast<uint8_t>((sampleRate >> 24) & 0xFF);
    // output gain = 0
    head[16] = 0;
    head[17] = 0;
    // channel mapping family = 0
    head[18] = 0;
    return head;
}

} // namespace

AudioEngine::AudioEngine() {
    stopEvent_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
}

AudioEngine::~AudioEngine() {
    stop();
    shutdown();
    if (stopEvent_) {
        CloseHandle(stopEvent_);
        stopEvent_ = nullptr;
    }
}

bool AudioEngine::probeOpusMft() {
    HRESULT hr = MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET);
    if (FAILED(hr)) {
        return false;
    }

    ComPtr<IMFTransform> mft;
    bool ok = SUCCEEDED(CoCreateInstance(kCLSID_CMSOpusDecoderMFT, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(mft.GetAddressOf())));
    if (!ok) {
        MFT_REGISTER_TYPE_INFO inInfo = { MFMediaType_Audio, MFAudioFormat_Opus };
        IMFActivate** activates = nullptr;
        UINT32 count = 0;
        if (SUCCEEDED(MFTEnumEx(MFT_CATEGORY_AUDIO_DECODER, MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER, &inInfo, nullptr, &activates, &count)) && count > 0) {
            ok = true;
        }
        if (activates) {
            for (UINT32 i = 0; i < count; ++i) activates[i]->Release();
            CoTaskMemFree(activates);
        }
    }

    MFShutdown();
    return ok;
}

bool AudioEngine::initOpusDecoder(const AudioStreamConfig& config, std::string& errorOut) {
    releaseOpusDecoder();

    if (!mfStarted_) {
        HRESULT hr = MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET);
        if (FAILED(hr)) {
            errorOut = formatHr("MFStartup(audio) failed", hr);
            return false;
        }
        mfStarted_ = true;
    }

    HRESULT hr = CoCreateInstance(kCLSID_CMSOpusDecoderMFT, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(opusMft_.ReleaseAndGetAddressOf()));
    if (FAILED(hr)) {
        MFT_REGISTER_TYPE_INFO inInfo = { MFMediaType_Audio, MFAudioFormat_Opus };
        IMFActivate** activates = nullptr;
        UINT32 count = 0;
        if (SUCCEEDED(MFTEnumEx(MFT_CATEGORY_AUDIO_DECODER, MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER, &inInfo, nullptr, &activates, &count)) && count > 0) {
            hr = activates[0]->ActivateObject(IID_PPV_ARGS(opusMft_.ReleaseAndGetAddressOf()));
        }
        if (activates) {
            for (UINT32 i = 0; i < count; ++i) activates[i]->Release();
            CoTaskMemFree(activates);
        }
    }
    if (!opusMft_) {
        errorOut = formatHr("Failed to instantiate Microsoft Opus Decoder MFT", hr);
        return false;
    }

    const uint32_t channels = std::max<uint32_t>(1, config.channels);
    const uint32_t sampleRate = config.sampleRate > 0 ? config.sampleRate : 48000;
    const uint32_t channelMask = (channels == 1) ? SPEAKER_FRONT_CENTER : (SPEAKER_FRONT_LEFT | SPEAKER_FRONT_RIGHT);

    // Try with RFC 7845 OpusHead in MF_MT_USER_DATA first, fallback without it
    bool inputOk = false;
    for (int attempt = 0; attempt < 2 && !inputOk; ++attempt) {
        ComPtr<IMFMediaType> inType;
        if (FAILED(MFCreateMediaType(inType.GetAddressOf()))) {
            errorOut = "MFCreateMediaType(opus in) failed";
            return false;
        }
        inType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Audio);
        inType->SetGUID(MF_MT_SUBTYPE, MFAudioFormat_Opus);
        inType->SetUINT32(MF_MT_AUDIO_NUM_CHANNELS, channels);
        inType->SetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND, sampleRate);
        inType->SetUINT32(MF_MT_AUDIO_CHANNEL_MASK, channelMask);
        if (attempt == 0) {
            auto head = buildOpusHead(static_cast<uint8_t>(channels), sampleRate);
            inType->SetBlob(MF_MT_USER_DATA, head.data(), static_cast<UINT32>(head.size()));
        }
        if (SUCCEEDED(opusMft_->SetInputType(0, inType.Get(), 0))) {
            inputOk = true;
        }
    }

    if (!inputOk) {
        errorOut = "Opus MFT SetInputType failed.";
        releaseOpusDecoder();
        return false;
    }

    // Select float32 output type
    ComPtr<IMFMediaType> outType;
    bool outputOk = false;
    for (DWORD idx = 0; ; ++idx) {
        ComPtr<IMFMediaType> cand;
        if (FAILED(opusMft_->GetOutputAvailableType(0, idx, cand.GetAddressOf()))) break;
        GUID sub = {};
        UINT32 ch = 0, sr = 0, bps = 0;
        cand->GetGUID(MF_MT_SUBTYPE, &sub);
        cand->GetUINT32(MF_MT_AUDIO_NUM_CHANNELS, &ch);
        cand->GetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND, &sr);
        cand->GetUINT32(MF_MT_AUDIO_BITS_PER_SAMPLE, &bps);
        if (sub == MFAudioFormat_Float && ch == channels && sr == sampleRate) {
            outType = cand;
            outputOk = SUCCEEDED(opusMft_->SetOutputType(0, outType.Get(), 0));
            if (outputOk) {
                outputChannels_ = ch;
                outputSampleRate_ = sr;
                break;
            }
        }
    }

    if (!outputOk) {
        // Explicit fallback float32 media type
        ComPtr<IMFMediaType> fallbackOut;
        if (SUCCEEDED(MFCreateMediaType(fallbackOut.GetAddressOf()))) {
            fallbackOut->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Audio);
            fallbackOut->SetGUID(MF_MT_SUBTYPE, MFAudioFormat_Float);
            fallbackOut->SetUINT32(MF_MT_AUDIO_NUM_CHANNELS, channels);
            fallbackOut->SetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND, sampleRate);
            fallbackOut->SetUINT32(MF_MT_AUDIO_BITS_PER_SAMPLE, 32);
            fallbackOut->SetUINT32(MF_MT_AUDIO_BLOCK_ALIGNMENT, channels * sizeof(float));
            fallbackOut->SetUINT32(MF_MT_AUDIO_AVG_BYTES_PER_SECOND, sampleRate * channels * sizeof(float));
            if (SUCCEEDED(opusMft_->SetOutputType(0, fallbackOut.Get(), 0))) {
                outputChannels_ = channels;
                outputSampleRate_ = sampleRate;
                outputOk = true;
            }
        }
    }

    if (!outputOk) {
        errorOut = "Opus MFT failed to negotiate float32 PCM output.";
        releaseOpusDecoder();
        return false;
    }

    opusMft_->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0);
    opusMft_->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0);
    return true;
}

void AudioEngine::releaseOpusDecoder() {
    if (opusMft_) {
        opusMft_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
        opusMft_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
        opusMft_.Reset();
    }
}

bool AudioEngine::configure(const AudioStreamConfig& config, std::string& errorOut) {
    std::lock_guard<std::mutex> lock(decoderMutex_);
    config_ = config;
    if (config_.channels == 0) config_.channels = 2;
    if (config_.sampleRate == 0) config_.sampleRate = 48000;
    if (config_.frameSamples == 0) config_.frameSamples = 480;

    if (!initOpusDecoder(config_, errorOut)) {
        return false;
    }

    ringChannels_ = outputChannels_;
    ringCapacityFrames_ = (static_cast<size_t>(outputSampleRate_) * kRingCapacityMs) / 1000;
    ringData_.assign(ringCapacityFrames_ * ringChannels_, 0.0f);
    clearRing();
    configured_ = true;
    return true;
}

bool AudioEngine::start(std::string& errorOut) {
    if (running_.load()) {
        return true;
    }
    if (!configured_) {
        // Default PS5 audio profile until onAudioHeader updates it
        AudioStreamConfig def;
        def.channels = 2;
        def.sampleRate = 48000;
        def.frameSamples = 480;
        if (!configure(def, errorOut)) {
            return false;
        }
    }

    stopRequested_.store(false);
    ResetEvent(stopEvent_);
    running_.store(true);
    audioThread_ = std::thread(&AudioEngine::wasapiThreadMain, this);
    return true;
}

void AudioEngine::stop() {
    if (!running_.load() && !audioThread_.joinable()) {
        return;
    }
    stopRequested_.store(true);
    if (stopEvent_) {
        SetEvent(stopEvent_);
    }
    if (audioThread_.joinable()) {
        audioThread_.join();
    }
    running_.store(false);
}

void AudioEngine::shutdown() {
    stop();
    std::lock_guard<std::mutex> lock(decoderMutex_);
    releaseOpusDecoder();
    if (mfStarted_) {
        MFShutdown();
        mfStarted_ = false;
    }
    ringData_.clear();
    ringCapacityFrames_ = 0;
    configured_ = false;
}

bool AudioEngine::decodeOpusInternal(const uint8_t* data, size_t size, std::vector<float>& outPcm) {
    outPcm.clear();
    if (!opusMft_ || !data || size == 0) {
        return false;
    }

    ComPtr<IMFMediaBuffer> inBuf;
    if (FAILED(MFCreateMemoryBuffer(static_cast<DWORD>(size), inBuf.GetAddressOf()))) {
        return false;
    }
    BYTE* dst = nullptr;
    if (FAILED(inBuf->Lock(&dst, nullptr, nullptr))) {
        return false;
    }
    std::memcpy(dst, data, size);
    inBuf->Unlock();
    inBuf->SetCurrentLength(static_cast<DWORD>(size));

    ComPtr<IMFSample> inSample;
    if (FAILED(MFCreateSample(inSample.GetAddressOf()))) {
        return false;
    }
    inSample->AddBuffer(inBuf.Get());
    int64_t dur100ns = (static_cast<int64_t>(config_.frameSamples) * 10000000LL) / std::max<uint32_t>(1, outputSampleRate_);
    inSample->SetSampleTime(nextPts100ns_);
    inSample->SetSampleDuration(dur100ns);
    nextPts100ns_ += dur100ns;

    HRESULT hr = opusMft_->ProcessInput(0, inSample.Get(), 0);
    if (FAILED(hr) && hr != MF_E_NOTACCEPTING) {
        return false;
    }

    MFT_OUTPUT_STREAM_INFO info = {};
    if (FAILED(opusMft_->GetOutputStreamInfo(0, &info))) {
        return false;
    }
    const bool mftProvides =
        (info.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES)) != 0;

    while (true) {
        MFT_OUTPUT_DATA_BUFFER outData = {};
        ComPtr<IMFSample> callerSample;
        if (!mftProvides) {
            if (FAILED(MFCreateSample(callerSample.GetAddressOf()))) break;
            ComPtr<IMFMediaBuffer> outBuf;
            DWORD allocSize = std::max<DWORD>(info.cbSize, outputSampleRate_ * outputChannels_ * sizeof(float) / 10);
            if (FAILED(MFCreateMemoryBuffer(allocSize, outBuf.GetAddressOf()))) break;
            callerSample->AddBuffer(outBuf.Get());
            outData.pSample = callerSample.Get();
        }

        DWORD status = 0;
        HRESULT outHr = opusMft_->ProcessOutput(0, 1, &outData, &status);
        if (outData.pEvents) {
            outData.pEvents->Release();
        }
        if (outHr == MF_E_TRANSFORM_NEED_MORE_INPUT) {
            break;
        }
        if (FAILED(outHr)) {
            break;
        }
        if (outData.pSample) {
            ComPtr<IMFMediaBuffer> outBuf;
            if (SUCCEEDED(outData.pSample->ConvertToContiguousBuffer(outBuf.GetAddressOf())) && outBuf) {
                BYTE* ptr = nullptr;
                DWORD maxLen = 0, curLen = 0;
                if (SUCCEEDED(outBuf->Lock(&ptr, &maxLen, &curLen)) && ptr && curLen >= sizeof(float)) {
                    size_t floatCount = curLen / sizeof(float);
                    size_t prev = outPcm.size();
                    outPcm.resize(prev + floatCount);
                    std::memcpy(outPcm.data() + prev, ptr, floatCount * sizeof(float));
                    outBuf->Unlock();
                }
            }
            if (mftProvides) {
                outData.pSample->Release();
            }
        }
    }

    return !outPcm.empty();
}

bool AudioEngine::testDecodeOpusPacket(const uint8_t* data, size_t size, std::vector<float>& outPcm, std::string& errorOut) {
    AudioStreamConfig cfg;
    cfg.channels = 2;
    cfg.sampleRate = 48000;
    cfg.frameSamples = 960;
    if (!configure(cfg, errorOut)) {
        return false;
    }
    std::lock_guard<std::mutex> lock(decoderMutex_);
    return decodeOpusInternal(data, size, outPcm);
}

bool AudioEngine::pushOpusPacket(const uint8_t* data, size_t size) {
    if (!configured_ || !data || size == 0) {
        return false;
    }

    std::vector<float> pcm;
    {
        std::lock_guard<std::mutex> lock(decoderMutex_);
        if (!decodeOpusInternal(data, size, pcm)) {
            return false;
        }
    }

    if (ringChannels_ == 0 || pcm.size() < ringChannels_) {
        return false;
    }
    pushPcmFrames(pcm.data(), pcm.size() / ringChannels_);
    return true;
}

void AudioEngine::clearRing() {
    readFrame_.store(0);
    writeFrame_.store(0);
    playbackPrimed_ = false;
}

size_t AudioEngine::bufferedFrames() const {
    const size_t w = writeFrame_.load(std::memory_order_acquire);
    const size_t r = readFrame_.load(std::memory_order_acquire);
    return (w >= r) ? (w - r) : 0;
}

double AudioEngine::getBufferedMs() const {
    if (outputSampleRate_ == 0) return 0.0;
    return static_cast<double>(bufferedFrames()) * 1000.0 / static_cast<double>(outputSampleRate_);
}

void AudioEngine::pushPcmFrames(const float* samples, size_t frameCount) {
    if (ringCapacityFrames_ == 0 || frameCount == 0 || !samples) {
        return;
    }
    size_t w = writeFrame_.load(std::memory_order_relaxed);
    size_t r = readFrame_.load(std::memory_order_acquire);
    size_t freeFrames = (w - r < ringCapacityFrames_) ? (ringCapacityFrames_ - (w - r)) : 0;
    if (frameCount > freeFrames) {
        // Advance read pointer slightly to make room (drop oldest)
        size_t drop = frameCount - freeFrames;
        readFrame_.store(r + drop, std::memory_order_release);
        trims_.fetch_add(1);
    }

    for (size_t i = 0; i < frameCount; ++i) {
        size_t idx = (w + i) % ringCapacityFrames_;
        std::memcpy(
            ringData_.data() + idx * ringChannels_,
            samples + i * ringChannels_,
            ringChannels_ * sizeof(float)
        );
    }
    writeFrame_.store(w + frameCount, std::memory_order_release);
}

size_t AudioEngine::popPcmFrames(float* outSamples, size_t maxFrames) {
    if (ringCapacityFrames_ == 0 || maxFrames == 0) {
        return 0;
    }

    size_t r = readFrame_.load(std::memory_order_relaxed);
    size_t w = writeFrame_.load(std::memory_order_acquire);
    size_t avail = (w >= r) ? (w - r) : 0;

    const size_t startThresh = static_cast<size_t>(outputSampleRate_ * kTargetStartBufferMs / 1000.0);
    const size_t maxThresh = static_cast<size_t>(outputSampleRate_ * kMaxBufferBeforeTrimMs / 1000.0);
    const size_t trimTo = static_cast<size_t>(outputSampleRate_ * kTrimDownToMs / 1000.0);

    if (!playbackPrimed_) {
        if (avail < startThresh) {
            return 0;
        }
        playbackPrimed_ = true;
    }

    // Drift trim with short crossfade to avoid audible click
    if (avail > maxThresh) {
        size_t skip = avail - trimTo;
        size_t xf = std::min(kCrossfadeFrames, std::min(maxFrames, trimTo));
        std::vector<float> oldHead(xf * ringChannels_);
        for (size_t i = 0; i < xf; ++i) {
            size_t idx = (r + i) % ringCapacityFrames_;
            std::memcpy(oldHead.data() + i * ringChannels_, ringData_.data() + idx * ringChannels_, ringChannels_ * sizeof(float));
        }
        r += skip;
        readFrame_.store(r, std::memory_order_release);
        avail = (w >= r) ? (w - r) : 0;
        trims_.fetch_add(1);

        size_t toCopy = std::min(maxFrames, avail);
        for (size_t i = 0; i < toCopy; ++i) {
            size_t idx = (r + i) % ringCapacityFrames_;
            float* dst = outSamples + i * ringChannels_;
            const float* src = ringData_.data() + idx * ringChannels_;
            if (i < xf) {
                float t = static_cast<float>(i) / static_cast<float>(std::max<size_t>(1, xf));
                for (size_t c = 0; c < ringChannels_; ++c) {
                    dst[c] = oldHead[i * ringChannels_ + c] * (1.0f - t) + src[c] * t;
                }
            } else {
                std::memcpy(dst, src, ringChannels_ * sizeof(float));
            }
        }
        readFrame_.store(r + toCopy, std::memory_order_release);
        return toCopy;
    }

    size_t toCopy = std::min(maxFrames, avail);
    if (toCopy == 0) {
        playbackPrimed_ = false;
        underruns_.fetch_add(1);
        return 0;
    }

    for (size_t i = 0; i < toCopy; ++i) {
        size_t idx = (r + i) % ringCapacityFrames_;
        std::memcpy(
            outSamples + i * ringChannels_,
            ringData_.data() + idx * ringChannels_,
            ringChannels_ * sizeof(float)
        );
    }
    readFrame_.store(r + toCopy, std::memory_order_release);
    if (toCopy < maxFrames) {
        underruns_.fetch_add(1);
    }
    return toCopy;
}

void AudioEngine::wasapiThreadMain() {
    CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    DWORD mmcssIdx = 0;
    HANDLE mmcssHandle = AvSetMmThreadCharacteristicsW(L"Pro Audio", &mmcssIdx);

    ComPtr<IMMDeviceEnumerator> enumerator;
    ComPtr<IMMDevice> device;
    ComPtr<IAudioClient3> client3;
    ComPtr<IAudioClient> client;
    ComPtr<IAudioRenderClient> renderClient;
    HANDLE readyEvent = CreateEventW(nullptr, FALSE, FALSE, nullptr);

    HRESULT hr = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(enumerator.GetAddressOf()));
    if (FAILED(hr) || FAILED(enumerator->GetDefaultAudioEndpoint(eRender, eConsole, device.GetAddressOf()))) {
        if (readyEvent) CloseHandle(readyEvent);
        if (mmcssHandle) AvRevertMmThreadCharacteristics(mmcssHandle);
        CoUninitialize();
        return;
    }

    hr = device->Activate(__uuidof(IAudioClient3), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(client3.GetAddressOf()));
    WAVEFORMATEX* mixFormat = nullptr;
    bool initialized = false;

    if (SUCCEEDED(hr) && client3) {
        client3->GetMixFormat(&mixFormat);
        if (mixFormat) {
            UINT32 defaultPeriod = 0, fundamentalPeriod = 0, minPeriod = 0, maxPeriod = 0;
            if (SUCCEEDED(client3->GetSharedModeEnginePeriod(mixFormat, &defaultPeriod, &fundamentalPeriod, &minPeriod, &maxPeriod))) {
                const bool exactMatch = (mixFormat->nSamplesPerSec == outputSampleRate_ && mixFormat->nChannels == outputChannels_);
                if (exactMatch && SUCCEEDED(client3->InitializeSharedAudioStream(
                    AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
                    minPeriod,
                    mixFormat,
                    nullptr
                ))) {
                    initialized = true;
                    devicePeriodFrames_.store(minPeriod);
                    client3.As(&client);
                }
            }
        }
    }

    if (!initialized) {
        if (SUCCEEDED(device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(client.ReleaseAndGetAddressOf())))) {
            WAVEFORMATEX wantFmt = {};
            wantFmt.wFormatTag = WAVE_FORMAT_IEEE_FLOAT;
            wantFmt.nChannels = static_cast<WORD>(outputChannels_);
            wantFmt.nSamplesPerSec = outputSampleRate_;
            wantFmt.wBitsPerSample = 32;
            wantFmt.nBlockAlign = static_cast<WORD>(outputChannels_ * sizeof(float));
            wantFmt.nAvgBytesPerSec = outputSampleRate_ * wantFmt.nBlockAlign;

            REFERENCE_TIME hnsBuf = 100000; // 10 ms
            hr = client->Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                AUDCLNT_STREAMFLAGS_EVENTCALLBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
                hnsBuf,
                0,
                &wantFmt,
                nullptr
            );
            if (SUCCEEDED(hr)) {
                initialized = true;
            }
        }
    }

    if (mixFormat) {
        CoTaskMemFree(mixFormat);
    }

    if (!initialized || !client) {
        if (readyEvent) CloseHandle(readyEvent);
        if (mmcssHandle) AvRevertMmThreadCharacteristics(mmcssHandle);
        CoUninitialize();
        return;
    }

    client->SetEventHandle(readyEvent);
    UINT32 bufferFrames = 0;
    client->GetBufferSize(&bufferFrames);
    if (devicePeriodFrames_.load() == 0) {
        devicePeriodFrames_.store(bufferFrames);
    }

    if (FAILED(client->GetService(IID_PPV_ARGS(renderClient.GetAddressOf())))) {
        if (readyEvent) CloseHandle(readyEvent);
        if (mmcssHandle) AvRevertMmThreadCharacteristics(mmcssHandle);
        CoUninitialize();
        return;
    }

    // Pre-fill silence
    BYTE* preData = nullptr;
    if (SUCCEEDED(renderClient->GetBuffer(bufferFrames, &preData))) {
        std::memset(preData, 0, static_cast<size_t>(bufferFrames) * ringChannels_ * sizeof(float));
        renderClient->ReleaseBuffer(bufferFrames, AUDCLNT_BUFFERFLAGS_SILENT);
    }

    client->Start();

    HANDLE waitHandles[2] = { stopEvent_, readyEvent };
    std::vector<float> scratch;

    while (!stopRequested_.load()) {
        DWORD res = WaitForMultipleObjects(2, waitHandles, FALSE, 20);
        if (res == WAIT_OBJECT_0 || stopRequested_.load()) {
            break;
        }
        if (res != WAIT_OBJECT_0 + 1) {
            continue;
        }

        UINT32 padding = 0;
        if (FAILED(client->GetCurrentPadding(&padding))) {
            continue;
        }
        UINT32 availFrames = (bufferFrames > padding) ? (bufferFrames - padding) : 0;
        if (availFrames == 0) {
            continue;
        }

        BYTE* dataPtr = nullptr;
        if (FAILED(renderClient->GetBuffer(availFrames, &dataPtr)) || !dataPtr) {
            continue;
        }

        if (muted_.load()) {
            renderClient->ReleaseBuffer(availFrames, AUDCLNT_BUFFERFLAGS_SILENT);
            // Still drain ring to keep audio fresh on unmute
            scratch.resize(static_cast<size_t>(availFrames) * ringChannels_);
            popPcmFrames(scratch.data(), availFrames);
            continue;
        }

        auto* outFloat = reinterpret_cast<float*>(dataPtr);
        size_t popped = popPcmFrames(outFloat, availFrames);
        if (popped < availFrames) {
            std::memset(
                outFloat + popped * ringChannels_,
                0,
                static_cast<size_t>(availFrames - popped) * ringChannels_ * sizeof(float)
            );
        }
        renderClient->ReleaseBuffer(availFrames, (popped == 0) ? AUDCLNT_BUFFERFLAGS_SILENT : 0);
    }

    client->Stop();
    if (readyEvent) CloseHandle(readyEvent);
    if (mmcssHandle) AvRevertMmThreadCharacteristics(mmcssHandle);
    CoUninitialize();
}

} // namespace peasyo::native
