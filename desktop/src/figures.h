#pragma once

#include <filesystem>
#include <map>
#include <string>
#include <vector>

class wxWindow;
class wxStyledTextCtrl;
struct Project;

std::map<std::string, std::string> figureCaptions(const std::string& text);

class FigureEditor {
    using Path = std::filesystem::path;
    using Sources = std::map<Path, std::string>;
    struct History {
        Sources before, after;
        bool applied = true;
    };
    std::vector<History> history;

    void apply(Project& project, const Path& file, wxStyledTextCtrl& source, Sources& queued,
               History change, int caret);
public:
    void clear() { history.clear(); }
    bool edit(wxWindow* parent, Project& project, const Path& file, wxStyledTextCtrl& source, Sources& queued);
    bool paste(Project& project, const Path& file, wxStyledTextCtrl& source, Sources& queued);
    bool undo(Project& project, const Path& file, wxStyledTextCtrl& source, Sources& queued, bool redo);
};
