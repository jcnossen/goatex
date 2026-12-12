#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#endif
#include "launch.h"
#include <system_error>
#include <vector>

static bool hasMainDocument(const fs::path& dir) {
    std::error_code ec;
    int seen = 0;
    for (fs::directory_iterator it(dir, ec), end; !ec && it != end && seen < 400; it.increment(ec), ++seen) {
        std::error_code e;
        if (!isTex(it->path()) || !it->is_regular_file(e) || it->file_size(e) > 4 * 1024 * 1024) continue;
        try {
            if (bytes(it->path()).find("\\documentclass") != std::string::npos) return true;
        } catch (const std::exception&) {}
    }
    return false;
}

Launch launchTarget(const fs::path& file) {
    auto full = fs::absolute(file).lexically_normal();
    Launch l{full.parent_path(), full.filename()};
    if (hasMainDocument(l.folder)) return l;
    std::error_code ec;
    for (auto p = l.folder;; p = p.parent_path()) {
        if (fs::exists(p / ".git", ec)) { l.folder = p; l.file = full.lexically_relative(p); break; }
        if (p == p.parent_path()) break;
    }
    return l;
}

bool largeFolder(const fs::path& folder) {
    std::error_code ec;
    if (fs::exists(folder / ".git", ec)) return false;   // (Git lists only the files it tracks or would)
    size_t files = 0;
    uintmax_t size = 0;
    for (fs::recursive_directory_iterator it(folder, fs::directory_options::skip_permission_denied, ec), end;
         !ec && it != end; it.increment(ec)) {
        std::error_code e;
        if (it->is_symlink(e)) { it.disable_recursion_pending(); continue; }
        if (!it->is_regular_file(e)) continue;
        size += it->file_size(e);
        if (++files > 5000 || size > (uintmax_t(1) << 30)) return true;
    }
    return false;
}

#ifdef _WIN32
static const wchar_t* const marker = L"GOATeX.Desktop";
static const ULONG_PTR handOffKind = 0x474f4154;   // 'GOAT'

bool handOff(const fs::path& file) {
    std::vector<HWND> frames;
    EnumWindows([](HWND h, LPARAM list) -> BOOL {
        if (GetPropW(h, marker)) reinterpret_cast<std::vector<HWND>*>(list)->push_back(h);
        return TRUE;
    }, reinterpret_cast<LPARAM>(&frames));
    auto path = fs::absolute(file).lexically_normal().wstring();
    COPYDATASTRUCT data{handOffKind, DWORD((path.size() + 1) * sizeof(wchar_t)), const_cast<wchar_t*>(path.c_str())};
    for (auto h : frames) {
        DWORD pid = 0;
        GetWindowThreadProcessId(h, &pid);
        AllowSetForegroundWindow(pid);   // (Explorer let us come to the front: pass that on)
        DWORD_PTR answer = 0;
        if (SendMessageTimeoutW(h, WM_COPYDATA, 0, reinterpret_cast<LPARAM>(&data), SMTO_ABORTIFHUNG, 5000, &answer) && answer == 1)
            return true;
    }
    return false;
}

void acceptHandOffs(void* hwnd) { SetPropW(static_cast<HWND>(hwnd), marker, reinterpret_cast<HANDLE>(1)); }

std::optional<fs::path> handOffMessage(unsigned message, long long lParam) {
    if (message != WM_COPYDATA || !lParam) return {};
    auto data = reinterpret_cast<const COPYDATASTRUCT*>(lParam);
    if (data->dwData != handOffKind || data->cbData < sizeof(wchar_t) || !data->lpData) return {};
    std::wstring path(static_cast<const wchar_t*>(data->lpData), data->cbData / sizeof(wchar_t));
    while (!path.empty() && path.back() == L'\0') path.pop_back();
    if (path.empty()) return {};
    return fs::path(path);
}
#else
bool handOff(const fs::path&) { return false; }
void acceptHandOffs(void*) {}
std::optional<fs::path> handOffMessage(unsigned, long long) { return {}; }
#endif
