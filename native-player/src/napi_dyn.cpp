#include "napi_dyn.h"

#include <windows.h>

NapiDynTable g_napi = {};

namespace {

template <typename Fn>
bool load_sym(HMODULE primary, HMODULE fallback, const char* name, Fn& out) {
    FARPROC proc = primary ? GetProcAddress(primary, name) : nullptr;
    if (!proc && fallback) {
        proc = GetProcAddress(fallback, name);
    }
    if (!proc) {
        return false;
    }
    out = reinterpret_cast<Fn>(proc);
    return true;
}

} // namespace

extern "C" bool napi_dyn_init() {
    static bool initialized = false;
    static bool ok = false;
    if (initialized) {
        return ok;
    }
    initialized = true;

    HMODULE primary = GetModuleHandleW(nullptr);
    HMODULE fallback = GetModuleHandleW(L"node.dll");

    bool loaded = true;
    loaded &= load_sym(primary, fallback, "napi_get_undefined", g_napi.get_undefined);
    loaded &= load_sym(primary, fallback, "napi_get_null", g_napi.get_null);
    loaded &= load_sym(primary, fallback, "napi_get_global", g_napi.get_global);
    loaded &= load_sym(primary, fallback, "napi_get_boolean", g_napi.get_boolean);
    loaded &= load_sym(primary, fallback, "napi_create_object", g_napi.create_object);
    loaded &= load_sym(primary, fallback, "napi_create_int32", g_napi.create_int32);
    loaded &= load_sym(primary, fallback, "napi_create_uint32", g_napi.create_uint32);
    loaded &= load_sym(primary, fallback, "napi_create_int64", g_napi.create_int64);
    loaded &= load_sym(primary, fallback, "napi_create_double", g_napi.create_double);
    loaded &= load_sym(primary, fallback, "napi_create_string_utf8", g_napi.create_string_utf8);
    loaded &= load_sym(primary, fallback, "napi_create_function", g_napi.create_function);
    loaded &= load_sym(primary, fallback, "napi_create_external", g_napi.create_external);
    loaded &= load_sym(primary, fallback, "napi_get_value_external", g_napi.get_value_external);
    loaded &= load_sym(primary, fallback, "napi_set_named_property", g_napi.set_named_property);
    loaded &= load_sym(primary, fallback, "napi_get_named_property", g_napi.get_named_property);
    loaded &= load_sym(primary, fallback, "napi_has_named_property", g_napi.has_named_property);
    loaded &= load_sym(primary, fallback, "napi_get_cb_info", g_napi.get_cb_info);
    loaded &= load_sym(primary, fallback, "napi_typeof", g_napi.typeof_val);
    loaded &= load_sym(primary, fallback, "napi_get_value_int32", g_napi.get_value_int32);
    loaded &= load_sym(primary, fallback, "napi_get_value_uint32", g_napi.get_value_uint32);
    loaded &= load_sym(primary, fallback, "napi_get_value_double", g_napi.get_value_double);
    loaded &= load_sym(primary, fallback, "napi_get_value_bool", g_napi.get_value_bool);
    loaded &= load_sym(primary, fallback, "napi_get_value_string_utf8", g_napi.get_value_string_utf8);
    loaded &= load_sym(primary, fallback, "napi_is_buffer", g_napi.is_buffer);
    loaded &= load_sym(primary, fallback, "napi_get_buffer_info", g_napi.get_buffer_info);
    loaded &= load_sym(primary, fallback, "napi_is_typedarray", g_napi.is_typedarray);
    loaded &= load_sym(primary, fallback, "napi_get_typedarray_info", g_napi.get_typedarray_info);
    loaded &= load_sym(primary, fallback, "napi_is_array", g_napi.is_array);
    loaded &= load_sym(primary, fallback, "napi_get_array_length", g_napi.get_array_length);
    loaded &= load_sym(primary, fallback, "napi_get_element", g_napi.get_element);
    loaded &= load_sym(primary, fallback, "napi_throw_error", g_napi.throw_error);
    loaded &= load_sym(primary, fallback, "napi_call_function", g_napi.call_function);
    loaded &= load_sym(primary, fallback, "napi_create_threadsafe_function", g_napi.create_threadsafe_function);
    loaded &= load_sym(primary, fallback, "napi_call_threadsafe_function", g_napi.call_threadsafe_function);
    loaded &= load_sym(primary, fallback, "napi_release_threadsafe_function", g_napi.release_threadsafe_function);
    loaded &= load_sym(primary, fallback, "napi_unref_threadsafe_function", g_napi.unref_threadsafe_function);

    ok = loaded;
    return ok;
}
