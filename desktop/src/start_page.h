#pragma once
// The start page: a new paper from a template (a gallery of their first pages), the recent papers,
// open a folder or a repository. Shown at launch and by File > New paper, in place of the workspace.
#include "project.h"
#include "widgets.h"
#include <functional>
#include <vector>

class TemplateGallery;
class RecentList;
// (not StartPage: the name of a Win32 GDI function, windows.h hides the class behind it)
class StartScreen : public wxPanel {
public:
    struct Actions {
        std::function<void(const fs::path&)> open;   // a folder: a recent paper, or a paper just created
        std::function<void()> openFolder, openRepository, back;
    };
    StartScreen(wxWindow* parent, const fs::path& templates, const fs::path& logo, Actions actions);
    // recent: newest first; back: the open paper's name (empty: none to go back to)
    void show(const std::vector<fs::path>& recent, const fs::path& location, const wxString& back, const wxString& version);
    void focusName();
private:
    Actions actions;
    TemplateGallery* gallery;
    RecentList* recents;
    wxTextCtrl *name, *location;
    wxStaticText *error, *versionText;
    ui::Button* backButton;
    wxWindow* side;
    void create();
};
