#pragma once

#include "player_types.h"

#include <atomic>
#include <cstdint>
#include <functional>
#include <mutex>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include <d3d11.h>
#include <dxgi1_6.h>
#include <windows.h>
#include <wrl/client.h>

namespace peasyo::native {

struct D3D11ProbeInfo {
    bool ok = false;
    bool tearingSupported = false;
    bool hdrDisplaySupported = false;
    uint32_t refreshRateHz = 60;
    std::string adapterName;
};

struct TouchInputSnapshot {
    uint8_t touchIdNext = 0;
    ControllerTouch touches[2] = {};
    bool buttonPressed = false;
};

struct D3D11RendererCallbacks {
    std::function<void()> onExitRequested;
    std::function<void()> onMenuRequested;
    std::function<void(bool)> onHudToggled;
    std::function<void()> onMuteToggleRequested;
    std::function<void(bool)> onFullscreenToggled;
    std::function<void(const WindowClientBounds&)> onWindowBoundsChanged;
    std::function<void(const std::string&)> onFirstFramePresented;
    std::function<void(const TouchInputSnapshot&)> onTouchStateChange;
    std::function<void(const std::string&)> onError;
    std::function<NativeStatsSnapshot()> getHudStats;
};

class D3D11Renderer {
public:
    D3D11Renderer();
    ~D3D11Renderer();

    D3D11Renderer(const D3D11Renderer&) = delete;
    D3D11Renderer& operator=(const D3D11Renderer&) = delete;

    // Headless capability probe (does not create a visible window)
    static D3D11ProbeInfo probeCapabilities();

    // Test shader compilation on a headless D3D11 device (used by smoke test)
    static bool testShaderCompilation(std::string& errorOut);

    // End-to-end headless GPU NV12 render + staging pixel readback verification
    static bool testNv12RenderReadback(std::string& detailOut);

    // End-to-end headless GPU P010 HDR10 PQ passthrough render + 10-bit pixel readback verification
    static bool testP010HdrRenderReadback(std::string& detailOut);

    // End-to-end headless GPU P010 HDR->SDR (BT.2390 EETF + BT.2020->BT.709) render + readback verification
    static bool testP010SdrRenderReadback(std::string& detailOut);

    bool initDevice(const VideoStreamConfig& config, std::string& errorOut);
    bool start(const VideoStreamConfig& config, D3D11RendererCallbacks callbacks, std::string& errorOut);
    void stop();
    void shutdown();

    ID3D11Device* getDevice() const { return device_.Get(); }
    ID3D11DeviceContext* getContext() const { return context_.Get(); }
    std::mutex& getContextMutex() { return contextMutex_; }
    bool isTearingSupported() const { return tearingSupported_; }
    bool isTearingActive() const { return allowTearing_.load() && tearingSupported_; }
    bool isHdrOutputActive() const { return hdrOutputActive_.load(); }
    uint32_t getRefreshRateHz() const { return refreshRateHz_; }
    HWND getHwnd() const { return hwnd_; }

    // Submit a zero-copy GPU decoded frame (NV12 or P010 Texture2D or Texture2DArray slice)
    bool submitDecodedGpuFrame(
        ID3D11Texture2D* srcTex,
        UINT subresourceIdx,
        uint32_t codedW,
        uint32_t codedH,
        uint32_t displayW,
        uint32_t displayH,
        uint32_t cropLeft,
        uint32_t cropTop,
        DXGI_FORMAT fmt,
        int64_t pushedAtQpc,
        int64_t decodeStartQpc,
        int64_t decodeDoneQpc
    );

    // Fallback: submit CPU memory NV12 frame (for software decoder fallback)
    bool submitCpuNv12Frame(
        const uint8_t* yPlane,
        int yStride,
        const uint8_t* uvPlane,
        int uvStride,
        uint32_t width,
        uint32_t height,
        int64_t pushedAtQpc,
        int64_t decodeStartQpc,
        int64_t decodeDoneQpc
    );

    void setHudVisible(bool visible);
    bool isHudVisible() const { return hudVisible_.load(); }
    void setFullscreen(bool fullscreen);
    bool isFullscreen() const { return fullscreen_.load(); }
    void setAllowTearing(bool allow);
    void setVideoFormat(VideoFormatMode mode);
    void setBrightness(float brightness);
    void setWindowVisible(bool visible);
    void focusWindow();

    WindowClientBounds getWindowBounds() const;
    bool attachOverlayHwnd(uintptr_t overlayHwnd);
    void setOverlayOpen(bool open);
    void setTouchpadConfig(const TouchpadOverlayConfig& config, uint32_t previewMs = 0);

    // Stats readouts
    uint64_t getPresentedFrames() const { return presentedFrames_.load(); }
    uint64_t getDroppedFrames() const { return droppedFrames_.load(); }
    double getPresentFps() const;
    double getRenderAvgMs() const;
    double getClientTotalAvgMs() const;
    double getQueueAvgMs() const;
    double getDecodeAvgMs() const;

private:
    struct FrameSlot {
        Microsoft::WRL::ComPtr<ID3D11Texture2D> texture;
        Microsoft::WRL::ComPtr<ID3D11ShaderResourceView> srvY;
        Microsoft::WRL::ComPtr<ID3D11ShaderResourceView> srvUV;
        uint32_t codedW = 0;
        uint32_t codedH = 0;
        uint32_t displayW = 0;
        uint32_t displayH = 0;
        uint32_t cropLeft = 0;
        uint32_t cropTop = 0;
        DXGI_FORMAT format = DXGI_FORMAT_UNKNOWN;
        int64_t pushedAtQpc = 0;
        int64_t decodeStartQpc = 0;
        int64_t decodeDoneQpc = 0;
        bool valid = false;
    };

    struct VideoConstantBuffer {
        float uvScale[2];
        float uvOffset[2];
        float posScale[2];
        float brightness;
        float pad;
    };

    struct HudVertex {
        float x;
        float y;
        float u;
        float v;
        float r;
        float g;
        float b;
        float a;
    };

    struct FloatRect {
        float x = 0.0f;
        float y = 0.0f;
        float w = 0.0f;
        float h = 0.0f;
        bool contains(float px, float py) const {
            return px >= x && px <= x + w && py >= y && py <= y + h;
        }
    };

    struct ActiveTouchPoint {
        DWORD winId = 0;
        int32_t psId = -1;
        uint16_t x = 0;
        uint16_t y = 0;
        float clientX = 0.0f;
        float clientY = 0.0f;
        float startClientX = 0.0f;
        float startClientY = 0.0f;
        int64_t downQpc = 0;
        std::vector<std::pair<float, float>> trail;
    };

    struct TouchRipple {
        float x = 0.0f;
        float y = 0.0f;
        int64_t startQpc = 0;
    };

    bool compileShaders(std::string& errorOut);
    bool createHudResources(std::string& errorOut);
    bool ensureStagingSlot(int index, uint32_t width, uint32_t height, DXGI_FORMAT fmt);
    bool createSwapChainForWindow(HWND hwnd, uint32_t width, uint32_t height, std::string& errorOut);
    bool createBackBufferRtv();
    void resizeSwapChain(uint32_t width, uint32_t height);
    void applyWindowStyle(bool fullscreen);
    void updateAndNotifyBounds();
    FloatRect computeTouchpadRect(uint32_t vpW, uint32_t vpH) const;
    FloatRect computeMenuPillRect(uint32_t vpW, uint32_t vpH) const;
    void wakeTouchUi(double durationMs);
    void renderFrame(int slotIdx, bool isNewFrame);
    void renderTouchpadAndMenuOverlay(uint32_t viewportW, uint32_t viewportH);
    void renderHudOverlay(uint32_t viewportW, uint32_t viewportH);
    void presentThreadMain();
    void emitTouchState();
    void handlePointerDown(DWORD id, float x, float y, const FloatRect& pad);
    void handlePointerMove(DWORD id, float x, float y, const FloatRect& pad);
    void handlePointerUp(DWORD id, float x, float y);
    uint16_t mapClientXToTouchpad(float x, const FloatRect& pad) const;
    uint16_t mapClientYToTouchpad(float y, const FloatRect& pad) const;

    static LRESULT CALLBACK windowProcStatic(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam);
    LRESULT handleWindowMessage(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam);

    Microsoft::WRL::ComPtr<ID3D11Device> device_;
    Microsoft::WRL::ComPtr<ID3D11DeviceContext> context_;
    Microsoft::WRL::ComPtr<IDXGIFactory6> dxgiFactory_;
    Microsoft::WRL::ComPtr<IDXGISwapChain3> swapChain_;
    Microsoft::WRL::ComPtr<ID3D11RenderTargetView> rtv_;
    HANDLE waitableObject_ = nullptr;

    Microsoft::WRL::ComPtr<ID3D11VertexShader> videoVS_;
    Microsoft::WRL::ComPtr<ID3D11PixelShader> nv12PS_;
    Microsoft::WRL::ComPtr<ID3D11PixelShader> p010PS_;
    Microsoft::WRL::ComPtr<ID3D11PixelShader> p010HdrPS_;
    Microsoft::WRL::ComPtr<ID3D11PixelShader> nv12HdrPS_;
    Microsoft::WRL::ComPtr<ID3D11SamplerState> linearSampler_;
    Microsoft::WRL::ComPtr<ID3D11RasterizerState> rasterizerState_;
    Microsoft::WRL::ComPtr<ID3D11Buffer> videoCB_;

    Microsoft::WRL::ComPtr<ID3D11VertexShader> hudVS_;
    Microsoft::WRL::ComPtr<ID3D11PixelShader> hudPS_;
    Microsoft::WRL::ComPtr<ID3D11PixelShader> hudHdrPS_;
    Microsoft::WRL::ComPtr<ID3D11InputLayout> hudLayout_;
    Microsoft::WRL::ComPtr<ID3D11Texture2D> hudFontTex_;
    Microsoft::WRL::ComPtr<ID3D11ShaderResourceView> hudFontSrv_;
    Microsoft::WRL::ComPtr<ID3D11SamplerState> hudSampler_;
    Microsoft::WRL::ComPtr<ID3D11BlendState> hudBlend_;
    Microsoft::WRL::ComPtr<ID3D11Buffer> hudVB_;
    size_t hudVBCapacity_ = 0;

    std::mutex contextMutex_;
    FrameSlot slots_[2];
    std::mutex slotMutex_;
    std::atomic<int> latestSlot_{-1};
    std::atomic<bool> hasNewFrame_{false};
    int lastWrittenSlot_ = -1;
    int lastRenderedSlot_ = -1;
    bool lastSubmitGpu_ = false;
    bool lastSubmitSameDevice_ = true;
    int64_t pendingPresentedSeq_ = 0;
    int64_t lastRenderedSeq_ = 0;

    HANDLE frameReadyEvent_ = nullptr;
    HANDLE initDoneEvent_ = nullptr;
    std::atomic<bool> initOk_{false};
    std::string initError_;

    std::thread presentThread_;
    std::atomic<bool> running_{false};
    std::atomic<bool> stopRequested_{false};
    std::atomic<bool> firstFrameSent_{false};

    HWND hwnd_ = nullptr;
    WINDOWPLACEMENT savedPlacement_ = { sizeof(WINDOWPLACEMENT) };
    bool hasSavedWindowedPlacement_ = false;
    uint32_t windowDpi_ = 96;
    mutable std::mutex boundsMutex_;
    WindowClientBounds cachedBounds_;
    std::atomic<uintptr_t> overlayHwnd_{0};
    std::atomic<bool> overlayOpen_{false};
    mutable std::mutex touchpadCfgMutex_;
    TouchpadOverlayConfig touchpadCfg_;
    int64_t touchpadPreviewUntilQpc_ = 0;
    int64_t uiVisibleUntilQpc_ = 0;
    int64_t touchButtonReleaseAtQpc_ = 0;
    std::vector<TouchRipple> touchRipples_;
    bool lastUiDrawnVisible_ = false;
    std::atomic<uint32_t> clientWidth_{1280};
    std::atomic<uint32_t> clientHeight_{720};
    std::atomic<uint32_t> pendingResizeW_{0};
    std::atomic<uint32_t> pendingResizeH_{0};

    VideoStreamConfig config_;
    D3D11RendererCallbacks callbacks_;
    bool tearingSupported_ = false;
    DXGI_FORMAT swapChainFormat_ = DXGI_FORMAT_R8G8B8A8_UNORM;
    std::atomic<bool> hdrOutputActive_{false};
    uint32_t refreshRateHz_ = 60;
    std::string adapterName_;

    std::atomic<bool> allowTearing_{true};
    std::atomic<bool> hudVisible_{false};
    std::atomic<bool> fullscreen_{true};
    std::atomic<int32_t> videoFormat_{0};
    std::atomic<float> brightness_{1.0f};
    std::atomic<bool> pendingFullscreenToggle_{false};
    std::atomic<bool> pendingFullscreenValue_{true};
    std::atomic<bool> pendingVisibilityChange_{false};
    std::atomic<bool> pendingVisibilityValue_{true};
    std::atomic<bool> pendingFocus_{false};
    std::atomic<bool> needsRedraw_{false};

    // Timing metrics (protected by statsMutex_)
    mutable std::mutex statsMutex_;
    TimingEma queueEma_;
    TimingEma decodeEma_;
    TimingEma renderEma_;
    TimingEma clientTotalEma_;
    std::atomic<uint64_t> presentedFrames_{0};
    std::atomic<uint64_t> droppedFrames_{0};
    int64_t fpsWindowStartQpc_ = 0;
    uint64_t fpsWindowFrames_ = 0;
    double currentFps_ = 0.0;

    // Touchpad interaction state (Win32 thread only)
    ActiveTouchPoint activeTouches_[2];
    uint8_t touchIdNext_ = 0;
    bool mouseDown_ = false;
    bool touchButtonDown_ = false;
    int64_t mouseDownQpc_ = 0;
    bool isPs5_ = true;
};

} // namespace peasyo::native
