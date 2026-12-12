// (winsock2.h before anything that includes windows.h)
#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <bcrypt.h>
using Socket = SOCKET;
static const Socket noSocket = INVALID_SOCKET;
static void closeSocket(Socket s) { closesocket(s); }
#else
#include <arpa/inet.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>
#include <csignal>
using Socket = int;
static const Socket noSocket = -1;
static void closeSocket(Socket s) { ::close(s); }
#endif
#include "mcp.h"
#include <wx/event.h>
#include <cctype>
#include <cerrno>
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <future>
#include <mutex>
#include <sstream>
#include <thread>


namespace mcp {
namespace {

const char* const protocols[] = {"2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"};

const char* const instructions =
    "GOATeX desktop is a LaTeX editor the user has open on this computer: they watch your changes appear in it "
    "as you make them. One project (a folder, usually a git repository) is open; paths are relative to it. "
    "When the user says 'this', 'here', 'the selection' or 'what I selected', call get_selection: it gives the "
    "open file, the caret, the selected LaTeX and its paragraph, and whether the user selected on the typeset "
    "page or in the source. Change the selection with replace_selection, add text with insert_at_caret, and "
    "change other places with edit_file (exact text replacement; read_file first). Edits work on the text as "
    "the editor has it, unsaved typing included; each one is a single Ctrl+Z step for the user, and the app "
    "saves and typesets on its own. To show the user a place, use select. After editing, call build_status "
    "with wait to see TeX's errors and warnings, and page_image to see a page. Review comments: list_comments, "
    "add_comment, resolve_comment. Commit and push only when the user asks for it.";

// Tool definitions, in the web connector's shape where the tools overlap.
const char* const toolJson = R"JSON([
{"name":"get_selection","title":"Current selection",
 "description":"What the user has selected or where the caret is in GOATeX now: the open file, the view (LaTeX, Document or Split), whether the selection was made on the typeset page or in the LaTeX source, the caret's line and column, the selected LaTeX with its range, the paragraph around it, the page it is on, and the file's version (for base_version). Call this when the user says 'this', 'here', 'the selection' or 'what I selected'.",
 "inputSchema":{"type":"object","properties":{},"required":[],"additionalProperties":false},
 "annotations":{"readOnlyHint":true,"idempotentHint":true}},
{"name":"replace_selection","title":"Replace selection",
 "description":"Replace the user's current selection with new LaTeX, in the editor as one undo step (Ctrl+Z restores it), and select the new text. Pass selected_text (the text get_selection returned) so a selection the user changed meanwhile is not overwritten, and base_version to refuse if the file was edited since.",
 "inputSchema":{"type":"object","properties":{
   "text":{"type":"string","description":"The new LaTeX for the selection"},
   "selected_text":{"type":"string","description":"The selected text as get_selection returned it"},
   "base_version":{"type":"string","description":"The version get_selection or read_file returned"}},
  "required":["text"],"additionalProperties":false},
 "annotations":{"destructiveHint":true}},
{"name":"insert_at_caret","title":"Insert at caret",
 "description":"Insert LaTeX at the caret in the open file, as one undo step. A selection is not replaced (use replace_selection for that): the text goes where the caret is, and the caret ends after it.",
 "inputSchema":{"type":"object","properties":{
   "text":{"type":"string","description":"The LaTeX to insert"},
   "base_version":{"type":"string","description":"The version get_selection or read_file returned"}},
  "required":["text"],"additionalProperties":false},
 "annotations":{"destructiveHint":false}},
{"name":"select","title":"Select or go to",
 "description":"Move the caret or the selection in GOATeX and scroll there, on the page and in the source, to show the user a place. Give text (an exact piece of the file; occurrence picks one when it occurs more than once) or a line (with column, end_line and end_column for a range). path opens another file of the project. Changes nothing in the text.",
 "inputSchema":{"type":"object","properties":{
   "path":{"type":"string","description":"A file of the project (default: the open file)"},
   "text":{"type":"string","description":"Exact text to select"},
   "occurrence":{"type":"integer","minimum":1,"description":"Which occurrence of text, from 1 (default 1)"},
   "line":{"type":"integer","minimum":1,"description":"1-based line"},
   "column":{"type":"integer","minimum":0,"description":"0-based column in characters"},
   "end_line":{"type":"integer","minimum":1},
   "end_column":{"type":"integer","minimum":0}},
  "required":[],"additionalProperties":false},
 "annotations":{"readOnlyHint":true,"idempotentHint":true}},
{"name":"build_status","title":"Build status",
 "description":"The state of the typeset preview: whether its pages are up to date with the text, still being typeset, or failed, the number of pages, and the errors (file, line, message, TeX's context) and warnings of the last TeX run. With wait, first waits (up to 2 minutes) until typesetting of the latest edits has finished.",
 "inputSchema":{"type":"object","properties":{
   "wait":{"type":"boolean","description":"Wait until the pages are typeset"}},
  "required":[],"additionalProperties":false},
 "annotations":{"readOnlyHint":true,"idempotentHint":true}},
{"name":"list_files","title":"List files",
 "description":"The files of the open project, its main .tex files (those with \\documentclass), the document being typeset, and the file open in the editor.",
 "inputSchema":{"type":"object","properties":{},"required":[],"additionalProperties":false},
 "annotations":{"readOnlyHint":true,"idempotentHint":true}},
{"name":"read_file","title":"Read file",
 "description":"A text file of the project, as the editor has it (unsaved edits included). Lines start_line..end_line (1-based, inclusive) when given; long files are cut off (the answer says where). The version it returns can be passed to write_file and the other edits.",
 "inputSchema":{"type":"object","properties":{
   "path":{"type":"string","description":"A path inside the project, e.g. main.tex or sections/intro.tex"},
   "start_line":{"type":"integer","minimum":1},"end_line":{"type":"integer","minimum":1}},
  "required":["path"],"additionalProperties":false},
 "annotations":{"readOnlyHint":true,"idempotentHint":true}},
{"name":"edit_file","title":"Edit file",
 "description":"Replace an exact piece of text in a file by another (old_text must occur exactly once, unless replace_all). The safe way to change part of a file. The file opens in the editor and the change is one undo step there.",
 "inputSchema":{"type":"object","properties":{
   "path":{"type":"string","description":"A path inside the project"},
   "old_text":{"type":"string","description":"Text now in the file"},
   "new_text":{"type":"string"},
   "replace_all":{"type":"boolean","default":false},
   "base_version":{"type":"string","description":"Refuse if the file changed since this version"}},
  "required":["path","old_text","new_text"],"additionalProperties":false},
 "annotations":{"destructiveHint":true}},
{"name":"write_file","title":"Write file",
 "description":"Create a text file or replace its whole content. With base_version (from read_file) only if the file was not changed meanwhile (e.g. by the user typing). Prefer edit_file for changes. An existing file is changed in the editor, as one undo step.",
 "inputSchema":{"type":"object","properties":{
   "path":{"type":"string","description":"A path inside the project"},
   "content":{"type":"string"},
   "base_version":{"type":"string","description":"The version read_file returned"}},
  "required":["path","content"],"additionalProperties":false},
 "annotations":{"destructiveHint":true,"idempotentHint":true}},
{"name":"search","title":"Search",
 "description":"Search the text files of the project (as the editor has them) for a regular expression (ECMAScript syntax); answers path:line: text, at most 200 matches.",
 "inputSchema":{"type":"object","properties":{
   "pattern":{"type":"string"},"ignore_case":{"type":"boolean","default":false}},
  "required":["pattern"],"additionalProperties":false},
 "annotations":{"readOnlyHint":true,"idempotentHint":true}},
{"name":"page_image","title":"Page image",
 "description":"A typeset page as GOATeX shows it now, as a PNG, with the user's selection highlighted. page counts from 1 (default: the page with the caret). With wait, first waits until the latest edits are typeset.",
 "inputSchema":{"type":"object","properties":{
   "page":{"type":"integer","minimum":1},
   "width":{"type":"integer","minimum":200,"maximum":2400,"description":"Width in pixels (default 1100)"},
   "wait":{"type":"boolean","description":"Wait until the pages are typeset"}},
  "required":[],"additionalProperties":false},
 "annotations":{"readOnlyHint":true,"idempotentHint":true}},
{"name":"list_comments","title":"List comments",
 "description":"Review comments of the project (.goatex/comments.json): by default all open threads with their replies, anchor lines and the quoted and current text. Filter by status (open, resolved or all), file path and line range.",
 "inputSchema":{"type":"object","properties":{
   "status":{"type":"string","description":"open (default), resolved or all"},
   "path":{"type":"string"},
   "start_line":{"type":"integer","minimum":1},"end_line":{"type":"integer","minimum":1}},
  "required":[],"additionalProperties":false},
 "annotations":{"readOnlyHint":true,"idempotentHint":true}},
{"name":"add_comment","title":"Add comment",
 "description":"Add a review comment, or reply to a thread with parent_id. Anchor a new comment to quote (exact text in path; start_line picks among several), to start_line..end_line of path, or, without path, to the user's current selection. It shows in GOATeX's comment pane and on the page.",
 "inputSchema":{"type":"object","properties":{
   "text":{"type":"string","description":"Comment or reply text"},
   "path":{"type":"string"},
   "quote":{"type":"string","description":"Exact text to anchor to"},
   "start_line":{"type":"integer","minimum":1},"end_line":{"type":"integer","minimum":1},
   "parent_id":{"type":"string","description":"ID of the thread to reply to"},
   "user":{"type":"string","description":"Author display name (default: assistant)"}},
  "required":["text"],"additionalProperties":false},
 "annotations":{"destructiveHint":false}},
{"name":"resolve_comment","title":"Resolve comment",
 "description":"Mark a comment thread as resolved (or reopen it with resolved=false).",
 "inputSchema":{"type":"object","properties":{
   "comment_id":{"type":"string"},"resolved":{"type":"boolean","description":"true to resolve (default), false to reopen"}},
  "required":["comment_id"],"additionalProperties":false},
 "annotations":{"idempotentHint":true}},
{"name":"git_status","title":"Git status",
 "description":"Branch, changed files, commits not pushed yet and the last commits of the project.",
 "inputSchema":{"type":"object","properties":{},"required":[],"additionalProperties":false},
 "annotations":{"readOnlyHint":true,"idempotentHint":true}},
{"name":"commit","title":"Commit",
 "description":"Save and commit all changes of the project to the local branch. Only when the user asks for it.",
 "inputSchema":{"type":"object","properties":{"message":{"type":"string"}},"required":["message"],"additionalProperties":false},
 "annotations":{"destructiveHint":false}},
{"name":"push","title":"Push",
 "description":"Push the project's commits to its remote. Only when the user asks for it.",
 "inputSchema":{"type":"object","properties":{},"required":[],"additionalProperties":false},
 "annotations":{"openWorldHint":true}},
{"name":"pull","title":"Pull",
 "description":"Fetch the remote's commits and fast-forward to them (the project reloads in the app). Fails without changing anything when the branches have diverged.",
 "inputSchema":{"type":"object","properties":{},"required":[],"additionalProperties":false},
 "annotations":{"openWorldHint":true}}
])JSON";

const json::Array& tools() {
    static const json::Array list = [] {
        auto v = json::parse(toolJson).asArray();
        for (auto& t : v) {
            auto& o = t.asObject();
            auto& notes = o["annotations"].asObject();
            notes["title"] = o["title"];
            for (const char* k : {"readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"})
                if (!notes.count(k)) notes[k] = false;
        }
        return v;
    }();
    return list;
}

const json::Object* findTool(const std::string& name) {
    for (const auto& t : tools())
        if (t.at("name").asString() == name) return &t.asObject();
    return nullptr;
}

std::string lower(std::string s) {
    for (auto& c : s) c = char(std::tolower(static_cast<unsigned char>(c)));
    return s;
}
std::string trim(const std::string& s) {
    size_t a = s.find_first_not_of(" \t\r\n"), b = s.find_last_not_of(" \t\r\n");
    return a == std::string::npos ? std::string{} : s.substr(a, b - a + 1);
}

// --- randomness and the settings file -------------------------------------------------------------
std::string randomHex(size_t bytes) {
    std::string raw(bytes, '\0');
#ifdef _WIN32
    if (BCryptGenRandom(nullptr, reinterpret_cast<PUCHAR>(&raw[0]), ULONG(bytes), BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0)
        throw std::runtime_error("No system random numbers");
#else
    std::ifstream in("/dev/urandom", std::ios::binary);
    if (!in.read(&raw[0], std::streamsize(bytes))) throw std::runtime_error("No system random numbers");
#endif
    static const char hex[] = "0123456789abcdef";
    std::string out;
    for (unsigned char c : raw) { out.push_back(hex[c >> 4]); out.push_back(hex[c & 15]); }
    return out;
}

void writeOwnerOnly(const fs::path& path, const std::string& data) {
    std::error_code ec;
    fs::create_directories(path.parent_path(), ec);
    auto temp = path; temp += ".tmp";
#ifdef _WIN32
    // %APPDATA% is the user's own profile: other users cannot read it.
    { std::ofstream out(temp, std::ios::binary | std::ios::trunc); out << data; if (!out) throw std::runtime_error("Could not write " + temp.u8string()); }
#else
    fs::permissions(path.parent_path(), fs::perms::owner_all, fs::perm_options::replace, ec);
    int fd = ::open(temp.c_str(), O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
    if (fd < 0) throw std::runtime_error("Could not write " + temp.u8string());
    ::fchmod(fd, 0600);
    size_t done = 0;
    while (done < data.size()) { auto n = ::write(fd, data.data() + done, data.size() - done); if (n <= 0) break; done += size_t(n); }
    ::close(fd);
    if (done != data.size()) throw std::runtime_error("Could not write " + temp.u8string());
#endif
    fs::rename(temp, path, ec);
    if (ec) { fs::remove(path, ec); fs::rename(temp, path, ec); }
    if (ec) throw std::runtime_error("Could not write " + path.u8string());
}

json::Object readObject(const fs::path& path) {
    std::ifstream in(path, std::ios::binary);
    if (!in) return {};
    std::stringstream ss; ss << in.rdbuf();
    try { auto v = json::parse(ss.str()); if (v.isObject()) return v.asObject(); } catch (...) {}
    return {};
}

std::mutex settingsMutex;
void writeSettings(const Settings& s) {
    std::lock_guard<std::mutex> lock(settingsMutex);
    auto o = readObject(settingsFile());
    o["token"] = s.token;
    o["port"] = s.port;
    o["enabled"] = s.enabled;
    o["url"] = s.port ? "http://127.0.0.1:" + std::to_string(s.port) + "/mcp" : std::string();
#ifdef _WIN32
    o["pid"] = int64_t(GetCurrentProcessId());
#else
    o["pid"] = int64_t(::getpid());
#endif
    writeOwnerOnly(settingsFile(), json::serialize(json::Value(o)) + "\n");
}

// --- sockets ---------------------------------------------------------------------------------------
void socketsUp() {
#ifdef _WIN32
    static std::once_flag once;
    std::call_once(once, [] { WSADATA d; WSAStartup(MAKEWORD(2, 2), &d); });
#else
    static std::once_flag once;
    std::call_once(once, [] { std::signal(SIGPIPE, SIG_IGN); });
#endif
}

void receiveTimeout(Socket s, int seconds) {
#ifdef _WIN32
    DWORD ms = DWORD(seconds * 1000);
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char*>(&ms), sizeof ms);
    setsockopt(s, SOL_SOCKET, SO_SNDTIMEO, reinterpret_cast<const char*>(&ms), sizeof ms);
#else
    timeval tv{seconds, 0};
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
    setsockopt(s, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof tv);
#endif
}

bool sendAll(Socket s, const std::string& data) {
    size_t done = 0;
    while (done < data.size()) {
        int n = ::send(s, data.data() + done, int(std::min<size_t>(data.size() - done, 1 << 20)), 0);
        if (n <= 0) return false;
        done += size_t(n);
    }
    return true;
}

// Bind 127.0.0.1:port exclusively. Returns noSocket when taken.
Socket listenOn(int port, int& bound) {
    Socket s = ::socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (s == noSocket) return noSocket;
#ifdef _WIN32
    BOOL on = TRUE;   // (no other process may bind the same port meanwhile)
    setsockopt(s, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, reinterpret_cast<const char*>(&on), sizeof on);
    SetHandleInformation(reinterpret_cast<HANDLE>(s), HANDLE_FLAG_INHERIT, 0);   // (not into TeX or Git)
#else
    int on = 1;
    setsockopt(s, SOL_SOCKET, SO_REUSEADDR, &on, sizeof on);
    ::fcntl(s, F_SETFD, FD_CLOEXEC);
#endif
    sockaddr_in a{};
    a.sin_family = AF_INET;
    a.sin_port = htons(uint16_t(port));
    a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (::bind(s, reinterpret_cast<sockaddr*>(&a), sizeof a) != 0 || ::listen(s, 16) != 0) { closeSocket(s); return noSocket; }
    socklen_t len = sizeof a;
    getsockname(s, reinterpret_cast<sockaddr*>(&a), &len);
    bound = ntohs(a.sin_port);
    return s;
}

// --- HTTP -----------------------------------------------------------------------------------------
struct Request {
    std::string method, target, version, body;
    std::map<std::string, std::string> headers;   // lower-case names
    std::string header(const std::string& k) const { auto it = headers.find(k); return it == headers.end() ? std::string{} : it->second; }
};
struct Response {
    int status = 200;
    std::string body, type = "application/json";
    std::vector<std::pair<std::string, std::string>> headers;
};

const char* reason(int status) {
    switch (status) {
    case 200: return "OK"; case 202: return "Accepted"; case 204: return "No Content"; case 400: return "Bad Request";
    case 401: return "Unauthorized"; case 403: return "Forbidden"; case 404: return "Not Found";
    case 405: return "Method Not Allowed"; case 408: return "Request Timeout"; case 411: return "Length Required";
    case 413: return "Payload Too Large"; case 421: return "Misdirected Request"; case 431: return "Request Header Fields Too Large";
    default: return "Error";
    }
}

constexpr size_t headerCap = 32 * 1024, bodyCap = 32 * 1024 * 1024;

// 0: a request; -1: the connection closed or timed out; >0: an HTTP error status to answer.
int readRequest(Socket s, std::string& buf, Request& r) {
    size_t end;
    char chunk[16384];
    while ((end = buf.find("\r\n\r\n")) == std::string::npos) {
        if (buf.size() > headerCap) return 431;
        int n = ::recv(s, chunk, sizeof chunk, 0);
        if (n <= 0) return -1;
        buf.append(chunk, size_t(n));
    }
    std::istringstream head(buf.substr(0, end));
    buf.erase(0, end + 4);
    std::string line;
    if (!std::getline(head, line)) return 400;
    if (!line.empty() && line.back() == '\r') line.pop_back();
    std::istringstream first(line);
    if (!(first >> r.method >> r.target >> r.version) || r.version.rfind("HTTP/1.", 0) != 0) return 400;
    while (std::getline(head, line)) {
        if (!line.empty() && line.back() == '\r') line.pop_back();
        auto colon = line.find(':');
        if (colon == std::string::npos || colon == 0) return 400;
        auto name = lower(line.substr(0, colon));
        auto value = trim(line.substr(colon + 1));
        if (r.headers.count(name) && (name == "host" || name == "origin" || name == "authorization" || name == "content-length"))
            return 400;   // (no duplicate security headers)
        r.headers[name] = value;
    }
    auto take = [&](size_t n) -> bool {
        while (buf.size() < n) {
            int got = ::recv(s, chunk, sizeof chunk, 0);
            if (got <= 0) return false;
            buf.append(chunk, size_t(got));
        }
        return true;
    };
    if (lower(r.header("transfer-encoding")).find("chunked") != std::string::npos) {
        for (;;) {
            size_t eol;
            while ((eol = buf.find("\r\n")) == std::string::npos) { if (buf.size() > 64 || !take(buf.size() + 1)) return -1; }
            size_t size = std::strtoul(buf.substr(0, eol).c_str(), nullptr, 16);
            buf.erase(0, eol + 2);
            if (r.body.size() + size > bodyCap) return 413;
            if (!take(size + 2)) return -1;
            r.body.append(buf, 0, size);
            buf.erase(0, size + 2);
            if (size == 0) break;
        }
    } else if (r.headers.count("content-length")) {
        auto text = r.header("content-length");
        if (text.empty() || text.find_first_not_of("0123456789") != std::string::npos) return 400;
        size_t n = std::strtoull(text.c_str(), nullptr, 10);
        if (n > bodyCap) return 413;
        if (!take(n)) return -1;
        r.body = buf.substr(0, n);
        buf.erase(0, n);
    } else if (r.method == "POST") {
        return 411;
    }
    return 0;
}

std::string render(const Response& out, bool keep) {
    std::string h = "HTTP/1.1 " + std::to_string(out.status) + " " + reason(out.status) + "\r\n";
    if (!out.body.empty() || out.status == 200) h += "Content-Type: " + out.type + "\r\n";
    h += "Content-Length: " + std::to_string(out.body.size()) + "\r\n";
    h += "Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n";
    for (auto& [k, v] : out.headers) h += k + ": " + v + "\r\n";
    h += keep ? "Connection: keep-alive\r\n\r\n" : "Connection: close\r\n\r\n";
    return h + out.body;
}

Response plain(int status, const std::string& message) {
    Response r;
    r.status = status;
    r.body = json::serialize(json::Value(json::Object{{"error", message}}));
    return r;
}

// Only this computer: the Host the client dialled, and the page (if any) a browser sends it from.
bool localHost(const std::string& value, int port) {
    auto h = lower(value);
    std::string name = h, p;
    if (!h.empty() && h[0] == '[') {
        auto close = h.find(']');
        if (close == std::string::npos) return false;
        name = h.substr(0, close + 1);
        if (close + 1 < h.size()) { if (h[close + 1] != ':') return false; p = h.substr(close + 2); }
    } else if (auto colon = h.rfind(':'); colon != std::string::npos) {
        name = h.substr(0, colon); p = h.substr(colon + 1);
    }
    if (name != "127.0.0.1" && name != "localhost" && name != "[::1]") return false;
    return p.empty() || p == std::to_string(port);
}
bool localOrigin(const std::string& origin) {
    auto o = lower(origin);
    std::string rest;
    if (o.rfind("http://", 0) == 0) rest = o.substr(7);
    else if (o.rfind("https://", 0) == 0) rest = o.substr(8);
    else return false;
    if (rest.find('/') != std::string::npos || rest.find('@') != std::string::npos) return false;
    std::string name = rest;
    if (!rest.empty() && rest[0] == '[') name = rest.substr(0, rest.find(']') + 1);
    else if (auto colon = rest.rfind(':'); colon != std::string::npos) name = rest.substr(0, colon);
    return name == "127.0.0.1" || name == "localhost" || name == "[::1]";
}
bool sameSecret(const std::string& a, const std::string& b) {
    if (a.size() != b.size() || a.empty()) return false;
    unsigned char d = 0;
    for (size_t i = 0; i < a.size(); ++i) d |= static_cast<unsigned char>(a[i] ^ b[i]);
    return d == 0;
}

json::Value rpcError(const json::Value& id, int code, const std::string& message) {
    return json::Object{{"jsonrpc", "2.0"}, {"id", id}, {"error", json::Object{{"code", code}, {"message", message}}}};
}
json::Value rpcResult(const json::Value& id, json::Value result) {
    return json::Object{{"jsonrpc", "2.0"}, {"id", id}, {"result", std::move(result)}};
}

std::string stateOf(const json::Value& result) {
    if (auto s = result.find("structuredContent"))
        if (auto st = s->find("state"); st && st->isString()) return st->asString();
    return {};
}

} // namespace

// --- Server -----------------------------------------------------------------------------------------
struct Server::Impl {
    std::atomic<bool> stopping{false};
    Socket listener = noSocket;
    std::thread acceptor;
    int port = 0;
    std::string token;
    std::mutex mutex;          // guards ui
    wxEvtHandler* ui = nullptr;
    Call call;
    std::atomic<int> connections{0};

    // Run a tool on the UI thread and wait for its answer.
    json::Value invoke(const std::string& name, const json::Object& args, int seconds) {
        auto done = std::make_shared<std::promise<json::Value>>();
        auto answer = done->get_future();
        {
            std::lock_guard<std::mutex> lock(mutex);
            if (!ui) return errorResult("GOATeX is closing.");
            auto fn = call;
            ui->CallAfter([fn, name, args, done] {
                json::Value r;
                try { r = fn(name, args); }
                catch (const Failure& e) { r = errorResult(e.what()); }
                catch (const std::exception& e) { r = errorResult(std::string("internal error: ") + e.what()); }
                done->set_value(std::move(r));
            });
        }
        if (answer.wait_for(std::chrono::seconds(seconds)) != std::future_status::ready)
            return errorResult("GOATeX did not answer in time. Is a dialog open in the app?");
        return answer.get();
    }

    json::Value callTool(const std::string& name, const json::Object& args) {
        bool wait = (name == "build_status" || name == "page_image") && boolArg(args, "wait");
        json::Value last;
        if (wait) {
            auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(120);
            for (;;) {
                last = invoke("build_status", {}, 30);
                auto st = stateOf(last);
                if ((st != "editing" && st != "typesetting") || std::chrono::steady_clock::now() > deadline) break;
                std::this_thread::sleep_for(std::chrono::milliseconds(150));
            }
            if (name == "build_status") return last;
        }
        int seconds = name == "push" || name == "pull" || name == "commit" ? 600 : 60;
        return invoke(name, args, seconds);
    }

    json::Value handle(const json::Value& m) {
        if (!m.isObject() || !m.find("jsonrpc") || *m.find("jsonrpc") != json::Value("2.0"))
            return rpcError(nullptr, -32600, "invalid request");
        auto id = m.find("id");
        auto method = m.find("method");
        if (!method || !id) return json::Value();   // (a notification or a response: nothing to answer)
        if (!method->isString() || id->isObject() || id->isArray() || id->isBool())
            return rpcError(id->isObject() || id->isArray() ? json::Value() : *id, -32600, "invalid request");
        json::Object params;
        if (auto p = m.find("params")) {
            if (p->isObject()) params = p->asObject();
            else if (!p->isNull()) return rpcError(*id, -32600, "invalid request");
        }
        const auto& name = method->asString();
        if (name == "initialize") {
            std::string version = protocols[0];
            if (auto v = params.find("protocolVersion"); v != params.end() && v->second.isString())
                for (auto p : protocols) if (v->second.asString() == p) version = p;
            return rpcResult(*id, json::Object{
                {"protocolVersion", version},
                {"capabilities", json::Object{{"tools", json::Object{{"listChanged", false}}}}},
                {"serverInfo", json::Object{{"name", "goatex-desktop"}, {"title", "GOATeX desktop"}, {"version", "1.0.0"}}},
                {"instructions", instructions}});
        }
        if (name == "ping") return rpcResult(*id, json::Object{});
        if (name == "tools/list") return rpcResult(*id, json::Object{{"tools", tools()}});
        if (name == "resources/list") return rpcResult(*id, json::Object{{"resources", json::Array{}}});
        if (name == "prompts/list") return rpcResult(*id, json::Object{{"prompts", json::Array{}}});
        if (name != "tools/call") return rpcError(*id, -32601, "method not found: " + name);
        auto toolName = params.find("name");
        const json::Object* spec = toolName != params.end() && toolName->second.isString() ? findTool(toolName->second.asString()) : nullptr;
        if (!spec) return rpcError(*id, -32602, "unknown tool " + (toolName != params.end() && toolName->second.isString() ? toolName->second.asString() : std::string("?")));
        json::Object args;
        if (auto a = params.find("arguments"); a != params.end() && !a->second.isNull()) {
            if (!a->second.isObject()) return rpcError(*id, -32602, "arguments must be an object");
            args = a->second.asObject();
        }
        const auto& schema = spec->at("inputSchema");
        const auto& props = schema.at("properties").asObject();
        std::string missing;
        for (const auto& r : schema.at("required").asArray())
            if (!args.count(r.asString())) missing += (missing.empty() ? "" : ", ") + r.asString();
        if (!missing.empty()) return rpcResult(*id, errorResult("missing arguments: " + missing));
        for (auto it = args.begin(); it != args.end();) {
            auto p = props.find(it->first);
            if (p == props.end()) { it = args.erase(it); continue; }   // (as the web connector: unknown ones ignored)
            const auto& want = p->second.at("type").asString();
            const auto& v = it->second;
            bool ok = want == "string" ? v.isString() : want == "integer" ? v.isInt() || (v.isDouble() && std::floor(v.asNumber()) == v.asNumber())
                    : want == "boolean" ? v.isBool() : want == "object" ? v.isObject() : true;
            if (!ok) return rpcResult(*id, errorResult(it->first + " must be a" + (want[0] == 'i' || want[0] == 'o' ? "n " : " ") + want));
            if (want == "integer" && v.isDouble()) it->second = int64_t(v.asNumber());
            ++it;
        }
        return rpcResult(*id, callTool(spec->at("name").asString(), args));
    }

    Response route(const Request& r) {
        if (!localHost(r.header("host"), port)) return plain(421, "this server answers only to 127.0.0.1 or localhost");
        if (r.headers.count("origin") && !localOrigin(r.header("origin"))) return plain(403, "origin not allowed");
        auto path = r.target.substr(0, r.target.find('?'));
        if (path != "/mcp" && path != "/mcp/") return plain(404, "not found: the MCP endpoint is /mcp");
        auto auth = r.header("authorization");
        if (auth.size() < 7 || lower(auth.substr(0, 7)) != "bearer " || !sameSecret(trim(auth.substr(7)), token)) {
            auto out = plain(401, auth.empty() ? "unauthorized: send Authorization: Bearer <token>" : "invalid token");
            out.headers.push_back({"WWW-Authenticate", auth.empty() ? "Bearer" : "Bearer error=\"invalid_token\""});
            return out;
        }
        if (r.method != "POST") { auto out = plain(405, "POST JSON-RPC messages to /mcp"); out.headers.push_back({"Allow", "POST"}); return out; }
        json::Value msg;
        try { msg = json::parse(r.body); }
        catch (...) { Response out; out.status = 400; out.body = json::serialize(rpcError(nullptr, -32700, "parse error")); return out; }
        auto pv = r.header("mcp-protocol-version");
        bool init = msg.isObject() && msg.find("method") && *msg.find("method") == json::Value("initialize");
        if (!pv.empty() && !init && std::none_of(std::begin(protocols), std::end(protocols), [&](const char* p) { return pv == p; })) {
            Response out; out.status = 400;
            out.body = json::serialize(rpcError(nullptr, -32600, "unsupported MCP-Protocol-Version " + pv));
            return out;
        }
        Response out;
        if (msg.isArray()) {
            if (msg.asArray().empty()) { out.status = 400; out.body = json::serialize(rpcError(nullptr, -32600, "empty batch")); return out; }
            json::Array answers;
            size_t n = 0;
            for (const auto& m : msg.asArray()) { if (++n > 50) break; auto a = handle(m); if (!a.isNull()) answers.push_back(std::move(a)); }
            if (answers.empty()) { out.status = 202; return out; }
            out.body = json::serialize(json::Value(answers));
            return out;
        }
        auto a = handle(msg);
        if (a.isNull()) { out.status = 202; return out; }
        out.body = json::serialize(a);
        return out;
    }

    static void serve(std::shared_ptr<Impl> self, Socket c) {
        receiveTimeout(c, 120);
        std::string buf;
        while (!self->stopping) {
            Request r;
            int status = readRequest(c, buf, r);
            if (status < 0) break;
            if (status > 0) { sendAll(c, render(plain(status, reason(status)), false)); break; }
            auto out = self->route(r);
            bool keep = lower(r.header("connection")) != "close" && out.status != 400 && !self->stopping;
            if (!sendAll(c, render(out, keep)) || !keep) break;
        }
#ifdef _WIN32
        shutdown(c, SD_BOTH);
#else
        shutdown(c, SHUT_RDWR);
#endif
        closeSocket(c);
        --self->connections;
    }
};

Server::Server() = default;
Server::~Server() { stop(); }

bool Server::start(wxEvtHandler* ui, Call call, std::string& error) {
    stop();
    socketsUp();
    auto s = std::make_shared<Impl>();
    try { s->token = installToken(); } catch (const std::exception& e) { error = e.what(); return false; }
    int bound = 0;
    for (int p = defaultPort; p < defaultPort + 10 && s->listener == noSocket; ++p) s->listener = listenOn(p, bound);
    if (s->listener == noSocket) s->listener = listenOn(0, bound);
    if (s->listener == noSocket) { error = "Could not listen on 127.0.0.1"; return false; }
    s->port = bound;
    s->ui = ui;
    s->call = std::move(call);
    try { writeSettings({s->port, s->token, true}); }
    catch (const std::exception& e) { closeSocket(s->listener); error = e.what(); return false; }
    s->acceptor = std::thread([s] {
        while (!s->stopping) {
            sockaddr_in peer{};
            socklen_t len = sizeof peer;
            Socket c = ::accept(s->listener, reinterpret_cast<sockaddr*>(&peer), &len);
            if (c == noSocket) { if (s->stopping) break; std::this_thread::sleep_for(std::chrono::milliseconds(50)); continue; }
            if (s->connections >= 16) { closeSocket(c); continue; }
#ifdef _WIN32
            SetHandleInformation(reinterpret_cast<HANDLE>(c), HANDLE_FLAG_INHERIT, 0);
#else
            ::fcntl(c, F_SETFD, FD_CLOEXEC);
#endif
            ++s->connections;
            std::thread(Impl::serve, s, c).detach();
        }
    });
    impl = s;
    return true;
}

void Server::stop() {
    if (!impl) return;
    auto s = std::move(impl);
    s->stopping = true;
    { std::lock_guard<std::mutex> lock(s->mutex); s->ui = nullptr; }
#ifdef _WIN32
    closesocket(s->listener);
#else
    shutdown(s->listener, SHUT_RDWR);
    ::close(s->listener);
#endif
    if (s->acceptor.joinable()) s->acceptor.join();
    try {
        auto current = readSettings();
        if (current && current->port == s->port) writeSettings({0, s->token, false});
    } catch (...) {}
}

bool Server::running() const { return bool(impl); }
int Server::port() const { return impl ? impl->port : 0; }
std::string Server::token() const { return impl ? impl->token : installToken(); }
std::string Server::url() const { return impl ? "http://127.0.0.1:" + std::to_string(impl->port) + "/mcp" : std::string(); }

// --- settings --------------------------------------------------------------------------------------
fs::path settingsFile() {
    if (auto o = std::getenv("GOATEX_MCP_CONFIG"); o && *o) return fs::u8path(o);
#ifdef _WIN32
    if (auto a = _wgetenv(L"APPDATA"); a && *a) return fs::path(a) / "GOATeX" / "mcp.json";
    return fs::temp_directory_path() / "GOATeX" / "mcp.json";
#else
    if (auto x = std::getenv("XDG_CONFIG_HOME"); x && *x == '/') return fs::path(x) / "goatex" / "mcp.json";
    if (auto h = std::getenv("HOME"); h && *h) return fs::path(h) / ".config" / "goatex" / "mcp.json";
    return fs::temp_directory_path() / "goatex" / "mcp.json";
#endif
}

std::optional<Settings> readSettings() {
    auto o = readObject(settingsFile());
    if (o.empty()) return {};
    Settings s;
    if (auto t = o.find("token"); t != o.end() && t->second.isString()) s.token = t->second.asString();
    if (auto p = o.find("port"); p != o.end() && p->second.isInt()) s.port = int(p->second.asInt());
    if (auto e = o.find("enabled"); e != o.end() && e->second.isBool()) s.enabled = e->second.asBool();
    return s;
}

std::string installToken(bool renew) {
    auto s = readSettings();
    if (s && !renew && s->token.size() == 64 && s->token.find_first_not_of("0123456789abcdef") == std::string::npos)
        return s->token;
    Settings next = s.value_or(Settings{});
    next.token = randomHex(32);
    writeSettings(next);
    return next.token;
}

// --- the stdio bridge ------------------------------------------------------------------------------
namespace {
#ifdef _WIN32
bool readInput(std::string& chunk) {
    static HANDLE in = GetStdHandle(STD_INPUT_HANDLE);
    char buf[65536];
    DWORD n = 0;
    if (!ReadFile(in, buf, sizeof buf, &n, nullptr) || n == 0) return false;
    chunk.assign(buf, n);
    return true;
}
void writeOut(HANDLE h, const std::string& s) {
    size_t done = 0;
    while (done < s.size()) {
        DWORD n = 0;
        if (!WriteFile(h, s.data() + done, DWORD(std::min<size_t>(s.size() - done, 1 << 20)), &n, nullptr) || !n) return;
        done += n;
    }
}
void writeStdout(const std::string& s) { static HANDLE h = GetStdHandle(STD_OUTPUT_HANDLE); writeOut(h, s); }
void writeStderr(const std::string& s) { static HANDLE h = GetStdHandle(STD_ERROR_HANDLE); if (h && h != INVALID_HANDLE_VALUE) writeOut(h, s); }
#else
bool readInput(std::string& chunk) {
    char buf[65536];
    ssize_t n;
    do n = ::read(0, buf, sizeof buf); while (n < 0 && errno == EINTR);
    if (n <= 0) return false;
    chunk.assign(buf, size_t(n));
    return true;
}
void writeFd(int fd, const std::string& s) {
    size_t done = 0;
    while (done < s.size()) { auto n = ::write(fd, s.data() + done, s.size() - done); if (n <= 0) { if (errno == EINTR) continue; return; } done += size_t(n); }
}
void writeStdout(const std::string& s) { writeFd(1, s); }
void writeStderr(const std::string& s) { writeFd(2, s); }
#endif

const char* const notRunning =
    "GOATeX desktop is not running, or its agent connection is turned off. Start GOATeX (Agent on the ribbon "
    "shows the connection) and try again.";

// POST one message to the running app. status 0: no connection.
std::string post(const Settings& s, const std::string& body, int& status) {
    status = 0;
    Socket c = ::socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (c == noSocket) return {};
    sockaddr_in a{};
    a.sin_family = AF_INET;
    a.sin_port = htons(uint16_t(s.port));
    a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (::connect(c, reinterpret_cast<sockaddr*>(&a), sizeof a) != 0) { closeSocket(c); return {}; }
    receiveTimeout(c, 700);
    std::string req = "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:" + std::to_string(s.port) +
                      "\r\nAuthorization: Bearer " + s.token +
                      "\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: " +
                      std::to_string(body.size()) + "\r\nConnection: close\r\n\r\n" + body;
    if (!sendAll(c, req)) { closeSocket(c); return {}; }
    std::string got;
    char buf[65536];
    int n;
    while ((n = ::recv(c, buf, sizeof buf, 0)) > 0) got.append(buf, size_t(n));
    closeSocket(c);
    auto end = got.find("\r\n\r\n");
    if (end == std::string::npos || got.rfind("HTTP/1.", 0) != 0) return {};
    status = std::atoi(got.c_str() + got.find(' ') + 1);
    return got.substr(end + 4);
}

std::string bridgeAnswer(const std::string& line) {
    json::Value msg;
    try { msg = json::parse(line); }
    catch (...) { return json::serialize(rpcError(nullptr, -32700, "parse error")); }
    json::Value id;
    bool request = msg.isObject() && msg.find("id") && msg.find("method");
    if (request) id = *msg.find("id");
    auto s = readSettings();
    int status = 0;
    std::string body;
    if (s && s->enabled && s->port > 0 && !s->token.empty()) body = post(*s, line, status);
    if (status == 0) {
        writeStderr(std::string("goatex-desktop --mcp: ") + notRunning + "\n");
        return request ? json::serialize(rpcError(id, -32000, notRunning)) : std::string();
    }
    if (status == 202) return {};
    if (status == 200) {
        // (one JSON value on one line: the serializer escapes newlines)
        try { return json::serialize(json::parse(body)); } catch (...) {}
    }
    std::string why = body;
    try { auto v = json::parse(body); if (auto e = v.find("error"); e && e->isString()) why = e->asString(); } catch (...) {}
    if (status == 401) why = "the token in " + settingsFile().u8string() + " was not accepted (" + why + ")";
    writeStderr("goatex-desktop --mcp: HTTP " + std::to_string(status) + ": " + why + "\n");
    return request ? json::serialize(rpcError(id, -32000, "GOATeX desktop refused the request: " + why)) : std::string();
}
} // namespace

int runBridge() {
    socketsUp();
    std::string pending, chunk;
    while (readInput(chunk)) {
        pending += chunk;
        size_t eol;
        while ((eol = pending.find('\n')) != std::string::npos) {
            auto line = trim(pending.substr(0, eol));
            pending.erase(0, eol + 1);
            if (line.rfind("\xef\xbb\xbf", 0) == 0) line.erase(0, 3);   // (a byte-order mark, as PowerShell pipes send)
            if (line.empty()) continue;
            auto answer = bridgeAnswer(line);
            if (!answer.empty()) writeStdout(answer + "\n");
        }
    }
    return 0;
}

// --- setup text ----------------------------------------------------------------------------------
namespace {
std::string quoted(const std::string& s) { return "\"" + s + "\""; }
std::string jsonString(const std::string& s) { return json::serialize(json::Value(s)); }
}
std::string claudeCodeCommand(const std::string& url, const std::string& token) {
    return "claude mcp add --transport http --scope user goatex-desktop " + url +
           " --header " + quoted("Authorization: Bearer " + token);
}
std::string claudeCodeBridgeCommand(const fs::path& exe) {
    return "claude mcp add --scope user goatex-desktop -- " + quoted(exe.u8string()) + " --mcp";
}
std::string claudeDesktopConfig(const fs::path& exe) {
    return "{\n  \"mcpServers\": {\n    \"goatex-desktop\": {\n      \"command\": " + jsonString(exe.u8string()) +
           ",\n      \"args\": [\"--mcp\"]\n    }\n  }\n}";
}
fs::path claudeDesktopConfigFile() {
#ifdef _WIN32
    if (auto a = _wgetenv(L"APPDATA"); a && *a) return fs::path(a) / "Claude" / "claude_desktop_config.json";
    return "claude_desktop_config.json";
#else
    auto x = std::getenv("XDG_CONFIG_HOME");
    auto h = std::getenv("HOME");
    return (x && *x == '/' ? fs::path(x) : fs::path(h ? h : "") / ".config") / "Claude" / "claude_desktop_config.json";
#endif
}

// --- results and helpers -------------------------------------------------------------------------
json::Value textResult(const std::string& text) {
    return json::Object{{"content", json::Array{json::Object{{"type", "text"}, {"text", validUtf8(text)}}}}, {"isError", false}};
}
json::Value jsonResult(const json::Value& value) {
    json::Object r{{"content", json::Array{json::Object{{"type", "text"}, {"text", json::serialize(value)}}}}, {"isError", false}};
    if (value.isObject()) r["structuredContent"] = value;
    return r;
}
json::Value imageResult(const std::string& png, const std::string& caption) {
    return json::Object{{"content", json::Array{
                            json::Object{{"type", "image"}, {"data", base64(png)}, {"mimeType", "image/png"}},
                            json::Object{{"type", "text"}, {"text", caption}}}},
                        {"isError", false}};
}
json::Value errorResult(const std::string& text) {
    return json::Object{{"content", json::Array{json::Object{{"type", "text"}, {"text", validUtf8(text)}}}}, {"isError", true}};
}

std::string sha1(const std::string& data) {
    uint32_t h[5] = {0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0};
    std::string m = data;
    uint64_t bits = uint64_t(data.size()) * 8;
    m.push_back(char(0x80));
    while (m.size() % 64 != 56) m.push_back('\0');
    for (int i = 7; i >= 0; --i) m.push_back(char((bits >> (i * 8)) & 0xff));
    auto rol = [](uint32_t x, int n) { return (x << n) | (x >> (32 - n)); };
    for (size_t off = 0; off < m.size(); off += 64) {
        uint32_t w[80];
        for (int i = 0; i < 16; ++i)
            w[i] = uint32_t(uint8_t(m[off + 4 * i])) << 24 | uint32_t(uint8_t(m[off + 4 * i + 1])) << 16 |
                   uint32_t(uint8_t(m[off + 4 * i + 2])) << 8 | uint32_t(uint8_t(m[off + 4 * i + 3]));
        for (int i = 16; i < 80; ++i) w[i] = rol(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
        uint32_t a = h[0], b = h[1], c = h[2], d = h[3], e = h[4];
        for (int i = 0; i < 80; ++i) {
            uint32_t f, k;
            if (i < 20) { f = (b & c) | (~b & d); k = 0x5A827999; }
            else if (i < 40) { f = b ^ c ^ d; k = 0x6ED9EBA1; }
            else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8F1BBCDC; }
            else { f = b ^ c ^ d; k = 0xCA62C1D6; }
            uint32_t t = rol(a, 5) + f + e + k + w[i];
            e = d; d = c; c = rol(b, 30); b = a; a = t;
        }
        h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e;
    }
    char out[41];
    for (int i = 0; i < 5; ++i) std::snprintf(out + i * 8, 9, "%08x", h[i]);
    return std::string(out, 40);
}

std::string base64(const std::string& data) {
    static const char t[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    out.reserve((data.size() + 2) / 3 * 4);
    size_t i = 0;
    for (; i + 2 < data.size(); i += 3) {
        uint32_t v = uint32_t(uint8_t(data[i])) << 16 | uint32_t(uint8_t(data[i + 1])) << 8 | uint8_t(data[i + 2]);
        out += {t[v >> 18], t[(v >> 12) & 63], t[(v >> 6) & 63], t[v & 63]};
    }
    if (i + 1 == data.size()) {
        uint32_t v = uint32_t(uint8_t(data[i])) << 16;
        out += {t[v >> 18], t[(v >> 12) & 63], '=', '='};
    } else if (i + 2 == data.size()) {
        uint32_t v = uint32_t(uint8_t(data[i])) << 16 | uint32_t(uint8_t(data[i + 1])) << 8;
        out += {t[v >> 18], t[(v >> 12) & 63], t[(v >> 6) & 63], '='};
    }
    return out;
}

std::string validUtf8(const std::string& s) {
    std::string out;
    out.reserve(s.size());
    for (size_t i = 0; i < s.size();) {
        unsigned char c = s[i];
        size_t n = c < 0x80 ? 1 : (c >> 5) == 6 ? 2 : (c >> 4) == 14 ? 3 : (c >> 3) == 30 ? 4 : 0;
        bool ok = n > 0 && i + n <= s.size();
        for (size_t k = 1; ok && k < n; ++k) ok = (uint8_t(s[i + k]) & 0xC0) == 0x80;
        if (ok && n > 1) {
            uint32_t cp = n == 2 ? c & 0x1f : n == 3 ? c & 0x0f : c & 0x07;
            for (size_t k = 1; k < n; ++k) cp = cp << 6 | (uint8_t(s[i + k]) & 0x3f);
            ok = (n != 2 || cp >= 0x80) && (n != 3 || (cp >= 0x800 && (cp < 0xd800 || cp > 0xdfff))) && (n != 4 || (cp >= 0x10000 && cp <= 0x10ffff));
        }
        if (ok) { out.append(s, i, n); i += n; }
        else { out += "\xef\xbf\xbd"; ++i; }
    }
    return out;
}

Place placeOf(const std::string& text, int offset) {
    offset = std::clamp(offset, 0, int(text.size()));
    Place p;
    int start = 0;
    for (int i = 0; i < offset; ++i) if (text[i] == '\n') { ++p.line; start = i + 1; }
    for (int i = start; i < offset; ++i) if ((uint8_t(text[i]) & 0xC0) != 0x80) ++p.column;
    return p;
}

int offsetOf(const std::string& text, int line, int column) {
    int pos = 0;
    for (int l = 1; l < line; ++l) {
        auto nl = text.find('\n', size_t(pos));
        if (nl == std::string::npos) return -1;
        pos = int(nl) + 1;
    }
    int end = lineEnd(text, pos);
    while (column > 0 && pos < end) {
        ++pos;
        while (pos < end && (uint8_t(text[pos]) & 0xC0) == 0x80) ++pos;
        --column;
    }
    return pos;
}

int lineEnd(const std::string& text, int offset) {
    auto nl = text.find('\n', size_t(std::clamp(offset, 0, int(text.size()))));
    int end = nl == std::string::npos ? int(text.size()) : int(nl);
    if (end > offset && end > 0 && text[end - 1] == '\r') --end;
    return end;
}

json::Value placeJson(const std::string& text, int offset) {
    auto p = placeOf(text, offset);
    return json::Object{{"line", p.line}, {"column", p.column}};
}

std::pair<int, int> paragraphAround(const std::string& text, int from, int to) {
    auto lineStart = [&](int p) { while (p > 0 && text[p - 1] != '\n') --p; return p; };
    // A blank line ends a paragraph, and so does a line of LaTeX structure
    // (\begin{...}, \section{...}, \item, ...) next to it.
    static const char* const structure[] = {"begin", "end", "documentclass", "usepackage", "part", "chapter", "section",
        "subsection", "subsubsection", "paragraph", "title", "author", "date", "maketitle", "item", "label", "caption",
        "input", "include", "bibliography", "bibliographystyle", "newpage", "clearpage", "tableofcontents", "appendix"};
    auto blank = [&](int start) {
        int i = start;
        while (i < int(text.size()) && text[i] != '\n' && std::isspace(static_cast<unsigned char>(text[i]))) ++i;
        if (i >= int(text.size()) || text[i] == '\n' || text[i] == '%') return true;
        if (text[i] != '\\') return false;
        int j = i + 1;
        while (j < int(text.size()) && std::isalpha(static_cast<unsigned char>(text[j]))) ++j;
        if (j < int(text.size()) && text[j] == '*') ++j;
        auto name = text.substr(size_t(i + 1), size_t(j - i - 1));
        if (!name.empty() && name.back() == '*') name.pop_back();
        return std::any_of(std::begin(structure), std::end(structure), [&](const char* s) { return name == s; });
    };
    int a = lineStart(std::clamp(from, 0, int(text.size())));
    int b = lineStart(std::clamp(to, 0, int(text.size())));
    if (blank(a) && a == b) return {a, lineEnd(text, a)};   // (a heading or \begin line: just that line)
    while (a > 0) { int prev = lineStart(a - 1); if (blank(prev)) break; a = prev; }
    for (;;) {
        auto nl = text.find('\n', size_t(b));
        if (nl == std::string::npos) break;
        if (int(nl) + 1 >= int(text.size()) || blank(int(nl) + 1)) break;
        b = int(nl) + 1;
    }
    return {a, lineEnd(text, b)};
}

std::string withEol(std::string text, bool crlf) {
    std::string out;
    out.reserve(text.size());
    for (size_t i = 0; i < text.size(); ++i) {
        if (text[i] == '\r' && i + 1 < text.size() && text[i + 1] == '\n') continue;
        if (text[i] == '\n' && crlf) out += "\r\n";
        else out.push_back(text[i]);
    }
    return out;
}

std::vector<int> occurrences(const std::string& text, const std::string& needle) {
    std::vector<int> at;
    if (needle.empty()) return at;
    for (size_t p = text.find(needle); p != std::string::npos; p = text.find(needle, p + needle.size())) at.push_back(int(p));
    return at;
}

json::Object parseTexLog(const std::string& log) {
    // TeX wraps its log at 79 columns: join those lines again.
    std::vector<std::string> lines;
    {
        std::string cur;
        size_t s = 0;
        for (;;) {
            auto e = log.find('\n', s);
            auto row = log.substr(s, e == std::string::npos ? std::string::npos : e - s);
            if (!row.empty() && row.back() == '\r') row.pop_back();
            cur += row;
            if (row.size() != 79) { lines.push_back(validUtf8(cur)); cur.clear(); }
            if (e == std::string::npos) break;
            s = e + 1;
        }
        if (!cur.empty()) lines.push_back(cur);
    }
    // Which file TeX was reading: "(./intro.tex" opens one, ")" closes it.
    std::vector<std::string> open;
    auto projectFile = [&]() -> std::string {
        for (auto it = open.rbegin(); it != open.rend(); ++it) {
            const auto& f = *it;
            if (f.empty() || f[0] == '/' || (f.size() > 1 && f[1] == ':')) continue;   // (the TeX tree)
            return f.rfind("./", 0) == 0 ? f.substr(2) : f;
        }
        return {};
    };
    auto track = [&](const std::string& row) {
        for (size_t i = 0; i < row.size(); ++i) {
            if (row[i] == '(') {
                size_t j = i + 1;
                while (j < row.size() && row[j] != ' ' && row[j] != '(' && row[j] != ')') ++j;
                auto name = row.substr(i + 1, j - i - 1);
                bool looks = name.find('.') != std::string::npos && name.find_first_of("/\\.") != std::string::npos &&
                             name.find("\"") == std::string::npos;
                open.push_back(looks ? name : std::string());
                i = j - 1;
            } else if (row[i] == ')' && !open.empty()) {
                open.pop_back();
            }
        }
    };
    json::Array errors, warnings, boxes;
    int warningCount = 0, boxCount = 0;
    for (size_t i = 0; i < lines.size(); ++i) {
        const auto& row = lines[i];
        if (row.rfind("! ", 0) == 0) {
            json::Object e{{"message", row.substr(2)}, {"file", projectFile()}};
            for (size_t k = i + 1; k < lines.size() && k < i + 14; ++k) {
                const auto& l = lines[k];
                if (l.rfind("l.", 0) == 0 && l.size() > 2 && std::isdigit(static_cast<unsigned char>(l[2]))) {
                    size_t end = 2;
                    while (end < l.size() && std::isdigit(static_cast<unsigned char>(l[end]))) ++end;
                    e["line"] = std::atoi(l.c_str() + 2);
                    auto context = trim(l.substr(end));
                    if (k + 1 < lines.size()) context += " " + trim(lines[k + 1]);
                    e["context"] = trim(context);
                    break;
                }
                if (l.rfind("! ", 0) == 0) break;
            }
            if (errors.size() < 30) errors.push_back(e);
            continue;
        }
        if (row.find("Warning:") != std::string::npos &&
            (row.rfind("LaTeX", 0) == 0 || row.rfind("Package", 0) == 0 || row.rfind("Class", 0) == 0 || row.rfind("pdfTeX", 0) == 0)) {
            std::string text = row;
            for (size_t k = i + 1; k < lines.size() && !lines[k].empty() && lines[k][0] == '(' && lines[k].find(')') != std::string::npos &&
                                   lines[k].find(')') < 40 && k < i + 6; ++k)
                text += " " + trim(lines[k].substr(lines[k].find(')') + 1));
            ++warningCount;
            if (warnings.size() < 40) warnings.push_back(text);
            track(row);
            continue;
        }
        if (row.rfind("Overfull \\", 0) == 0 || row.rfind("Underfull \\", 0) == 0) {
            ++boxCount;
            if (boxes.size() < 10) {
                json::Object b{{"message", row}, {"file", projectFile()}};
                auto at = row.find(" at line");
                if (at != std::string::npos) b["line"] = std::atoi(row.c_str() + at + (row.compare(at, 9, " at lines") == 0 ? 10 : 9));
                boxes.push_back(b);
            }
            continue;
        }
        if (row.rfind("l.", 0) == 0) continue;
        track(row);
    }
    return json::Object{{"errors", errors}, {"error_count", int(errors.size())}, {"warnings", warnings},
                        {"warning_count", warningCount}, {"bad_boxes", boxCount}, {"bad_box_examples", boxes}};
}

std::string stringArg(const json::Object& a, const char* key, const std::string& fallback) {
    auto it = a.find(key);
    return it != a.end() && it->second.isString() ? it->second.asString() : fallback;
}
std::optional<std::string> optionalString(const json::Object& a, const char* key) {
    auto it = a.find(key);
    if (it == a.end() || !it->second.isString()) return {};
    return it->second.asString();
}
std::optional<int64_t> intArg(const json::Object& a, const char* key) {
    auto it = a.find(key);
    if (it == a.end() || !it->second.isNumber()) return {};
    return it->second.isInt() ? it->second.asInt() : int64_t(it->second.asNumber());
}
bool boolArg(const json::Object& a, const char* key, bool fallback) {
    auto it = a.find(key);
    return it != a.end() && it->second.isBool() ? it->second.asBool() : fallback;
}

} // namespace mcp
