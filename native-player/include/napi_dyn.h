#pragma once

#include <cstddef>
#include <cstdint>

extern "C" {

typedef struct napi_env__* napi_env;
typedef struct napi_value__* napi_value;
typedef struct napi_ref__* napi_ref;
typedef struct napi_handle_scope__* napi_handle_scope;
typedef struct napi_escapable_handle_scope__* napi_escapable_handle_scope;
typedef struct napi_callback_info__* napi_callback_info;
typedef struct napi_deferred__* napi_deferred;
typedef struct napi_async_work__* napi_async_work;
typedef struct napi_threadsafe_function__* napi_threadsafe_function;

typedef enum {
    napi_default = 0,
    napi_writable = 1 << 0,
    napi_enumerable = 1 << 1,
    napi_configurable = 1 << 2,
    napi_static = 1 << 10,
    napi_default_method = napi_writable | napi_configurable,
    napi_default_jsproperty = napi_writable | napi_enumerable | napi_configurable,
} napi_property_attributes;

typedef enum {
    napi_undefined = 0,
    napi_null = 1,
    napi_boolean = 2,
    napi_number = 3,
    napi_string = 4,
    napi_symbol = 5,
    napi_object = 6,
    napi_function = 7,
    napi_external = 8,
    napi_bigint = 9,
} napi_valuetype;

typedef enum {
    napi_int8_array = 0,
    napi_uint8_array = 1,
    napi_uint8_clamped_array = 2,
    napi_int16_array = 3,
    napi_uint16_array = 4,
    napi_int32_array = 5,
    napi_uint32_array = 6,
    napi_float32_array = 7,
    napi_float64_array = 8,
    napi_bigint64_array = 9,
    napi_biguint64_array = 10,
} napi_typedarray_type;

typedef enum {
    napi_ok = 0,
    napi_invalid_arg,
    napi_object_expected,
    napi_string_expected,
    napi_name_expected,
    napi_function_expected,
    napi_number_expected,
    napi_boolean_expected,
    napi_array_expected,
    napi_generic_failure,
    napi_pending_exception,
    napi_cancelled,
    napi_escape_called_twice,
    napi_handle_scope_mismatch,
    napi_callback_scope_mismatch,
    napi_queue_full,
    napi_closing,
    napi_bigint_expected,
    napi_date_expected,
    napi_arraybuffer_expected,
    napi_detachable_arraybuffer_expected,
    napi_would_deadlock,
    napi_no_external_buffers_allowed,
    napi_cannot_run_js,
} napi_status;

typedef enum {
    napi_tsfn_release = 0,
    napi_tsfn_abort = 1,
} napi_threadsafe_function_release_mode;

typedef enum {
    napi_tsfn_nonblocking = 0,
    napi_tsfn_blocking = 1,
} napi_threadsafe_function_call_mode;

typedef napi_value (*napi_callback)(napi_env env, napi_callback_info info);
typedef void (*napi_finalize)(napi_env env, void* finalize_data, void* finalize_hint);
typedef void (*napi_threadsafe_function_call_js)(
    napi_env env,
    napi_value js_callback,
    void* context,
    void* data
);

#define NAPI_AUTO_LENGTH SIZE_MAX
#define NAPI_VERSION_LATEST 8

struct NapiDynTable {
    napi_status (*get_undefined)(napi_env, napi_value*);
    napi_status (*get_null)(napi_env, napi_value*);
    napi_status (*get_global)(napi_env, napi_value*);
    napi_status (*get_boolean)(napi_env, bool, napi_value*);
    napi_status (*create_object)(napi_env, napi_value*);
    napi_status (*create_int32)(napi_env, int32_t, napi_value*);
    napi_status (*create_uint32)(napi_env, uint32_t, napi_value*);
    napi_status (*create_int64)(napi_env, int64_t, napi_value*);
    napi_status (*create_double)(napi_env, double, napi_value*);
    napi_status (*create_string_utf8)(napi_env, const char*, size_t, napi_value*);
    napi_status (*create_function)(napi_env, const char*, size_t, napi_callback, void*, napi_value*);
    napi_status (*create_external)(napi_env, void*, napi_finalize, void*, napi_value*);
    napi_status (*get_value_external)(napi_env, napi_value, void**);
    napi_status (*set_named_property)(napi_env, napi_value, const char*, napi_value);
    napi_status (*get_named_property)(napi_env, napi_value, const char*, napi_value*);
    napi_status (*has_named_property)(napi_env, napi_value, const char*, bool*);
    napi_status (*get_cb_info)(napi_env, napi_callback_info, size_t*, napi_value*, napi_value*, void**);
    napi_status (*typeof_val)(napi_env, napi_value, napi_valuetype*);
    napi_status (*get_value_int32)(napi_env, napi_value, int32_t*);
    napi_status (*get_value_uint32)(napi_env, napi_value, uint32_t*);
    napi_status (*get_value_double)(napi_env, napi_value, double*);
    napi_status (*get_value_bool)(napi_env, napi_value, bool*);
    napi_status (*get_value_string_utf8)(napi_env, napi_value, char*, size_t, size_t*);
    napi_status (*is_buffer)(napi_env, napi_value, bool*);
    napi_status (*get_buffer_info)(napi_env, napi_value, void**, size_t*);
    napi_status (*is_typedarray)(napi_env, napi_value, bool*);
    napi_status (*get_typedarray_info)(napi_env, napi_value, napi_typedarray_type*, size_t*, void**, napi_value*, size_t*);
    napi_status (*is_array)(napi_env, napi_value, bool*);
    napi_status (*get_array_length)(napi_env, napi_value, uint32_t*);
    napi_status (*get_element)(napi_env, napi_value, uint32_t, napi_value*);
    napi_status (*throw_error)(napi_env, const char*, const char*);
    napi_status (*call_function)(napi_env, napi_value, napi_value, size_t, const napi_value*, napi_value*);
    napi_status (*create_threadsafe_function)(
        napi_env,
        napi_value,
        napi_value,
        napi_value,
        size_t,
        size_t,
        void*,
        napi_finalize,
        void*,
        napi_threadsafe_function_call_js,
        napi_threadsafe_function*
    );
    napi_status (*call_threadsafe_function)(napi_threadsafe_function, void*, napi_threadsafe_function_call_mode);
    napi_status (*release_threadsafe_function)(napi_threadsafe_function, napi_threadsafe_function_release_mode);
    napi_status (*unref_threadsafe_function)(napi_env, napi_threadsafe_function);
};

extern NapiDynTable g_napi;
bool napi_dyn_init();

} // extern "C"

inline napi_status napi_get_undefined(napi_env env, napi_value* r) { return g_napi.get_undefined(env, r); }
inline napi_status napi_get_null(napi_env env, napi_value* r) { return g_napi.get_null(env, r); }
inline napi_status napi_get_global(napi_env env, napi_value* r) { return g_napi.get_global(env, r); }
inline napi_status napi_get_boolean(napi_env env, bool v, napi_value* r) { return g_napi.get_boolean(env, v, r); }
inline napi_status napi_create_object(napi_env env, napi_value* r) { return g_napi.create_object(env, r); }
inline napi_status napi_create_int32(napi_env env, int32_t v, napi_value* r) { return g_napi.create_int32(env, v, r); }
inline napi_status napi_create_uint32(napi_env env, uint32_t v, napi_value* r) { return g_napi.create_uint32(env, v, r); }
inline napi_status napi_create_int64(napi_env env, int64_t v, napi_value* r) { return g_napi.create_int64(env, v, r); }
inline napi_status napi_create_double(napi_env env, double v, napi_value* r) { return g_napi.create_double(env, v, r); }
inline napi_status napi_create_string_utf8(napi_env env, const char* s, size_t len, napi_value* r) { return g_napi.create_string_utf8(env, s, len, r); }
inline napi_status napi_create_function(napi_env env, const char* name, size_t len, napi_callback cb, void* data, napi_value* r) { return g_napi.create_function(env, name, len, cb, data, r); }
inline napi_status napi_create_external(napi_env env, void* data, napi_finalize fin, void* hint, napi_value* r) { return g_napi.create_external(env, data, fin, hint, r); }
inline napi_status napi_get_value_external(napi_env env, napi_value v, void** r) { return g_napi.get_value_external(env, v, r); }
inline napi_status napi_set_named_property(napi_env env, napi_value obj, const char* name, napi_value val) { return g_napi.set_named_property(env, obj, name, val); }
inline napi_status napi_get_named_property(napi_env env, napi_value obj, const char* name, napi_value* r) { return g_napi.get_named_property(env, obj, name, r); }
inline napi_status napi_has_named_property(napi_env env, napi_value obj, const char* name, bool* r) { return g_napi.has_named_property(env, obj, name, r); }
inline napi_status napi_get_cb_info(napi_env env, napi_callback_info info, size_t* argc, napi_value* argv, napi_value* this_arg, void** data) { return g_napi.get_cb_info(env, info, argc, argv, this_arg, data); }
inline napi_status napi_typeof(napi_env env, napi_value v, napi_valuetype* r) { return g_napi.typeof_val(env, v, r); }
inline napi_status napi_get_value_int32(napi_env env, napi_value v, int32_t* r) { return g_napi.get_value_int32(env, v, r); }
inline napi_status napi_get_value_uint32(napi_env env, napi_value v, uint32_t* r) { return g_napi.get_value_uint32(env, v, r); }
inline napi_status napi_get_value_double(napi_env env, napi_value v, double* r) { return g_napi.get_value_double(env, v, r); }
inline napi_status napi_get_value_bool(napi_env env, napi_value v, bool* r) { return g_napi.get_value_bool(env, v, r); }
inline napi_status napi_get_value_string_utf8(napi_env env, napi_value v, char* buf, size_t bufsize, size_t* r) { return g_napi.get_value_string_utf8(env, v, buf, bufsize, r); }
inline napi_status napi_is_buffer(napi_env env, napi_value v, bool* r) { return g_napi.is_buffer(env, v, r); }
inline napi_status napi_get_buffer_info(napi_env env, napi_value v, void** data, size_t* len) { return g_napi.get_buffer_info(env, v, data, len); }
inline napi_status napi_is_typedarray(napi_env env, napi_value v, bool* r) { return g_napi.is_typedarray(env, v, r); }
inline napi_status napi_get_typedarray_info(napi_env env, napi_value v, napi_typedarray_type* t, size_t* len, void** data, napi_value* ab, size_t* off) { return g_napi.get_typedarray_info(env, v, t, len, data, ab, off); }
inline napi_status napi_is_array(napi_env env, napi_value v, bool* r) { return g_napi.is_array(env, v, r); }
inline napi_status napi_get_array_length(napi_env env, napi_value v, uint32_t* r) { return g_napi.get_array_length(env, v, r); }
inline napi_status napi_get_element(napi_env env, napi_value v, uint32_t idx, napi_value* r) { return g_napi.get_element(env, v, idx, r); }
inline napi_status napi_throw_error(napi_env env, const char* code, const char* msg) { return g_napi.throw_error(env, code, msg); }
inline napi_status napi_call_function(napi_env env, napi_value recv, napi_value fn, size_t argc, const napi_value* argv, napi_value* r) { return g_napi.call_function(env, recv, fn, argc, argv, r); }
inline napi_status napi_create_threadsafe_function(
    napi_env env,
    napi_value func,
    napi_value async_resource,
    napi_value async_resource_name,
    size_t max_queue_size,
    size_t initial_thread_count,
    void* thread_finalize_data,
    napi_finalize thread_finalize_cb,
    void* context,
    napi_threadsafe_function_call_js call_js_cb,
    napi_threadsafe_function* result
) {
    return g_napi.create_threadsafe_function(
        env, func, async_resource, async_resource_name,
        max_queue_size, initial_thread_count, thread_finalize_data,
        thread_finalize_cb, context, call_js_cb, result
    );
}
inline napi_status napi_call_threadsafe_function(napi_threadsafe_function fn, void* data, napi_threadsafe_function_call_mode mode) {
    return g_napi.call_threadsafe_function(fn, data, mode);
}
inline napi_status napi_release_threadsafe_function(napi_threadsafe_function fn, napi_threadsafe_function_release_mode mode) {
    return g_napi.release_threadsafe_function(fn, mode);
}
inline napi_status napi_unref_threadsafe_function(napi_env env, napi_threadsafe_function fn) {
    return g_napi.unref_threadsafe_function(env, fn);
}
