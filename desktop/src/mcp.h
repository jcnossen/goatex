#pragma once
// A local MCP server inside the running desktop app, so an agent (Claude Code,
// Claude desktop, ...) can read and edit what the user has open.
//
// Transport: MCP Streamable HTTP (JSON responses, no SSE stream) on 127.0.0.1.
// Every request needs the per-install bearer token from settingsFile(); requests
// whose Host or Origin is not local are refused, so web pages cannot reach it.
// `goatex-desktop --mcp` bridges stdio to the running app for clients that only
// launch stdio servers.
#include "json.h"
#include <filesystem>
#include <functional>
#include <memory>
#include <optional>
#include <stdexcept>
#include <string>

class wxEvtHandler;

namespace mcp {
namespace fs = std::filesystem;

constexpr int defaultPort = 47821;

// A tool's refusal: the agent gets the message as an isError result.
struct Failure : std::runtime_error { using std::runtime_error::runtime_error; };

struct Settings { int port = 0; std::string token; bool enabled = false; };
// %APPDATA%\GOATeX\mcp.json, or $XDG_CONFIG_HOME/goatex/mcp.json (owner-only).
// GOATEX_MCP_CONFIG overrides it (tests).
fs::path settingsFile();
std::optional<Settings> readSettings();
// The token of this install: made once, kept across runs.
std::string installToken(bool renew = false);

// Runs a tool on the UI thread and returns its MCP result object.
using Call = std::function<json::Value(const std::string& name, const json::Object& args)>;

class Server {
public:
    Server();
    ~Server();
    // Listen on 127.0.0.1 (the default port, else a fallback) and write the
    // port and token to settingsFile(). Tool calls are queued to `ui`.
    bool start(wxEvtHandler* ui, Call call, std::string& error);
    void stop();
    bool running() const;
    int port() const;
    std::string token() const;
    std::string url() const;
private:
    struct Impl;
    std::shared_ptr<Impl> impl;
};

// `goatex-desktop --mcp`: newline-delimited JSON-RPC on stdin/stdout, forwarded
// to the running app. Returns the process exit code.
int runBridge();

// Setup text shown in the app.
std::string claudeCodeCommand(const std::string& url, const std::string& token);
std::string claudeCodeBridgeCommand(const fs::path& exe);
std::string claudeDesktopConfig(const fs::path& exe);
fs::path claudeDesktopConfigFile();

// Tool results.
json::Value textResult(const std::string& text);
json::Value jsonResult(const json::Value& value);
json::Value imageResult(const std::string& png, const std::string& caption);
json::Value errorResult(const std::string& text);

// Helpers for the tools.
std::string sha1(const std::string& data);
std::string base64(const std::string& data);
std::string validUtf8(const std::string& text);
struct Place { int line = 1, column = 0; };          // 1-based line, 0-based column in characters
Place placeOf(const std::string& text, int offset);  // offset: UTF-8 bytes
int offsetOf(const std::string& text, int line, int column = 0); // -1 when line is past the end
int lineEnd(const std::string& text, int offset);    // offset of the end of offset's line (before \r\n)
json::Value placeJson(const std::string& text, int offset);
std::pair<int, int> paragraphAround(const std::string& text, int from, int to);
std::string withEol(std::string text, bool crlf);    // \n or \r\n line ends throughout
std::vector<int> occurrences(const std::string& text, const std::string& needle);
// Errors (file, line, message, context), warnings and bad boxes of a TeX log.
json::Object parseTexLog(const std::string& log);

// Arguments (already checked against the tool's schema).
std::string stringArg(const json::Object& a, const char* key, const std::string& fallback = {});
std::optional<std::string> optionalString(const json::Object& a, const char* key);
std::optional<int64_t> intArg(const json::Object& a, const char* key);
bool boolArg(const json::Object& a, const char* key, bool fallback = false);
}
