#pragma once
#include "page.h"
#include <wx/string.h>
#include <atomic>
#include <optional>
#include <stdexcept>

wxString label(const fs::path& path);
fs::path pathOf(const wxString& value);
std::string bytes(const fs::path& path);
void put(const fs::path& path, const std::string& value);
bool within(const fs::path& parent, const fs::path& child);
bool isTex(const fs::path& path);
bool isText(const fs::path& path);
struct Command { int code; std::string output, error; };
Command git(const fs::path& folder, std::vector<wxString> args);
struct Commit {
    std::string hash, shortId, subject, author, age;
    bool local;
    std::vector<std::string> parents;
    std::string branches;
};
struct Change { std::string code; fs::path file; };
struct History {
    bool repository=false, remote=false;
    // read() done: a project opens with repository and prefix only (from its .git),
    // and its history is read after the first pass (a Git call takes 100-400 ms on Windows).
    bool loaded=false;
    std::string branch;
    // Keep HEAD's history independent of the graph, which can start on another branch.
    std::vector<Commit> commits,graph;
    std::vector<Change> changes;
    std::string prefix;
    fs::path gitDir,commonDir;
    std::vector<fs::path> refDirs;
    std::string lastHead;
    std::string headStamp() const;
    bool readChanges(const fs::path& folder);
    void read(const fs::path& folder);
};
struct SaveAccessError : std::runtime_error { using std::runtime_error::runtime_error; };
struct Project {
    fs::path folder, entry, temp, mirror, state;
    std::vector<fs::path> documents, files;
    std::map<fs::path,fs::file_time_type> texTimes;
    History history;
    explicit Project(const fs::path& dir,const std::atomic_bool* cancel=nullptr);
    ~Project();
    Project(const Project&)=delete;
    void save(const fs::path& relative,const std::string& original,const std::string& data);
};
void saveSources(Project& project, const std::map<fs::path, std::string>& before,
                 const std::map<fs::path, std::string>& after, std::map<fs::path, std::string>& queued);
struct Marks {
    std::vector<std::pair<int,int>> added;
    struct Deletion {int offset;std::string text;};
    std::vector<Deletion> deleted;
    bool addition(int offset) const;
};
// Zero-based unchanged line pairs from a saved comparison. A -1 marks
// a line inside a Git hunk. The target snapshot anchors unsaved edits.
struct GitLines {
    std::string target;
    std::vector<int> matches;
    // Large replacement hunks can be expensive to refine on every keystroke.
    // Key by the first token in the immutable base, store relative positions.
    struct Run { std::string text; std::vector<int> offsets; };
    mutable std::map<int,Run> runs;
    void read(const fs::path& folder,const fs::path& file,const std::string& from,
              const std::string& to,const std::string& before,const std::string& after);
};
Marks compareText(const std::string& before,const std::string& after,const std::string& working,
                  const GitLines& diff,const GitLines& projection);
