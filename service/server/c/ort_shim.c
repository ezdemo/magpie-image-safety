// Thin C bridge between Blood and the ONNX Runtime C API.
//
// The ONNX Runtime shared library exports only OrtGetApiBase(); every other
// entry point is a slot in the OrtApi function table. This shim loads the
// library at runtime (LoadLibraryW on Windows, dlopen on POSIX), resolves the
// table once, and exposes a handful of flat functions taking/returning
// integers and buffers that Blood declares as an `extern service`.
//
// Handles are passed as uint64_t; 0 means "none". Error details go to a static
// buffer read with ort_shim_last_error().

#if defined(_WIN32)
#include <windows.h>
#else
#include <dlfcn.h>
#endif
#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>

#include "onnxruntime_c_api.h"

#define ORT_SHIM_MAX_NAME 256
#define ORT_SHIM_ERR_CAP 1024
#define ORT_SHIM_INPUT_ELEMENTS 150528u
#define ORT_SHIM_OUTPUT_ELEMENTS 3u

typedef struct {
    OrtSession *session;
    char input_name[ORT_SHIM_MAX_NAME];
    char output_name[ORT_SHIM_MAX_NAME];
} OrtShimSession;

#if defined(_WIN32)
static HMODULE g_module = NULL;
#else
static void *g_module = NULL;
#endif
static const OrtApi *g_api = NULL;
static OrtEnv *g_env = NULL;
static OrtMemoryInfo *g_mem_info = NULL;
static int32_t g_intra_threads = 8;
static int32_t g_inter_threads = 1;
static char g_err[ORT_SHIM_ERR_CAP] = {0};

static void shim_set_err(const char *msg) {
    size_t n;
    if (msg == NULL) {
        msg = "unknown onnxruntime error";
    }
    n = strlen(msg);
    if (n >= sizeof(g_err)) {
        n = sizeof(g_err) - 1;
    }
    memcpy(g_err, msg, n);
    g_err[n] = '\0';
}

static void shim_set_ort_err(const OrtStatus *status) {
    const char *msg;
    if (status == NULL || g_api == NULL) {
        shim_set_err("unknown onnxruntime error");
        return;
    }
    msg = g_api->GetErrorMessage(status);
    shim_set_err(msg);
    g_api->ReleaseStatus(status);
}

// Converts a UTF-8 buffer into a NUL-terminated ORTCHAR_T path; caller frees.
// On Windows that is UTF-16 (MultiByteToWideChar); elsewhere the bytes pass
// through unchanged because ORTCHAR_T is char on POSIX.
#if defined(_WIN32)
static wchar_t *shim_ort_path(const char *utf8, size_t len) {
    int wlen;
    wchar_t *out;
    if (utf8 == NULL || len == 0 || len > 32768u) {
        return NULL;
    }
    wlen = MultiByteToWideChar(CP_UTF8, 0, utf8, (int)len, NULL, 0);
    if (wlen <= 0) {
        return NULL;
    }
    out = (wchar_t *)calloc((size_t)wlen + 1u, sizeof(wchar_t));
    if (out == NULL) {
        return NULL;
    }
    if (MultiByteToWideChar(CP_UTF8, 0, utf8, (int)len, out, wlen) != wlen) {
        free(out);
        return NULL;
    }
    return out;
}
#else
static char *shim_ort_path(const char *utf8, size_t len) {
    char *out;
    if (utf8 == NULL || len == 0 || len > 32768u) {
        return NULL;
    }
    out = (char *)malloc(len + 1u);
    if (out == NULL) {
        return NULL;
    }
    memcpy(out, utf8, len);
    out[len] = '\0';
    return out;
}
#endif

static int32_t shim_copy_out(const char *src, char *buf, size_t cap) {
    size_t n;
    if (src == NULL) {
        src = "";
    }
    n = strlen(src);
    if (buf == NULL || cap == 0u) {
        return -1;
    }
    if (n + 1u > cap) {
        n = cap - 1u;
    }
    memcpy(buf, src, n);
    buf[n] = '\0';
    return (int32_t)n;
}

// Loads the ONNX Runtime shared library from the UTF-8 path `path[0..path_len)`.
// Returns 0 on success; details in ort_shim_last_error().
#if defined(_WIN32)
int32_t ort_shim_load(const char *path, size_t path_len) {
    typedef const OrtApiBase *(*OrtGetApiBaseFn)(void);
    OrtGetApiBaseFn get_base;
    const OrtApiBase *base;
    const OrtApi *api;
    HMODULE mod;
    wchar_t *wpath;

    if (g_api != NULL) {
        return 0;
    }
    wpath = shim_ort_path(path, path_len);
    if (wpath == NULL) {
        shim_set_err("invalid onnxruntime library path");
        return 1;
    }
    mod = LoadLibraryW(wpath);
    free(wpath);
    if (mod == NULL) {
        shim_set_err("cannot load onnxruntime.dll");
        return 1;
    }
    get_base = (OrtGetApiBaseFn)(void *)GetProcAddress(mod, "OrtGetApiBase");
    if (get_base == NULL) {
        FreeLibrary(mod);
        shim_set_err("OrtGetApiBase not found in onnxruntime.dll");
        return 1;
    }
    base = get_base();
    api = (base != NULL) ? base->GetApi(ORT_API_VERSION) : NULL;
    if (api == NULL) {
        FreeLibrary(mod);
        shim_set_err("onnxruntime.dll does not provide the requested C API version");
        return 1;
    }
    g_module = mod;
    g_api = api;
    return 0;
}
#else
int32_t ort_shim_load(const char *path, size_t path_len) {
    typedef const OrtApiBase *(*OrtGetApiBaseFn)(void);
    OrtGetApiBaseFn get_base;
    const OrtApiBase *base;
    const OrtApi *api;
    void *mod;
    char *cpath;
    const char *dlerr;

    if (g_api != NULL) {
        return 0;
    }
    cpath = shim_ort_path(path, path_len);
    if (cpath == NULL) {
        shim_set_err("invalid onnxruntime library path");
        return 1;
    }
    mod = dlopen(cpath, RTLD_NOW | RTLD_LOCAL);
    if (mod == NULL) {
        dlerr = dlerror();
        if (dlerr != NULL && dlerr[0] != '\0') {
            shim_set_err(dlerr);
        } else {
            shim_set_err("cannot load onnxruntime shared library");
        }
        free(cpath);
        return 1;
    }
    free(cpath);
    dlerror();
    *(void **)(&get_base) = dlsym(mod, "OrtGetApiBase");
    if (get_base == NULL) {
        dlclose(mod);
        shim_set_err("OrtGetApiBase not found in onnxruntime shared library");
        return 1;
    }
    base = get_base();
    api = (base != NULL) ? base->GetApi(ORT_API_VERSION) : NULL;
    if (api == NULL) {
        dlclose(mod);
        shim_set_err("onnxruntime shared library does not provide the requested C API version");
        return 1;
    }
    g_module = mod;
    g_api = api;
    return 0;
}
#endif

// Creates the shared OrtEnv and CPU memory info. Thread counts apply to
// sessions opened afterwards. Returns 0 on success.
int32_t ort_shim_init(int32_t intra_threads, int32_t inter_threads) {
    OrtStatus *st;
    if (g_api == NULL) {
        shim_set_err("onnxruntime library is not loaded");
        return 1;
    }
    if (intra_threads < 1) {
        intra_threads = 1;
    }
    if (inter_threads < 1) {
        inter_threads = 1;
    }
    g_intra_threads = intra_threads;
    g_inter_threads = inter_threads;
    if (g_env == NULL) {
        st = g_api->CreateEnv(ORT_LOGGING_LEVEL_WARNING, "safety-server", &g_env);
        if (st != NULL) {
            shim_set_ort_err(st);
            return 1;
        }
    }
    if (g_mem_info == NULL) {
        st = g_api->CreateCpuMemoryInfo(OrtArenaAllocator, OrtMemTypeDefault, &g_mem_info);
        if (st != NULL) {
            shim_set_ort_err(st);
            return 1;
        }
    }
    return 0;
}

static void shim_free_session(OrtShimSession *s) {
    if (s == NULL) {
        return;
    }
    if (s->session != NULL && g_api != NULL) {
        g_api->ReleaseSession(s->session);
    }
    free(s);
}

// Allocates session options carrying the configured thread counts and graph
// optimisation level. Returns NULL on failure (details in ort_shim_last_error()).
static OrtSessionOptions *shim_new_session_options(void) {
    OrtSessionOptions *opts = NULL;
    OrtStatus *st = g_api->CreateSessionOptions(&opts);
    if (st != NULL) {
        shim_set_ort_err(st);
        return NULL;
    }
    st = g_api->SetIntraOpNumThreads(opts, g_intra_threads);
    if (st == NULL) {
        st = g_api->SetInterOpNumThreads(opts, g_inter_threads);
    }
    if (st == NULL) {
        st = g_api->SetSessionGraphOptimizationLevel(opts, ORT_ENABLE_ALL);
    }
    if (st != NULL) {
        g_api->ReleaseSessionOptions(opts);
        shim_set_ort_err(st);
        return NULL;
    }
    return opts;
}

// Wraps a freshly created session in a handle after checking that the model has
// exactly one input and one output. Takes ownership of `session`; returns 0 on
// failure after releasing it.
static uint64_t shim_adopt_session(OrtSession *session) {
    OrtAllocator *alloc = NULL;
    OrtShimSession *s = NULL;
    OrtStatus *st = NULL;
    size_t in_count = 0;
    size_t out_count = 0;
    char *in_name = NULL;
    char *out_name = NULL;

    st = g_api->SessionGetInputCount(session, &in_count);
    if (st != NULL) {
        goto fail;
    }
    st = g_api->SessionGetOutputCount(session, &out_count);
    if (st != NULL) {
        goto fail;
    }
    if (in_count != 1u || out_count != 1u) {
        shim_set_err("unexpected model signature: expected one input and one output");
        goto fail;
    }
    st = g_api->GetAllocatorWithDefaultOptions(&alloc);
    if (st != NULL) {
        goto fail;
    }
    st = g_api->SessionGetInputName(session, 0u, alloc, &in_name);
    if (st != NULL) {
        goto fail;
    }
    st = g_api->SessionGetOutputName(session, 0u, alloc, &out_name);
    if (st != NULL) {
        goto fail;
    }
    if (strlen(in_name) >= ORT_SHIM_MAX_NAME || strlen(out_name) >= ORT_SHIM_MAX_NAME) {
        shim_set_err("model input or output name is too long");
        goto fail;
    }
    s = (OrtShimSession *)calloc(1u, sizeof(OrtShimSession));
    if (s == NULL) {
        shim_set_err("out of memory");
        goto fail;
    }
    s->session = session;
    strcpy(s->input_name, in_name);
    strcpy(s->output_name, out_name);
    g_api->AllocatorFree(alloc, in_name);
    g_api->AllocatorFree(alloc, out_name);
    return (uint64_t)(uintptr_t)s;

fail:
    if (in_name != NULL && alloc != NULL) {
        g_api->AllocatorFree(alloc, in_name);
    }
    if (out_name != NULL && alloc != NULL) {
        g_api->AllocatorFree(alloc, out_name);
    }
    g_api->ReleaseSession(session);
    if (st != NULL) {
        shim_set_ort_err(st);
    }
    return 0;
}

// Opens a session on the model at the UTF-8 path. Returns a non-zero handle,
// or 0 on failure. The model must have exactly one input and one output.
uint64_t ort_shim_session_open(const char *model_path, size_t path_len) {
    OrtSessionOptions *opts = NULL;
    OrtSession *session = NULL;
    OrtStatus *st = NULL;
    ORTCHAR_T *spath;

    if (g_api == NULL || g_env == NULL || g_mem_info == NULL) {
        shim_set_err("onnxruntime is not initialised");
        return 0;
    }
    spath = shim_ort_path(model_path, path_len);
    if (spath == NULL) {
        shim_set_err("invalid model path");
        return 0;
    }
    opts = shim_new_session_options();
    if (opts == NULL) {
        free(spath);
        return 0;
    }
    st = g_api->CreateSession(g_env, spath, opts, &session);
    g_api->ReleaseSessionOptions(opts);
    free(spath);
    if (st != NULL) {
        shim_set_ort_err(st);
        return 0;
    }
    return shim_adopt_session(session);
}

// Opens a session on model bytes held in memory (no file on disk). Returns a
// non-zero handle, or 0 on failure.
uint64_t ort_shim_session_open_mem(const uint8_t *model_data, size_t model_len) {
    OrtSessionOptions *opts = NULL;
    OrtSession *session = NULL;
    OrtStatus *st = NULL;

    if (g_api == NULL || g_env == NULL || g_mem_info == NULL) {
        shim_set_err("onnxruntime is not initialised");
        return 0;
    }
    if (model_data == NULL || model_len == 0u) {
        shim_set_err("empty model buffer");
        return 0;
    }
    opts = shim_new_session_options();
    if (opts == NULL) {
        return 0;
    }
    st = g_api->CreateSessionFromArray(g_env, model_data, model_len, opts, &session);
    g_api->ReleaseSessionOptions(opts);
    if (st != NULL) {
        shim_set_ort_err(st);
        return 0;
    }
    return shim_adopt_session(session);
}

void ort_shim_session_close(uint64_t handle) {
    shim_free_session((OrtShimSession *)(uintptr_t)handle);
}

int32_t ort_shim_input_name(uint64_t handle, char *buf, size_t cap) {
    OrtShimSession *s = (OrtShimSession *)(uintptr_t)handle;
    if (s == NULL) {
        return -1;
    }
    return shim_copy_out(s->input_name, buf, cap);
}

int32_t ort_shim_output_name(uint64_t handle, char *buf, size_t cap) {
    OrtShimSession *s = (OrtShimSession *)(uintptr_t)handle;
    if (s == NULL) {
        return -1;
    }
    return shim_copy_out(s->output_name, buf, cap);
}

int32_t ort_shim_last_error(char *buf, size_t cap) {
    return shim_copy_out(g_err, buf, cap);
}

// Runs one [1,3,224,224] float32 input through the session and writes the
// [1,3] float32 output. Returns 0 on success.
int32_t ort_shim_run(uint64_t handle, const float *input, size_t input_len, float *output, size_t output_len) {
    static const int64_t in_shape[4] = {1, 3, 224, 224};
    static const int64_t out_shape[2] = {1, 3};
    OrtShimSession *s = (OrtShimSession *)(uintptr_t)handle;
    OrtValue *in_val = NULL;
    OrtValue *out_val = NULL;
    const char *in_names[1];
    const char *out_names[1];
    const OrtValue *inputs[1];
    OrtValue *outputs[1];
    OrtStatus *st;

    if (g_api == NULL || s == NULL || s->session == NULL) {
        shim_set_err("session is not open");
        return 1;
    }
    if (input == NULL || output == NULL || input_len != ORT_SHIM_INPUT_ELEMENTS || output_len != ORT_SHIM_OUTPUT_ELEMENTS) {
        shim_set_err("unexpected tensor size");
        return 1;
    }
    st = g_api->CreateTensorWithDataAsOrtValue(
        g_mem_info, (void *)input, input_len * sizeof(float), in_shape, 4u,
        ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT, &in_val);
    if (st != NULL) {
        shim_set_ort_err(st);
        return 1;
    }
    st = g_api->CreateTensorWithDataAsOrtValue(
        g_mem_info, (void *)output, output_len * sizeof(float), out_shape, 2u,
        ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT, &out_val);
    if (st != NULL) {
        shim_set_ort_err(st);
        g_api->ReleaseValue(in_val);
        return 1;
    }
    in_names[0] = s->input_name;
    out_names[0] = s->output_name;
    inputs[0] = in_val;
    outputs[0] = out_val;
    st = g_api->Run(s->session, NULL, in_names, inputs, 1u, out_names, 1u, outputs);
    if (st != NULL) {
        shim_set_ort_err(st);
        g_api->ReleaseValue(in_val);
        g_api->ReleaseValue(out_val);
        return 1;
    }
    g_api->ReleaseValue(in_val);
    g_api->ReleaseValue(out_val);
    return 0;
}

// Releases the shared env and memory info and unloads the library. Sessions
// must be closed first.
void ort_shim_shutdown(void) {
    if (g_api != NULL) {
        if (g_mem_info != NULL) {
            g_api->ReleaseMemoryInfo(g_mem_info);
        }
        if (g_env != NULL) {
            g_api->ReleaseEnv(g_env);
        }
    }
    g_mem_info = NULL;
    g_env = NULL;
    g_api = NULL;
    if (g_module != NULL) {
#if defined(_WIN32)
        FreeLibrary(g_module);
#else
        dlclose(g_module);
#endif
    }
    g_module = NULL;
}
