// Cross-compile wrapper for Blood on Windows: forwards every argument to the real LLVM clang
// with a Linux x86-64 (glibc, jammy sysroot) target, so `blood build --target
// x86_64-unknown-linux-gnu` can compile the C shim and link the ELF executable.
//
// Environment overrides:
//   LINUX_CLANG      path to the real clang.exe (default: C:\Program Files\LLVM\bin\clang.exe)
//   LINUX_SYSROOT    glibc/gcc sysroot directory   (default: <wrapper dir>\sysroot)
#include <windows.h>
#include <stdio.h>
#include <stdlib.h>
#include <wchar.h>

static wchar_t *dup_wcs(const wchar_t *s) {
    size_t n = wcslen(s) + 1u;
    wchar_t *out = (wchar_t *)malloc(n * sizeof(wchar_t));
    if (out != NULL) {
        memcpy(out, s, n * sizeof(wchar_t));
    }
    return out;
}

static int env_or(const wchar_t *name, wchar_t *out, size_t cap, const wchar_t *fallback) {
    DWORD n = GetEnvironmentVariableW(name, out, (DWORD)cap);
    if (n > 0 && n < cap) {
        return 1;
    }
    if (wcslen(fallback) + 1u > cap) {
        return 0;
    }
    wcscpy(out, fallback);
    return 1;
}

// Appends `arg` to the command line at `*len`, quoting it when it contains spaces or quotes.
static int append_arg(wchar_t **buf, size_t *len, size_t *cap, const wchar_t *arg) {
    size_t alen = wcslen(arg);
    size_t sep = (*len > 0u) ? 1u : 0u;
    size_t need = *len + sep + alen * 2u + 8u;
    if (need > *cap) {
        size_t ncap = need * 2u;
        wchar_t *nb = (wchar_t *)realloc(*buf, ncap * sizeof(wchar_t));
        if (nb == NULL) {
            return 0;
        }
        *buf = nb;
        *cap = ncap;
    }
    wchar_t *p = *buf + *len;
    if (sep != 0u) {
        *p++ = L' ';
    }
    int quote = (alen == 0);
    for (size_t i = 0; i < alen; i++) {
        if (arg[i] == L' ' || arg[i] == L'\t' || arg[i] == L'"') {
            quote = 1;
            break;
        }
    }
    if (!quote) {
        memcpy(p, arg, alen * sizeof(wchar_t));
        p += alen;
        *p = L'\0';
        *len = (size_t)(p - *buf);
        return 1;
    }
    *p++ = L'"';
    size_t bs = 0;
    for (size_t i = 0; i < alen; i++) {
        wchar_t c = arg[i];
        if (c == L'\\') {
            bs++;
            continue;
        }
        if (c == L'"') {
            for (size_t k = 0; k < bs * 2u + 1u; k++) {
                *p++ = L'\\';
            }
            bs = 0;
            *p++ = L'"';
            continue;
        }
        while (bs > 0) {
            *p++ = L'\\';
            bs--;
        }
        *p++ = c;
    }
    while (bs > 0) {
        *p++ = L'\\';
        bs--;
    }
    *p++ = L'"';
    *p = L'\0';
    *len = (size_t)(p - *buf);
    return 1;
}

static void to_forward_slashes(wchar_t *s) {
    for (; *s != L'\0'; s++) {
        if (*s == L'\\') {
            *s = L'/';
        }
    }
}

int wmain(int argc, wchar_t **argv) {
    wchar_t exe[MAX_PATH * 4];
    wchar_t dir[MAX_PATH * 4];
    wchar_t clang[MAX_PATH * 4];
    wchar_t sysroot[MAX_PATH * 4];
    wchar_t lld[MAX_PATH * 4];
    wchar_t flag[MAX_PATH * 8];
    wchar_t *cmd = NULL;
    size_t len = 0;
    size_t cap = 0;
    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    DWORD code = 0;
    DWORD n = GetModuleFileNameW(NULL, exe, (DWORD)(sizeof(exe) / sizeof(exe[0])));
    if (n == 0 || n >= (DWORD)(sizeof(exe) / sizeof(exe[0]))) {
        fwprintf(stderr, L"wrapper: cannot resolve own path\n");
        return 125;
    }
    wcscpy(dir, exe);
    wchar_t *slash = wcsrchr(dir, L'\\');
    if (slash != NULL) {
        *slash = L'\0';
    } else {
        wcscpy(dir, L".");
    }
    if (!env_or(L"LINUX_CLANG", clang, sizeof(clang) / sizeof(clang[0]), L"C:\\Program Files\\LLVM\\bin\\clang.exe")) {
        fwprintf(stderr, L"wrapper: LINUX_CLANG too long\n");
        return 125;
    }
    wchar_t default_sysroot[MAX_PATH * 4];
    _snwprintf(default_sysroot, sizeof(default_sysroot) / sizeof(default_sysroot[0]) - 1u, L"%ls\\sysroot", dir);
    if (!env_or(L"LINUX_SYSROOT", sysroot, sizeof(sysroot) / sizeof(sysroot[0]), default_sysroot)) {
        fwprintf(stderr, L"wrapper: LINUX_SYSROOT too long\n");
        return 125;
    }
    // ld.lld sits next to the real clang.
    wcscpy(lld, clang);
    wchar_t *clang_slash = wcsrchr(lld, L'\\');
    if (clang_slash != NULL) {
        *(clang_slash + 1) = L'\0';
    } else {
        lld[0] = L'\0';
    }
    wcscat(lld, L"ld.lld.exe");

    wchar_t clang_fwd[MAX_PATH * 4];
    wchar_t sysroot_fwd[MAX_PATH * 4];
    wchar_t lld_fwd[MAX_PATH * 4];
    wcscpy(clang_fwd, clang);
    wcscpy(sysroot_fwd, sysroot);
    wcscpy(lld_fwd, lld);
    to_forward_slashes(sysroot_fwd);
    to_forward_slashes(lld_fwd);

    if (!append_arg(&cmd, &len, &cap, clang_fwd)) {
        return 125;
    }
    if (!append_arg(&cmd, &len, &cap, L"--target=x86_64-unknown-linux-gnu")) {
        return 125;
    }
    _snwprintf(flag, sizeof(flag) / sizeof(flag[0]) - 1u, L"--sysroot=%ls", sysroot_fwd);
    if (!append_arg(&cmd, &len, &cap, flag)) {
        return 125;
    }
    _snwprintf(flag, sizeof(flag) / sizeof(flag[0]) - 1u, L"-B%ls/usr/lib/gcc/x86_64-linux-gnu/11", sysroot_fwd);
    if (!append_arg(&cmd, &len, &cap, flag)) {
        return 125;
    }
    if (!append_arg(&cmd, &len, &cap, L"-fuse-ld=lld")) {
        return 125;
    }
    _snwprintf(flag, sizeof(flag) / sizeof(flag[0]) - 1u, L"--ld-path=%ls", lld_fwd);
    if (!append_arg(&cmd, &len, &cap, flag)) {
        return 125;
    }
    if (!append_arg(&cmd, &len, &cap, L"-Wl,--allow-shlib-undefined")) {
        return 125;
    }
    for (int i = 1; i < argc; i++) {
        if (!append_arg(&cmd, &len, &cap, argv[i])) {
            return 125;
        }
    }

    ZeroMemory(&si, sizeof(si));
    si.cb = sizeof(si);
    ZeroMemory(&pi, sizeof(pi));
    if (!CreateProcessW(NULL, cmd, NULL, NULL, TRUE, 0, NULL, NULL, &si, &pi)) {
        fwprintf(stderr, L"wrapper: cannot start %ls (error %lu)\n", clang_fwd, GetLastError());
        free(cmd);
        return 125;
    }
    WaitForSingleObject(pi.hProcess, INFINITE);
    GetExitCodeProcess(pi.hProcess, &code);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    free(cmd);
    return (int)code;
}
