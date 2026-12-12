#include "preamble.h"
#include <wx/wfstream.h>
#include <wx/zstream.h>
#include <cctype>
#include <cstring>
#include <fstream>
#include <sstream>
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

std::string stamp(const fs::path& engine, const fs::path& baseFormat, const fs::path& entry) {
    std::ostringstream out;
    for (const auto& p : {engine, baseFormat}) {
        std::error_code ec;
        auto size = fs::file_size(p, ec);
        auto time = fs::last_write_time(p, ec).time_since_epoch().count();
        out << generic(p) << ' ' << size << ' ' << time << '\n';
    }
    out << generic(entry);
    return out.str();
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
    if (!fls) { reject(dir, preamble, stamp); return false; }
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
                (name == stem + ".fmt" || name == stem + ".log" || name == stem + ".fls")) continue;
            reject(dir, preamble, stamp);
            return false;
        }
        if (kind != "INPUT" || below(tree, full) || same(full, mainFile) || !seen.insert(keyOf(full)).second) continue;
        auto hash = hashOf(full);
        if (hash.empty()) { reject(dir, preamble, stamp); return false; }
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
}
