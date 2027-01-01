#include "audio_engine.h"
#include "d3d11_renderer.h"
#include "dualsense_gamepad.h"
#include "mf_video_decoder.h"
#include "native_player.h"
#include "xinput_gamepad.h"

#include <cstdio>
#include <string>
#include <vector>
#include <windows.h>

using namespace peasyo::native;

int main() {
    CoInitializeEx(nullptr, COINIT_MULTITHREADED);

    int passed = 0;
    int failed = 0;

    auto report = [&](const char* name, bool ok, const std::string& detail = "") {
        if (ok) {
            ++passed;
            std::printf("[PASS] %s%s%s\n", name, detail.empty() ? "" : " - ", detail.c_str());
        } else {
            ++failed;
            std::printf("[FAIL] %s%s%s\n", name, detail.empty() ? "" : " - ", detail.c_str());
        }
    };

    // 1. D3D11 + DXGI 1.6 tearing probe
    auto d3d = D3D11Renderer::probeCapabilities();
    report(
        "D3D11 Device & DXGI Tearing Probe",
        d3d.ok,
        "adapter=" + d3d.adapterName +
            " tearing=" + (d3d.tearingSupported ? "YES" : "NO") +
            " hdrDisplay=" + (d3d.hdrDisplaySupported ? "YES" : "NO") +
            " refresh=" + std::to_string(d3d.refreshRateHz) + "Hz"
    );

    // 2. HLSL shader compilation (NV12, P010 HDR, HUD)
    std::string shaderErr;
    bool shadersOk = D3D11Renderer::testShaderCompilation(shaderErr);
    report("HLSL Shaders Compile (NV12/P010/HUD)", shadersOk, shaderErr);

    // 2b. End-to-end GPU NV12 render + staging pixel readback
    std::string renderDetail;
    bool renderOk = D3D11Renderer::testNv12RenderReadback(renderDetail);
    report("D3D11 NV12 GPU Render & Pixel Readback", renderOk, renderDetail);

    // 2c. End-to-end GPU P010 HDR10 PQ passthrough render + 10-bit pixel readback
    std::string p010Detail;
    bool p010Ok = D3D11Renderer::testP010HdrRenderReadback(p010Detail);
    report("D3D11 P010 HDR10 GPU Render & Pixel Readback", p010Ok, p010Detail);

    // 2d. End-to-end GPU P010 HDR->SDR (BT.2390 EETF + BT.2020->BT.709) render + readback
    std::string p010SdrDetail;
    bool p010SdrOk = D3D11Renderer::testP010SdrRenderReadback(p010SdrDetail);
    report("D3D11 P010 HDR->SDR BT.2390+BT.709 Render & Readback", p010SdrOk, p010SdrDetail);

    // 3. Media Foundation video decoder probe + H.264 init
    auto vidCaps = MfVideoDecoder::probeCapabilities();
    report(
        "MF Video Decoder Probe",
        vidCaps.h264,
        std::string("h264=") + (vidCaps.h264 ? "YES" : "NO") +
            " hevc=" + (vidCaps.hevc ? "YES" : "NO") +
            " hevcHdr=" + (vidCaps.hevcHdr ? "YES" : "NO")
    );

    {
        D3D11Renderer renderer;
        VideoStreamConfig vcfg;
        vcfg.width = 1920;
        vcfg.height = 1080;
        vcfg.fps = 60;
        vcfg.codec = VideoCodec::H264;
        std::string err;
        bool rOk = renderer.initDevice(vcfg, err);
        MfVideoDecoder decoder;
        bool dOk = rOk && decoder.init(vcfg, &renderer, nullptr, err);
        report(
            "MF H.264 Decoder Init (D3D11VA + LowLatency)",
            dOk,
            dOk ? (std::string("hw=") + (decoder.isHardwareAccelerated() ? "YES" : "NO") +
                   " async=" + (decoder.isAsyncMft() ? "YES" : "NO"))
                : err
        );
        decoder.shutdown();
        renderer.shutdown();
    }

    // 4. Opus MFT probe + real Opus packet decode
    bool opusAvail = AudioEngine::probeOpusMft();
    report("MF Opus Decoder MFT Probe", opusAvail);

    {
        AudioEngine audio;
        // RFC 6716 20ms 48kHz stereo CELT-only silence packet
        const uint8_t opusPacket[] = { 0xFC, 0xFF, 0xFE };
        std::vector<float> pcm;
        std::string opusErr;
        bool decOk = false;
        // Feed 2 packets in case MFT buffers the first packet internally
        AudioStreamConfig acfg;
        acfg.channels = 2;
        acfg.sampleRate = 48000;
        acfg.frameSamples = 960;
        if (audio.configure(acfg, opusErr)) {
            decOk = audio.testDecodeOpusPacket(opusPacket, sizeof(opusPacket), pcm, opusErr);
            if (!decOk) {
                const uint8_t opusAlt[] = { 0xF8, 0xFF, 0xFE };
                decOk = audio.testDecodeOpusPacket(opusAlt, sizeof(opusAlt), pcm, opusErr);
            }
        }
        report(
            "MF Opus Decode -> Float32 PCM",
            decOk && !pcm.empty(),
            decOk ? ("floats=" + std::to_string(pcm.size())) : opusErr
        );

        // 5. WASAPI IAudioClient3 start/stop check
        std::string wasapiErr;
        bool wOk = audio.start(wasapiErr);
        Sleep(40);
        uint32_t period = audio.getDevicePeriodFrames();
        audio.stop();
        report(
            "WASAPI Low-Latency Init",
            wOk,
            wOk ? ("periodFrames=" + std::to_string(period)) : wasapiErr
        );
        audio.shutdown();
    }

    // 6. XInput probe
    bool xinputPresent = XInputGamepad::probeAnyConnected();
    report("XInput Probe (no error)", true, std::string("connected=") + (xinputPresent ? "YES" : "NO"));

    // 7. DualSense native Win32 HID probe (+ immediate connect & live report rate check if connected)
    auto dsProbe = DualSenseGamepad::probeConnected();
    if (dsProbe.connected) {
        DualSenseGamepad ds;
        GamepadMappingConfig gm;
        DualSenseCallbacks dcbs;
        ds.start(gm, true, 1.0f, true, std::move(dcbs));
        const bool immediateConnected = ds.isConnected();
        Sleep(650);
        const uint64_t reports = ds.getReportCount();
        const double rateHz = ds.getInputRateHz();
        const bool isBt = ds.isBluetooth();
        ds.stop();
        char dsBuf[192] = {};
        std::snprintf(
            dsBuf, sizeof(dsBuf),
            "connected=YES immediate=%s pid=0x%04X transport=%s reports=%llu rateHz=%.1f",
            immediateConnected ? "YES" : "NO",
            static_cast<unsigned>(dsProbe.productId),
            isBt ? "BT" : "USB",
            static_cast<unsigned long long>(reports),
            rateHz
        );
        report("DualSense Native HID Probe", immediateConnected && reports > 0, dsBuf);
    } else {
        report("DualSense Native HID Probe", true, "connected=NO");
    }

    // 8. MF Video Decoder burst queue & overflow recovery test
    std::string burstDetail;
    bool burstOk = MfVideoDecoder::testBurstQueueResilience(burstDetail);
    report("MF Video Decoder Burst Queue & Overflow Recovery", burstOk, burstDetail);

    CoUninitialize();

    std::printf("\nSummary: %d passed, %d failed\n", passed, failed);
    return failed == 0 ? 0 : 1;
}
