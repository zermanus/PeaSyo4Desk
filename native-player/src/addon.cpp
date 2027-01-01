#include "napi_dyn.h"
#include "native_player.h"

#include <algorithm>
#include <array>
#include <cstring>
#include <memory>
#include <string>

using namespace peasyo::native;

namespace {

struct PlayerWrapper {
    std::unique_ptr<NativePlayer> player = std::make_unique<NativePlayer>();
    PlayerConfig config;
    napi_threadsafe_function controllerTsfn = nullptr;
    napi_threadsafe_function eventTsfn = nullptr;
    bool destroyed = false;

    void releaseTsfns() {
        if (controllerTsfn) {
            napi_release_threadsafe_function(controllerTsfn, napi_tsfn_release);
            controllerTsfn = nullptr;
        }
        if (eventTsfn) {
            napi_release_threadsafe_function(eventTsfn, napi_tsfn_release);
            eventTsfn = nullptr;
        }
    }
};

void setPropBool(napi_env env, napi_value obj, const char* key, bool val) {
    napi_value v = nullptr;
    napi_get_boolean(env, val, &v);
    napi_set_named_property(env, obj, key, v);
}

void setPropInt32(napi_env env, napi_value obj, const char* key, int32_t val) {
    napi_value v = nullptr;
    napi_create_int32(env, val, &v);
    napi_set_named_property(env, obj, key, v);
}

void setPropUint32(napi_env env, napi_value obj, const char* key, uint32_t val) {
    napi_value v = nullptr;
    napi_create_uint32(env, val, &v);
    napi_set_named_property(env, obj, key, v);
}

void setPropDouble(napi_env env, napi_value obj, const char* key, double val) {
    napi_value v = nullptr;
    napi_create_double(env, val, &v);
    napi_set_named_property(env, obj, key, v);
}

void setPropString(napi_env env, napi_value obj, const char* key, const std::string& val) {
    napi_value v = nullptr;
    napi_create_string_utf8(env, val.c_str(), val.size(), &v);
    napi_set_named_property(env, obj, key, v);
}

bool getProp(napi_env env, napi_value obj, const char* key, napi_value* out) {
    if (!obj) return false;
    bool has = false;
    if (napi_has_named_property(env, obj, key, &has) != napi_ok || !has) return false;
    if (napi_get_named_property(env, obj, key, out) != napi_ok || !*out) return false;
    napi_valuetype t = napi_undefined;
    if (napi_typeof(env, *out, &t) != napi_ok || t == napi_undefined || t == napi_null) return false;
    return true;
}

std::string getPropString(napi_env env, napi_value obj, const char* key, const std::string& def) {
    napi_value v = nullptr;
    if (!getProp(env, obj, key, &v)) return def;
    napi_valuetype t = napi_undefined;
    if (napi_typeof(env, v, &t) != napi_ok || t != napi_string) return def;
    size_t len = 0;
    napi_get_value_string_utf8(env, v, nullptr, 0, &len);
    std::string out(len, '\0');
    size_t written = 0;
    napi_get_value_string_utf8(env, v, out.data(), len + 1, &written);
    out.resize(written);
    return out;
}

int32_t getPropInt32(napi_env env, napi_value obj, const char* key, int32_t def) {
    napi_value v = nullptr;
    if (!getProp(env, obj, key, &v)) return def;
    int32_t out = def;
    if (napi_get_value_int32(env, v, &out) != napi_ok) return def;
    return out;
}

double getPropDouble(napi_env env, napi_value obj, const char* key, double def) {
    napi_value v = nullptr;
    if (!getProp(env, obj, key, &v)) return def;
    double out = def;
    if (napi_get_value_double(env, v, &out) != napi_ok) return def;
    return out;
}

bool getPropBool(napi_env env, napi_value obj, const char* key, bool def) {
    napi_value v = nullptr;
    if (!getProp(env, obj, key, &v)) return def;
    bool out = def;
    if (napi_get_value_bool(env, v, &out) != napi_ok) return def;
    return out;
}

bool extractBufferBytes(napi_env env, napi_value val, const uint8_t** outPtr, size_t* outLen) {
    bool isBuf = false;
    if (napi_is_buffer(env, val, &isBuf) == napi_ok && isBuf) {
        void* data = nullptr;
        size_t len = 0;
        if (napi_get_buffer_info(env, val, &data, &len) == napi_ok) {
            *outPtr = static_cast<const uint8_t*>(data);
            *outLen = len;
            return true;
        }
    }
    bool isTa = false;
    if (napi_is_typedarray(env, val, &isTa) == napi_ok && isTa) {
        napi_typedarray_type t;
        size_t len = 0;
        void* data = nullptr;
        napi_value ab = nullptr;
        size_t off = 0;
        if (napi_get_typedarray_info(env, val, &t, &len, &data, &ab, &off) == napi_ok) {
            *outPtr = static_cast<const uint8_t*>(data);
            *outLen = len;
            return true;
        }
    }
    return false;
}

PlayerWrapper* unwrapWrapper(napi_env env, napi_value val) {
    void* ptr = nullptr;
    if (napi_get_value_external(env, val, &ptr) != napi_ok || !ptr) {
        return nullptr;
    }
    return static_cast<PlayerWrapper*>(ptr);
}

void finalizeWrapper(napi_env, void* finalize_data, void*) {
    auto* wrap = static_cast<PlayerWrapper*>(finalize_data);
    if (!wrap) return;
    if (!wrap->destroyed) {
        wrap->destroyed = true;
        if (wrap->player) wrap->player->stop();
        wrap->releaseTsfns();
    }
    delete wrap;
}

void callJsControllerState(napi_env env, napi_value jsCb, void*, void* data) {
    auto* st = static_cast<GamepadState*>(data);
    if (!st) return;
    if (env && jsCb) {
        napi_value obj = nullptr;
        napi_create_object(env, &obj);
        setPropUint32(env, obj, "buttons", st->buttons);
        setPropUint32(env, obj, "l2State", st->l2State);
        setPropUint32(env, obj, "r2State", st->r2State);
        setPropInt32(env, obj, "leftX", st->leftX);
        setPropInt32(env, obj, "leftY", st->leftY);
        setPropInt32(env, obj, "rightX", st->rightX);
        setPropInt32(env, obj, "rightY", st->rightY);
        setPropUint32(env, obj, "touchIdNext", st->touchIdNext);
        setPropInt32(env, obj, "touch0Id", st->touches[0].id);
        setPropUint32(env, obj, "touch0X", st->touches[0].x);
        setPropUint32(env, obj, "touch0Y", st->touches[0].y);
        setPropInt32(env, obj, "touch1Id", st->touches[1].id);
        setPropUint32(env, obj, "touch1X", st->touches[1].x);
        setPropUint32(env, obj, "touch1Y", st->touches[1].y);
        setPropBool(env, obj, "hasTouch", st->hasTouch);

        napi_value global = nullptr;
        napi_get_global(env, &global);
        napi_value args[1] = { obj };
        napi_value ret = nullptr;
        napi_call_function(env, global, jsCb, 1, args, &ret);
    }
    delete st;
}

void callJsEvent(napi_env env, napi_value jsCb, void*, void* data) {
    auto* ev = static_cast<NativePlayerEvent*>(data);
    if (!ev) return;
    if (env && jsCb) {
        napi_value obj = nullptr;
        napi_create_object(env, &obj);
        setPropString(env, obj, "type", ev->type);
        setPropBool(env, obj, "value", ev->boolValue);
        if (!ev->message.empty()) {
            setPropString(env, obj, "message", ev->message);
        }

        napi_value global = nullptr;
        napi_get_global(env, &global);
        napi_value args[1] = { obj };
        napi_value ret = nullptr;
        napi_call_function(env, global, jsCb, 1, args, &ret);
    }
    delete ev;
}

VideoFormatMode parseVideoFormat(const std::string& s) {
    if (s == "stretch") return VideoFormatMode::Stretch;
    if (s == "zoom") return VideoFormatMode::Zoom;
    return VideoFormatMode::Default;
}

TouchpadPosition parseTouchpadPosition(const std::string& s) {
    if (s == "top") return TouchpadPosition::Top;
    if (s == "bottom") return TouchpadPosition::Bottom;
    return TouchpadPosition::Center;
}

napi_value fnGetCapabilities(napi_env env, napi_callback_info) {
    auto caps = NativePlayer::getCapabilities();
    napi_value obj = nullptr;
    napi_create_object(env, &obj);
    setPropBool(env, obj, "supported", caps.supported);
    setPropBool(env, obj, "h264", caps.h264);
    setPropBool(env, obj, "hevc", caps.hevc);
    setPropBool(env, obj, "hevcHdr", caps.hevcHdr);
    setPropBool(env, obj, "opusMft", caps.opusMft);
    setPropBool(env, obj, "tearingSupported", caps.tearingSupported);
    setPropBool(env, obj, "hdrDisplaySupported", caps.hdrDisplaySupported);
    setPropUint32(env, obj, "refreshRateHz", caps.refreshRateHz);
    setPropString(env, obj, "adapterName", caps.adapterName);
    return obj;
}

napi_value fnCreatePlayer(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = {};
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

    auto* wrap = new PlayerWrapper();
    if (argc >= 1 && argv[0]) {
        napi_value cfg = argv[0];
        wrap->config.video.width = static_cast<uint32_t>(std::max(16, getPropInt32(env, cfg, "width", 1920)));
        wrap->config.video.height = static_cast<uint32_t>(std::max(16, getPropInt32(env, cfg, "height", 1080)));
        wrap->config.video.fps = static_cast<uint32_t>(std::max(1, getPropInt32(env, cfg, "fps", 60)));
        wrap->config.video.codec = static_cast<VideoCodec>(getPropInt32(env, cfg, "codec", 0));
        wrap->config.video.fullscreen = getPropBool(env, cfg, "fullscreen", true);
        wrap->config.video.allowTearing = getPropBool(env, cfg, "allowTearing", true);
        wrap->config.video.showHud = getPropBool(env, cfg, "showHud", false);
        wrap->config.video.videoFormat = parseVideoFormat(getPropString(env, cfg, "videoFormat", "default"));
        wrap->config.video.brightness = static_cast<float>(getPropDouble(env, cfg, "brightness", 1.0));
        wrap->config.video.title = getPropString(env, cfg, "title", "PeaSyo Native D3D11");
        wrap->config.video.touchpad.position = parseTouchpadPosition(getPropString(env, cfg, "touchpadPosition", "center"));
        wrap->config.video.touchpad.scale = static_cast<float>(getPropDouble(env, cfg, "touchpadScale", 1.0));
        wrap->config.video.touchpad.opacity = static_cast<float>(getPropDouble(env, cfg, "touchpadOpacity", 0.6));
        wrap->config.video.touchpad.enabled = getPropBool(env, cfg, "touchpadEnabled", true);

        wrap->config.audio.channels = static_cast<uint32_t>(std::max(1, getPropInt32(env, cfg, "audioChannels", 2)));
        wrap->config.audio.sampleRate = static_cast<uint32_t>(std::max(8000, getPropInt32(env, cfg, "audioSampleRate", 48000)));
        wrap->config.audio.frameSamples = static_cast<uint32_t>(std::max(120, getPropInt32(env, cfg, "audioFrameSamples", 480)));

        wrap->config.enableXInput = getPropBool(env, cfg, "enableXInput", true);
        wrap->config.enableDualSense = getPropBool(env, cfg, "enableDualSense", true);
        wrap->config.enableRumble = getPropBool(env, cfg, "enableRumble", true);
        wrap->config.rumbleIntensity = static_cast<float>(getPropDouble(env, cfg, "rumbleIntensity", 1.0));
        wrap->config.isPs5 = getPropBool(env, cfg, "isPs5", true);
        wrap->config.gamepad.deadZone = static_cast<float>(getPropDouble(env, cfg, "deadZone", 0.08));
        wrap->config.gamepad.edgeCompensation = static_cast<float>(getPropDouble(env, cfg, "edgeCompensation", 0.0));
    }

    if (argc >= 2 && argv[1]) {
        napi_value cbs = argv[1];
        napi_value fnCtrl = nullptr;
        if (getProp(env, cbs, "onControllerState", &fnCtrl)) {
            napi_value resName = nullptr;
            napi_create_string_utf8(env, "native_ctrl", NAPI_AUTO_LENGTH, &resName);
            napi_create_threadsafe_function(env, fnCtrl, nullptr, resName, 0, 1, nullptr, nullptr, nullptr, callJsControllerState, &wrap->controllerTsfn);
        }
        napi_value fnEv = nullptr;
        if (getProp(env, cbs, "onEvent", &fnEv)) {
            napi_value resName = nullptr;
            napi_create_string_utf8(env, "native_ev", NAPI_AUTO_LENGTH, &resName);
            napi_create_threadsafe_function(env, fnEv, nullptr, resName, 0, 1, nullptr, nullptr, nullptr, callJsEvent, &wrap->eventTsfn);
        }
    }

    napi_value ext = nullptr;
    napi_create_external(env, wrap, finalizeWrapper, nullptr, &ext);
    return ext;
}

napi_value fnStart(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {};
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    auto* wrap = (argc >= 1) ? unwrapWrapper(env, argv[0]) : nullptr;
    if (!wrap || wrap->destroyed) {
        napi_throw_error(env, "ERR_INVALID_HANDLE", "Invalid NativePlayer handle.");
        return nullptr;
    }

    NativePlayerCallbacks cbs;
    if (wrap->controllerTsfn) {
        napi_threadsafe_function tsfn = wrap->controllerTsfn;
        cbs.onControllerState = [tsfn](const GamepadState& st) {
            auto* copy = new GamepadState(st);
            if (napi_call_threadsafe_function(tsfn, copy, napi_tsfn_nonblocking) != napi_ok) {
                delete copy;
            }
        };
    }
    if (wrap->eventTsfn) {
        napi_threadsafe_function tsfn = wrap->eventTsfn;
        cbs.onEvent = [tsfn](const NativePlayerEvent& ev) {
            auto* copy = new NativePlayerEvent(ev);
            if (napi_call_threadsafe_function(tsfn, copy, napi_tsfn_nonblocking) != napi_ok) {
                delete copy;
            }
        };
    }

    std::string err;
    if (!wrap->player->start(wrap->config, std::move(cbs), err)) {
        napi_throw_error(env, "ERR_START_FAILED", err.c_str());
        return nullptr;
    }

    napi_value ret = nullptr;
    napi_get_boolean(env, true, &ret);
    return ret;
}

napi_value fnStop(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {};
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    auto* wrap = (argc >= 1) ? unwrapWrapper(env, argv[0]) : nullptr;
    if (wrap && !wrap->destroyed && wrap->player) {
        wrap->player->stop();
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

napi_value fnDestroy(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {};
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    auto* wrap = (argc >= 1) ? unwrapWrapper(env, argv[0]) : nullptr;
    if (wrap && !wrap->destroyed) {
        wrap->destroyed = true;
        if (wrap->player) wrap->player->stop();
        wrap->releaseTsfns();
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

napi_value fnPushVideoSample(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value argv[3] = {};
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    auto* wrap = (argc >= 2) ? unwrapWrapper(env, argv[0]) : nullptr;
    if (wrap && !wrap->destroyed && wrap->player) {
        const uint8_t* ptr = nullptr;
        size_t len = 0;
        uint32_t lost = 0;
        if (argc >= 3) {
            napi_get_value_uint32(env, argv[2], &lost);
        }
        if (extractBufferBytes(env, argv[1], &ptr, &len) && ptr && len > 0) {
            wrap->player->pushVideoSample(ptr, len, lost);
        }
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

napi_value fnConfigureAudio(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = {};
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    auto* wrap = (argc >= 2) ? unwrapWrapper(env, argv[0]) : nullptr;
    bool ok = false;
    if (wrap && !wrap->destroyed && wrap->player) {
        AudioStreamConfig cfg;
        cfg.channels = static_cast<uint32_t>(std::max(1, getPropInt32(env, argv[1], "channels", 2)));
        cfg.sampleRate = static_cast<uint32_t>(std::max(8000, getPropInt32(env, argv[1], "rate", 48000)));
        cfg.frameSamples = static_cast<uint32_t>(std::max(120, getPropInt32(env, argv[1], "frameSize", 480)));
        std::string err;
        ok = wrap->player->configureAudio(cfg, err);
    }
    napi_value ret = nullptr;
    napi_get_boolean(env, ok, &ret);
    return ret;
}

napi_value fnPushAudioOpus(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = {};
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    auto* wrap = (argc >= 2) ? unwrapWrapper(env, argv[0]) : nullptr;
    if (wrap && !wrap->destroyed && wrap->player) {
        const uint8_t* ptr = nullptr;
        size_t len = 0;
        if (extractBufferBytes(env, argv[1], &ptr, &len) && ptr && len > 0) {
            wrap->player->pushAudioOpus(ptr, len);
        }
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

napi_value fnSetRumble(napi_env env, napi_callback_info info) {
    size_t argc = 4;
    napi_value argv[4] = {};
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    auto* wrap = (argc >= 4) ? unwrapWrapper(env, argv[0]) : nullptr;
    if (wrap && !wrap->destroyed && wrap->player) {
        double low = 0.0, high = 0.0;
        uint32_t dur = 0;
        napi_get_value_double(env, argv[1], &low);
        napi_get_value_double(env, argv[2], &high);
        napi_get_value_uint32(env, argv[3], &dur);
        wrap->player->setRumble(static_cast<float>(low), static_cast<float>(high), dur);
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

bool extractByteArrayProp(napi_env env, napi_value obj, const char* key, std::array<uint8_t, 10>& outBytes, size_t& outLen) {
    outBytes.fill(0);
    outLen = 0;
    napi_value val = nullptr;
    if (!getProp(env, obj, key, &val)) {
        return false;
    }

    const uint8_t* ptr = nullptr;
    size_t len = 0;
    if (extractBufferBytes(env, val, &ptr, &len) && ptr) {
        outLen = std::min(len, outBytes.size());
        if (outLen > 0) {
            std::memcpy(outBytes.data(), ptr, outLen);
        }
        return true;
    }

    bool isArr = false;
    if (napi_is_array(env, val, &isArr) == napi_ok && isArr) {
        uint32_t arrLen = 0;
        if (napi_get_array_length(env, val, &arrLen) == napi_ok) {
            outLen = std::min<size_t>(arrLen, outBytes.size());
            for (uint32_t i = 0; i < outLen; ++i) {
                napi_value elem = nullptr;
                if (napi_get_element(env, val, i, &elem) == napi_ok && elem) {
                    int32_t num = 0;
                    if (napi_get_value_int32(env, elem, &num) == napi_ok) {
                        outBytes[i] = static_cast<uint8_t>(std::clamp(num, 0, 255));
                    }
                }
            }
            return true;
        }
    }
    return false;
}

napi_value fnSetTriggerEffects(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = {};
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    auto* wrap = (argc >= 2) ? unwrapWrapper(env, argv[0]) : nullptr;
    if (wrap && !wrap->destroyed && wrap->player && argv[1]) {
        std::array<uint8_t, 10> leftBytes{};
        std::array<uint8_t, 10> rightBytes{};
        size_t leftLen = 0;
        size_t rightLen = 0;
        napi_value tmp = nullptr;
        const bool hasTypeLeft = getProp(env, argv[1], "typeLeft", &tmp);
        const bool hasTypeRight = getProp(env, argv[1], "typeRight", &tmp);
        const bool hasLeftParams = extractByteArrayProp(env, argv[1], "left", leftBytes, leftLen);
        const bool hasRightParams = extractByteArrayProp(env, argv[1], "right", rightBytes, rightLen);
        const bool hasLeft = hasTypeLeft || hasLeftParams;
        const bool hasRight = hasTypeRight || hasRightParams;
        const uint8_t typeLeft = static_cast<uint8_t>(std::clamp(getPropInt32(env, argv[1], "typeLeft", 0), 0, 255));
        const uint8_t typeRight = static_cast<uint8_t>(std::clamp(getPropInt32(env, argv[1], "typeRight", 0), 0, 255));
        wrap->player->setDualSenseTriggerEffects(
            hasLeft, typeLeft, leftBytes.data(), leftLen,
            hasRight, typeRight, rightBytes.data(), rightLen
        );
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

napi_value fnSetLedColor(napi_env env, napi_callback_info info) {
    size_t argc = 4;
    napi_value argv[4] = {};
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    auto* wrap = (argc >= 4) ? unwrapWrapper(env, argv[0]) : nullptr;
    if (wrap && !wrap->destroyed && wrap->player) {
        int32_t r = 0, g = 0, b = 0;
        napi_get_value_int32(env, argv[1], &r);
        napi_get_value_int32(env, argv[2], &g);
        napi_get_value_int32(env, argv[3], &b);
        wrap->player->setDualSenseLed(
            static_cast<uint8_t>(std::clamp(r, 0, 255)),
            static_cast<uint8_t>(std::clamp(g, 0, 255)),
            static_cast<uint8_t>(std::clamp(b, 0, 255))
        );
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

napi_value fnUpdateNetStats(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = {};
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    auto* wrap = (argc >= 2) ? unwrapWrapper(env, argv[0]) : nullptr;
    if (wrap && !wrap->destroyed && wrap->player) {
        NetStats ns;
        ns.rttMs = getPropDouble(env, argv[1], "rttMs", 0.0);
        ns.packetLossRatio = getPropDouble(env, argv[1], "packetLossRatio", 0.0);
        ns.measuredBitrateMbps = getPropDouble(env, argv[1], "measuredBitrateMbps", 0.0);
        wrap->player->updateNetStats(ns);
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

napi_value fnSetHudVisible(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = {};
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    auto* wrap = (argc >= 2) ? unwrapWrapper(env, argv[0]) : nullptr;
    if (wrap && !wrap->destroyed && wrap->player) {
        bool v = false;
        napi_get_value_bool(env, argv[1], &v);
        wrap->player->setHudVisible(v);
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

napi_value fnSetMuted(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = {};
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    auto* wrap = (argc >= 2) ? unwrapWrapper(env, argv[0]) : nullptr;
    if (wrap && !wrap->destroyed && wrap->player) {
        bool v = false;
        napi_get_value_bool(env, argv[1], &v);
        wrap->player->setMuted(v);
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

napi_value fnSetFullscreen(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = {};
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    auto* wrap = (argc >= 2) ? unwrapWrapper(env, argv[0]) : nullptr;
    if (wrap && !wrap->destroyed && wrap->player) {
        bool v = false;
        napi_get_value_bool(env, argv[1], &v);
        wrap->player->setFullscreen(v);
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

napi_value fnSetVideoFormat(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = {};
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    auto* wrap = (argc >= 2) ? unwrapWrapper(env, argv[0]) : nullptr;
    if (wrap && !wrap->destroyed && wrap->player) {
        size_t len = 0;
        napi_get_value_string_utf8(env, argv[1], nullptr, 0, &len);
        std::string s(len, '\0');
        size_t written = 0;
        napi_get_value_string_utf8(env, argv[1], s.data(), len + 1, &written);
        s.resize(written);
        wrap->player->setVideoFormat(parseVideoFormat(s));
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

napi_value fnSetBrightness(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = {};
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    auto* wrap = (argc >= 2) ? unwrapWrapper(env, argv[0]) : nullptr;
    if (wrap && !wrap->destroyed && wrap->player) {
        double v = 1.0;
        napi_get_value_double(env, argv[1], &v);
        wrap->player->setBrightness(static_cast<float>(v));
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

napi_value fnSetWindowVisible(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = {};
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    auto* wrap = (argc >= 2) ? unwrapWrapper(env, argv[0]) : nullptr;
    if (wrap && !wrap->destroyed && wrap->player) {
        bool v = true;
        napi_get_value_bool(env, argv[1], &v);
        wrap->player->setWindowVisible(v);
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

napi_value fnFocusWindow(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {};
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    auto* wrap = (argc >= 1) ? unwrapWrapper(env, argv[0]) : nullptr;
    if (wrap && !wrap->destroyed && wrap->player) {
        wrap->player->focusWindow();
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

napi_value fnGetWindowBounds(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {};
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    auto* wrap = (argc >= 1) ? unwrapWrapper(env, argv[0]) : nullptr;
    if (!wrap || wrap->destroyed || !wrap->player) {
        napi_value nullVal = nullptr;
        napi_get_null(env, &nullVal);
        return nullVal;
    }

    auto b = wrap->player->getWindowBounds();
    napi_value obj = nullptr;
    napi_create_object(env, &obj);
    setPropInt32(env, obj, "x", b.x);
    setPropInt32(env, obj, "y", b.y);
    setPropUint32(env, obj, "width", b.width);
    setPropUint32(env, obj, "height", b.height);
    setPropUint32(env, obj, "dpi", b.dpi);
    setPropBool(env, obj, "minimized", b.minimized);
    setPropBool(env, obj, "visible", b.visible);
    setPropBool(env, obj, "fullscreen", b.fullscreen);
    return obj;
}

napi_value fnAttachOverlayHwnd(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = {};
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    auto* wrap = (argc >= 2) ? unwrapWrapper(env, argv[0]) : nullptr;
    bool ok = false;
    if (wrap && !wrap->destroyed && wrap->player) {
        const uint8_t* ptr = nullptr;
        size_t len = 0;
        if (extractBufferBytes(env, argv[1], &ptr, &len) && ptr && len >= sizeof(uint64_t)) {
            uint64_t hwndVal = 0;
            std::memcpy(&hwndVal, ptr, sizeof(uint64_t));
            ok = wrap->player->attachOverlayHwnd(static_cast<uintptr_t>(hwndVal));
        } else if (len >= sizeof(uint32_t) && ptr) {
            uint32_t hwndVal = 0;
            std::memcpy(&hwndVal, ptr, sizeof(uint32_t));
            ok = wrap->player->attachOverlayHwnd(static_cast<uintptr_t>(hwndVal));
        }
    }
    napi_value ret = nullptr;
    napi_get_boolean(env, ok, &ret);
    return ret;
}

napi_value fnSetOverlayOpen(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = {};
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    auto* wrap = (argc >= 2) ? unwrapWrapper(env, argv[0]) : nullptr;
    if (wrap && !wrap->destroyed && wrap->player) {
        bool v = false;
        napi_get_value_bool(env, argv[1], &v);
        wrap->player->setOverlayOpen(v);
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

napi_value fnSetTouchpadConfig(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = {};
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    auto* wrap = (argc >= 2) ? unwrapWrapper(env, argv[0]) : nullptr;
    if (wrap && !wrap->destroyed && wrap->player) {
        TouchpadOverlayConfig cfg;
        cfg.position = parseTouchpadPosition(getPropString(env, argv[1], "position", "center"));
        cfg.scale = static_cast<float>(getPropDouble(env, argv[1], "scale", 1.0));
        cfg.opacity = static_cast<float>(getPropDouble(env, argv[1], "opacity", 0.6));
        cfg.enabled = getPropBool(env, argv[1], "enabled", true);
        uint32_t previewMs = static_cast<uint32_t>(std::max(0, getPropInt32(env, argv[1], "previewMs", 0)));
        wrap->player->setTouchpadConfig(cfg, previewMs);
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

napi_value fnGetStats(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {};
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    auto* wrap = (argc >= 1) ? unwrapWrapper(env, argv[0]) : nullptr;
    if (!wrap || wrap->destroyed || !wrap->player) {
        napi_value nullVal = nullptr;
        napi_get_null(env, &nullVal);
        return nullVal;
    }

    auto st = wrap->player->getStats();
    napi_value obj = nullptr;
    napi_create_object(env, &obj);
    setPropDouble(env, obj, "fps", st.fps);
    setPropDouble(env, obj, "decodedFrames", static_cast<double>(st.decodedFrames));
    setPropDouble(env, obj, "presentedFrames", static_cast<double>(st.presentedFrames));
    setPropDouble(env, obj, "droppedFrames", static_cast<double>(st.droppedFrames));
    setPropDouble(env, obj, "framesLost", static_cast<double>(st.framesLost));
    setPropDouble(env, obj, "queueAvgMs", st.queueAvgMs);
    setPropDouble(env, obj, "decodeAvgMs", st.decodeAvgMs);
    setPropDouble(env, obj, "renderAvgMs", st.renderAvgMs);
    setPropDouble(env, obj, "clientTotalAvgMs", st.clientTotalAvgMs);
    setPropDouble(env, obj, "audioBufferedMs", st.audioBufferedMs);
    setPropDouble(env, obj, "audioUnderruns", static_cast<double>(st.audioUnderruns));
    setPropDouble(env, obj, "audioTrims", static_cast<double>(st.audioTrims));
    setPropDouble(env, obj, "rttMs", st.rttMs);
    setPropDouble(env, obj, "packetLossRatio", st.packetLossRatio);
    setPropDouble(env, obj, "bitrateMbps", st.bitrateMbps);
    setPropBool(env, obj, "tearingActive", st.tearingActive);
    setPropBool(env, obj, "hdrOutputActive", st.hdrOutputActive);
    setPropBool(env, obj, "hwDecodeActive", st.hwDecodeActive);
    setPropString(env, obj, "codecName", st.codecName);
    setPropUint32(env, obj, "width", st.width);
    setPropUint32(env, obj, "height", st.height);
    setPropUint32(env, obj, "refreshRateHz", st.refreshRateHz);
    setPropBool(env, obj, "xinputConnected", st.xinputConnected);
    setPropBool(env, obj, "dualsenseConnected", st.dualsenseConnected);
    setPropDouble(env, obj, "inputRateHz", st.inputRateHz);
    setPropBool(env, obj, "hudVisible", st.hudVisible);
    setPropBool(env, obj, "muted", st.muted);
    setPropBool(env, obj, "fullscreen", st.fullscreen);
    return obj;
}

void exportFn(napi_env env, napi_value exports, const char* name, napi_callback cb) {
    napi_value fn = nullptr;
    if (napi_create_function(env, name, NAPI_AUTO_LENGTH, cb, nullptr, &fn) == napi_ok) {
        napi_set_named_property(env, exports, name, fn);
    }
}

} // namespace

extern "C" __declspec(dllexport) napi_value napi_register_module_v1(napi_env env, napi_value exports) {
    if (!napi_dyn_init()) {
        return nullptr;
    }

    exportFn(env, exports, "getCapabilities", fnGetCapabilities);
    exportFn(env, exports, "createPlayer", fnCreatePlayer);
    exportFn(env, exports, "start", fnStart);
    exportFn(env, exports, "stop", fnStop);
    exportFn(env, exports, "destroy", fnDestroy);
    exportFn(env, exports, "pushVideoSample", fnPushVideoSample);
    exportFn(env, exports, "configureAudio", fnConfigureAudio);
    exportFn(env, exports, "pushAudioOpus", fnPushAudioOpus);
    exportFn(env, exports, "setRumble", fnSetRumble);
    exportFn(env, exports, "setTriggerEffects", fnSetTriggerEffects);
    exportFn(env, exports, "setLedColor", fnSetLedColor);
    exportFn(env, exports, "updateNetStats", fnUpdateNetStats);
    exportFn(env, exports, "setHudVisible", fnSetHudVisible);
    exportFn(env, exports, "setMuted", fnSetMuted);
    exportFn(env, exports, "setFullscreen", fnSetFullscreen);
    exportFn(env, exports, "setVideoFormat", fnSetVideoFormat);
    exportFn(env, exports, "setBrightness", fnSetBrightness);
    exportFn(env, exports, "setWindowVisible", fnSetWindowVisible);
    exportFn(env, exports, "focusWindow", fnFocusWindow);
    exportFn(env, exports, "getWindowBounds", fnGetWindowBounds);
    exportFn(env, exports, "attachOverlayHwnd", fnAttachOverlayHwnd);
    exportFn(env, exports, "setOverlayOpen", fnSetOverlayOpen);
    exportFn(env, exports, "setTouchpadConfig", fnSetTouchpadConfig);
    exportFn(env, exports, "getStats", fnGetStats);

    return exports;
}
