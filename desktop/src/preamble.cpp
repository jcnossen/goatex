#include "preamble.h"
#include <wx/wfstream.h>
#include <wx/zstream.h>
#include <wx/utils.h>
#include <algorithm>
#include <cctype>
#include <chrono>
#include <cstring>
#include <fstream>
#include <sstream>
#include <map>
#include <mutex>
#include <thread>
#include <set>
#include <system_error>
#include <vector>

namespace mcp { std::string sha1(const std::string& data); }  // (mcp.cpp)
using mcp::sha1;

namespace preamble {
namespace {
const char* header = "goatex-preamble 1";

// The offset of the first `what` at or after `from` that is not in a comment.
size_t uncommented(const std::string& text, const std::string& what, size_t from) {
    for (size_t at = text.find(what, from); at != std::string::npos; at = text.find(what, at + 1)) {
        size_t line = text.rfind('\n', at);
        line = line == std::string::npos ? 0 : line + 1;
        bool comment = false;
        for (size_t i = line; i < at; ++i) {
            if (text[i] == '\\') { ++i; continue; }
            if (text[i] == '%') { comment = true; break; }
        }
        if (!comment) return at;
    }
    return std::string::npos;
}
std::string digest(const std::string& preamble, const std::string& stamp) { return sha1(stamp + "\n" + preamble); }
std::string generic(const fs::path& p) { return p.generic_u8string(); }
fs::path resolved(const fs::path& p) {
    std::error_code ec;
    auto c = fs::weakly_canonical(p, ec);
    return ec ? p.lexically_normal() : c;
}
// A path as compared: on Windows names ignore case (TeX's recorder file says
// "c:/Users/..." where the app has "C:\Users\...").
std::string keyOf(const fs::path& p) {
    auto s = generic(p);
#ifdef _WIN32
    for (auto& c : s) c = char(std::tolower(static_cast<unsigned char>(c)));
#endif
    return s;
}
bool same(const fs::path& a, const fs::path& b) { return keyOf(a) == keyOf(b); }
// p's path below base, if p lies in base.
std::optional<std::string> below(const fs::path& base, const fs::path& p) {
    auto b = keyOf(base), k = keyOf(p);
    if (!b.empty() && b.back() != '/') b += '/';
    if (k.size() <= b.size() || k.compare(0, b.size(), b) != 0) return std::nullopt;
    return generic(p).substr(b.size());
}
void inflate(const fs::path& format) {
    auto plain = fs::path(format).concat(".plain");
    {
        wxFileInputStream file(wxString::FromUTF8(format.u8string()));
        if (!file.IsOk()) return;
        unsigned char magic[2] = {};
        if (file.Read(magic, 2).LastRead() != 2 || magic[0] != 0x1f || magic[1] != 0x8b) return;
        file.SeekI(0);
        wxZlibInputStream zip(file, wxZLIB_GZIP);
        wxFileOutputStream out(wxString::FromUTF8(plain.u8string()));
        if (!out.IsOk()) return;
        zip.Read(out);
        if (zip.GetLastError() != wxSTREAM_EOF || !out.Close()) { std::error_code ec; fs::remove(plain, ec); return; }
    }
    std::error_code ec;
    fs::rename(plain, format, ec);
    if (ec) fs::remove(plain, ec);
}
std::string hashOf(const fs::path& p) {
    std::error_code ec;
    if (!fs::is_regular_file(p, ec)) return {};
    return sha1(bytes(p));
}
}

std::optional<size_t> documentStart(const std::string& text) {
    size_t cls = uncommented(text, "\\documentclass", 0);
    if (cls == std::string::npos) return std::nullopt;
    // Only comments and these before \documentclass: they run again, harmlessly,
    // when a pass loads the format.
    std::istringstream before(text.substr(0, cls));
    std::string line;
    while (std::getline(before, line)) {
        size_t i = line.find_first_not_of(" \t\r");
        if (i == std::string::npos || line[i] == '%') continue;
        bool fine = false;
        for (const char* ok : {"\\RequirePackage", "\\PassOptionsToPackage", "\\PassOptionsToClass", "\\pdfoutput"})
            if (line.compare(i, strlen(ok), ok) == 0) fine = true;
        if (!fine) return std::nullopt;
    }
    size_t begin = uncommented(text, "\\begin{document}", cls);
    if (begin == std::string::npos) return std::nullopt;
    if (text.substr(0, begin).find("\\DocumentMetadata") != std::string::npos) return std::nullopt;
    return begin;
}

bool plainName(const std::string& name) {
    if (name.empty()) return false;
    for (unsigned char c : name)
        if (!(std::isalnum(c) || c == '.' || c == '-' || c == '_')) return false;
    return true;
}

std::string driver(const std::string& entryName) {
    // \document runs inside \begin's group: leave every group, so \dump may run.
    // The loaded format's \documentclass reads up to each \begin and goes on
    // until the one for document, which it then runs.
    return "\\makeatletter"
           "\\global\\let\\gtx@document\\document"
           "\\gdef\\gtx@close{\\ifnum\\currentgrouplevel>0 \\endgroup\\expandafter\\gtx@close\\fi}"
           "\\gdef\\gtx@d{document}\\gdef\\gtx@go{\\begin{document}}"
           "\\long\\gdef\\gtx@skip#1\\begin#2{\\def\\gtx@a{#2}\\ifx\\gtx@a\\gtx@d\\expandafter\\gtx@go\\else\\expandafter\\gtx@skip\\fi}"
           "\\gdef\\document{\\gtx@close\\global\\let\\document\\gtx@document\\global\\let\\documentclass\\gtx@skip\\pdfprimitive\\dump}"
           "\\makeatother\\input{" + entryName + "}";
}

std::vector<wxString> dumpArguments(const std::string& entryName, const fs::path& out) {
    auto stem = fs::u8path(entryName).stem().u8string();
    return {"-ini", "-jobname=" + wxString::FromUTF8(stem), "-recorder", "-progname=pdflatex", "-no-shell-escape",
            "-interaction=batchmode", "-halt-on-error", "-output-directory=" + wxString::FromUTF8(out.u8string()),
            "&pdflatex", wxString::FromUTF8(driver(entryName))};
}

// A file's SHA-1, worked out once for each path, size and time: in this process, and
// across starts in the cache's "identities" (the engine and base format are 30 MB).
static std::mutex identities;   // (warm() works them out on a thread of its own)
static std::string identity(const fs::path& p, const fs::path& file) {
    std::lock_guard<std::mutex> hold(identities);
    std::error_code ec;
    const auto size = fs::file_size(p, ec);
    if (ec) return "missing";
    const auto time = fs::last_write_time(p, ec).time_since_epoch().count();
    std::ostringstream key;
    key << size << ' ' << time << ' ' << keyOf(p);
    static std::map<std::string, std::string> known;
    static bool loaded = false;
    if (!loaded) {
        loaded = true;
        std::ifstream in(file, std::ios::binary);
        for (std::string line; std::getline(in, line);)
            if (line.size() > 41 && line[40] == ' ') known[line.substr(41)] = line.substr(0, 40);
    }
    auto it = known.find(key.str());
    if (it != known.end()) return it->second;
    auto hash = sha1(bytes(p));
    known[key.str()] = hash;
    fs::create_directories(file.parent_path(), ec);
    std::ofstream(file, std::ios::binary | std::ios::app) << hash << ' ' << key.str() << '\n';
    return hash;
}

std::string stamp(const fs::path& engine, const fs::path& baseFormat, const fs::path& entry) {
    // By content, not by time: the installer keeps files' times only to two seconds
    // (in local time), and a format built for the staged app must hold when installed.
    std::ostringstream out;
    out << "goatex-format 3\n";
    const auto file = cacheRoot() / "identities";
    for (const auto& p : {engine, baseFormat}) out << p.filename().u8string() << ' ' << identity(p, file) << '\n';
    out << entry.filename().u8string();
    return out.str();
}

void warm(const fs::path& engine, const fs::path& baseFormat) {
    std::thread([engine, baseFormat, file = cacheRoot() / "identities"] {
        for (const auto& p : {engine, baseFormat}) identity(p, file);
    }).detach();
}

std::string slot(const std::string& preamble, const std::string& stamp) { return digest(preamble, stamp); }

fs::path cacheRoot() {
    wxString v;
    if (wxGetEnv("GOATEX_PREAMBLE_CACHE", &v) && !v.empty()) return fs::u8path(v.ToStdString(wxConvUTF8));
#ifdef _WIN32
    if (wxGetEnv("LOCALAPPDATA", &v) && !v.empty()) return fs::u8path(v.ToStdString(wxConvUTF8)) / "GOATeX" / "preamble";
#endif
    if (wxGetEnv("XDG_CACHE_HOME", &v) && !v.empty()) return fs::u8path(v.ToStdString(wxConvUTF8)) / "goatex" / "preamble";
    if (wxGetEnv("HOME", &v) && !v.empty()) return fs::u8path(v.ToStdString(wxConvUTF8)) / ".cache" / "goatex" / "preamble";
    return fs::temp_directory_path() / "goatex-preamble";
}

bool ready(const fs::path& dir, const fs::path& root, const std::string& preamble, const std::string& stamp) {
    std::ifstream in(dir / "key", std::ios::binary);
    std::string line;
    if (!std::getline(in, line) || line != header) return false;
    if (!std::getline(in, line) || line != digest(preamble, stamp)) return false;
    while (std::getline(in, line)) {
        auto space = line.find(' ');
        if (space == std::string::npos) return false;
        auto path = fs::u8path(line.substr(space + 1));
        if (hashOf(path.is_absolute() ? path : root / path) != line.substr(0, space)) return false;
    }
    return true;
}

bool rejected(const fs::path& dir, const std::string& preamble, const std::string& stamp) {
    std::ifstream in(dir / "rejected", std::ios::binary);
    std::string line;
    return std::getline(in, line) && line == digest(preamble, stamp);
}

void reject(const fs::path& dir, const std::string& preamble, const std::string& stamp) {
    clear(dir);
    std::error_code ec;
    fs::create_directories(dir, ec);
    std::ofstream(dir / "rejected", std::ios::binary) << digest(preamble, stamp) << '\n';
}

void clear(const fs::path& dir) {
    std::error_code ec;
    fs::remove(dir / "key", ec);
}

bool record(const fs::path& dir, const fs::path& root, const fs::path& runtime, const std::string& stem,
            const fs::path& entry, const std::string& preamble, const std::string& stamp) {
    std::ifstream fls(dir / (stem + ".fls"), std::ios::binary);
    if (!fls) return false;
    const auto base = resolved(root), tree = resolved(runtime), mainFile = resolved(root / entry.filename());
    fs::path pwd = root;
    std::vector<std::pair<std::string, std::string>> inputs;
    std::set<std::string> seen;
    std::string line;
    while (std::getline(fls, line)) {
        if (!line.empty() && line.back() == '\r') line.pop_back();
        auto space = line.find(' ');
        if (space == std::string::npos) continue;
        auto kind = line.substr(0, space);
        auto path = fs::u8path(line.substr(space + 1));
        if (kind == "PWD") { pwd = path; continue; }
        auto full = resolved(path.is_absolute() ? path : pwd / path);
        if (kind == "OUTPUT") {
            auto name = full.filename().u8string();
            if (same(full.parent_path(), resolved(dir)) &&
                (name == stem + ".fmt" || name == stem + ".log" || name == stem + ".fls" ||
                 name == stem + ".pdf")) continue;   // (the engine's own output, opened early by beamer)
            return false;
        }
        if (kind != "INPUT" || below(tree, full) || same(full, mainFile) || !seen.insert(keyOf(full)).second) continue;
        auto hash = hashOf(full);
        if (hash.empty()) return false;
        auto inside = below(base, full);
        inputs.emplace_back(hash, inside ? *inside : generic(full));
    }
    // TeX writes formats compressed and reads them either way. Loading one that
    // is not compressed saves about a hundred milliseconds a pass.
    inflate(dir / (stem + ".fmt"));
    std::ofstream out(dir / "key", std::ios::binary);
    out << header << '\n' << digest(preamble, stamp) << '\n';
    for (const auto& [hash, path] : inputs) out << hash << ' ' << path << '\n';
    return bool(out);
}

bool install(const fs::path& built, const fs::path& slotDir) {
    std::error_code ec;
    if (fs::exists(slotDir, ec)) {
        // (a pass may be loading the old format: then it stays, and this build goes)
        auto old = fs::path(slotDir).concat(".old-" + std::to_string(wxGetProcessId()));
        fs::rename(slotDir, old, ec);
        if (ec) { fs::remove_all(built, ec); return false; }
        fs::remove_all(old, ec);
    }
    fs::rename(built, slotDir, ec);
    if (ec) { fs::remove_all(built, ec); return false; }
    // The cache keeps its newest slots (a format is about 19 MB): one per preamble
    // edit would add up. Builds and leftovers of an hour ago go too.
    const auto root = slotDir.parent_path();
    if (!same(root, cacheRoot())) return true;
    const size_t keep = 12;
    std::vector<std::pair<fs::file_time_type, fs::path>> slots;
    const auto hourAgo = fs::file_time_type::clock::now() - std::chrono::hours(1);
    for (auto it = fs::directory_iterator(root, ec); !ec && it != fs::directory_iterator(); it.increment(ec)) {
        if (!it->is_directory(ec)) continue;
        auto name = it->path().filename().u8string();
        auto time = fs::last_write_time(it->path() / "key", ec);
        if (ec) time = fs::last_write_time(it->path(), ec);
        if (name.size() == 40 && name.find('.') == std::string::npos) slots.emplace_back(time, it->path());
        else if (time < hourAgo) fs::remove_all(it->path(), ec);
        ec.clear();
    }
    std::sort(slots.begin(), slots.end(), [](auto& a, auto& b) { return a.first > b.first; });
    for (size_t i = keep; i < slots.size(); ++i) fs::remove_all(slots[i].second, ec);
    return true;
}

void touch(const fs::path& slotDir) {
    std::error_code ec;
    fs::last_write_time(slotDir / "key", fs::file_time_type::clock::now(), ec);
}

int buildShipped(const fs::path& bin) {
    const auto engine = bin / (std::string("goatex-engine") +
#ifdef _WIN32
                               ".exe"
#else
                               ""
#endif
                               );
    const auto runtime = bin / "runtime", shipped = bin / "preamble", work = shipped / ".work";
    std::error_code ec;
    fs::remove_all(shipped, ec);
    fs::create_directories(work, ec);
    std::ofstream report(shipped / "built.txt", std::ios::binary);
    int failed = 0;
    for (const char* group : {"templates", "examples"}) {
        std::error_code walk;   // (the walk's own: the steps below set ec)
        for (auto it = fs::directory_iterator(bin / group, walk); !walk && it != fs::directory_iterator(); it.increment(walk)) {
            if (!it->is_directory() || !fs::is_regular_file(it->path() / "main.tex")) continue;
            const auto name = it->path().filename().u8string();
            // The project as a new paper from it has it: a starter's .tex and .bib
            // files (as the New paper dialog copies them), an example as it is.
            const auto root = work / (std::string(group) + "-" + name), out = work / (std::string(group) + "-" + name + ".fmt");
            fs::create_directories(root, ec);
            fs::create_directories(out, ec);
            for (auto& f : fs::directory_iterator(it->path())) {
                auto ext = f.path().extension();
                if (f.is_regular_file() && (std::string(group) == "examples" || ext == ".tex" || ext == ".bib"))
                    fs::copy_file(f.path(), root / f.path().filename(), fs::copy_options::overwrite_existing, ec);
            }
            const auto text = bytes(root / "main.tex");
            const auto start = documentStart(text);
            const auto st = stamp(engine, runtime / "pdflatex.fmt", "main.tex");
            if (!start) { report << group << '/' << name << " skipped: no preamble to dump\n"; continue; }
            const auto pre = text.substr(0, *start);
            // (as Frame::texEnvironment sets them, and as buildPreamble runs it)
            wxExecuteEnv env;
            wxGetEnvMap(&env.env);
            env.cwd = wxString::FromUTF8(root.u8string());
            auto& vars = env.env;
            vars["TEXFORMATS"] = wxString::FromUTF8(runtime.u8string());
            vars["TEXMFCNF"] = wxString::FromUTF8(runtime.u8string());
            if (!vars.count("GOATEX_TEXMF")) vars["GOATEX_TEXMF"] = wxString::FromUTF8((runtime / "texmf").u8string());
            vars["shell_escape"] = "f";
            vars["openout_any"] = "p";
            vars["GTX_SERVE"] = wxString::FromUTF8(out.u8string());
            vars["GTX_DL"] = "1";
            std::vector<wxString> args = {wxString::FromUTF8(engine.u8string())};
            for (auto& a : dumpArguments("main.tex", out)) args.push_back(a);
            std::vector<const wchar_t*> argv;
            for (auto& a : args) argv.push_back(a.wc_str());
            argv.push_back(nullptr);
            auto started = std::chrono::steady_clock::now();
            long code = wxExecute(argv.data(), wxEXEC_SYNC | wxEXEC_HIDE_CONSOLE, nullptr, &env);
            auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - started).count();
            const auto target = shipped / slot(pre, st);
            if (code != 0 || !fs::is_regular_file(out / "main.fmt") ||
                !record(out, root, runtime, "main", "main.tex", pre, st) || !install(out, target)) {
                ++failed;
                report << group << '/' << name << " failed (exit " << code << ")\n";
                continue;
            }
            report << group << '/' << name << ' ' << target.filename().u8string() << ' ' << ms << " ms\n";
            report.flush();
        }
    }
    fs::remove_all(work, ec);
    return failed;
}
}
