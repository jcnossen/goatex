#include "start_page.h"
#include <wx/dirdlg.h>
#include <wx/statbmp.h>
#include <fstream>
#include <map>
#include <sstream>

using namespace ui;

// A path as Windows writes it (label() gives forward slashes).
static wxString shown(fs::path p) { return wxString::FromUTF8(p.make_preferred().u8string()); }

// The starters (templates/catalog.tsv: key, title, note), each card its first page
// (templates/<key>/preview.png, tools/template-previews.py) with its title and note.
class TemplateGallery : public wxScrolledWindow {
public:
    struct Starter { fs::path folder; wxString title, note; wxBitmap page; bool loaded = false; };
    std::vector<Starter> items;
    int selected = 0, hover = -1;
    std::function<void()> activate;
    static constexpr int cardW = 196, cardH = 312, thumbH = 224, gap = 14;

    TemplateGallery(wxWindow* parent, const fs::path& templates)
        : wxScrolledWindow(parent, wxID_ANY, wxDefaultPosition, wxDefaultSize, wxVSCROLL | wxBORDER_NONE | wxWANTS_CHARS) {
        std::ifstream catalog(templates / "catalog.tsv");
        std::string line;
        while (std::getline(catalog, line)) {
            std::istringstream row(line);
            std::string key, title, note;
            if (!std::getline(row, key, '\t') || !std::getline(row, title, '\t') || !std::getline(row, note)) continue;
            if (key.empty() || key.find_first_not_of("abcdefghijklmnopqrstuvwxyz0123456789_-") != key.npos) continue;
            if (!fs::is_regular_file(templates / key / "main.tex")) continue;
            items.push_back({templates / key, wxString::FromUTF8(title), wxString::FromUTF8(note)});
        }
        SetBackgroundStyle(wxBG_STYLE_PAINT);
        SetScrollRate(0, 12);
        SetCursor(wxCursor(wxCURSOR_HAND));
        Bind(wxEVT_PAINT, &TemplateGallery::paint, this);
        Bind(wxEVT_SIZE, [this](wxSizeEvent& e) { relayout(); e.Skip(); });
        Bind(wxEVT_LEFT_DOWN, [this](wxMouseEvent& e) { SetFocus(); int i = at(e.GetPosition()); if (i >= 0) choose(i); });
        Bind(wxEVT_LEFT_DCLICK, [this](wxMouseEvent& e) { int i = at(e.GetPosition()); if (i >= 0) { choose(i); if (activate) activate(); } });
        Bind(wxEVT_MOTION, [this](wxMouseEvent& e) { int i = at(e.GetPosition()); if (i != hover) { hover = i; Refresh(false); } });
        Bind(wxEVT_LEAVE_WINDOW, [this](wxMouseEvent&) { if (hover >= 0) { hover = -1; Refresh(false); } });
        Bind(wxEVT_SET_FOCUS, [this](wxFocusEvent& e) { Refresh(false); e.Skip(); });
        Bind(wxEVT_KILL_FOCUS, [this](wxFocusEvent& e) { Refresh(false); e.Skip(); });
        Bind(wxEVT_KEY_DOWN, [this](wxKeyEvent& e) {
            int k = e.GetKeyCode(), c = columns(), n = int(items.size());
            int next = k == WXK_RIGHT ? selected + 1 : k == WXK_LEFT ? selected - 1 : k == WXK_DOWN ? selected + c
                     : k == WXK_UP ? selected - c : k == WXK_HOME ? 0 : k == WXK_END ? n - 1 : -2;
            if (k == WXK_RETURN || k == WXK_NUMPAD_ENTER) { if (activate) activate(); return; }
            if (next == -2) { e.Skip(); return; }
            choose(std::clamp(next, 0, std::max(0, n - 1)));
        });
        if (!items.empty()) SetLabel(items[0].title);
    }
    const Starter* current() const { return selected >= 0 && selected < int(items.size()) ? &items[selected] : nullptr; }
    void choose(int i) {
        selected = i; SetLabel(items[i].title);   // (the window's text: the template chosen)
        auto r = cardRect(i);
        int top = GetViewStart().y * 12, height = GetClientSize().y;
        if (r.y < top) Scroll(-1, r.y / 12);
        else if (r.GetBottom() > top + height) Scroll(-1, (r.GetBottom() - height) / 12 + 1);
        Refresh(false);
    }
private:
    int columns() const { return std::max(1, (GetClientSize().x - gap) / (cardW + gap)); }
    wxRect cardRect(int i) const {
        int c = columns(), used = c * (cardW + gap) - gap;
        int left = std::max(gap, (GetClientSize().x - used) / 2);
        return {left + (i % c) * (cardW + gap), gap / 2 + (i / c) * (cardH + gap), cardW, cardH};
    }
    int at(wxPoint p) const {
        auto u = CalcUnscrolledPosition(p);
        for (int i = 0; i < int(items.size()); ++i) if (cardRect(i).Contains(u)) return i;
        return -1;
    }
    void relayout() {
        int rows = (int(items.size()) + columns() - 1) / columns();
        SetVirtualSize(-1, gap + rows * (cardH + gap));
        Refresh(false);
    }
    const wxBitmap& page(Starter& s) {
        if (!s.loaded) {
            s.loaded = true;
            wxImage image;
            if (image.LoadFile(label(s.folder / "preview.png"), wxBITMAP_TYPE_PNG)) {
                double k = GetContentScaleFactor();
                double fit = std::min((cardW - 32) * k / image.GetWidth(), (thumbH - 16) * k / image.GetHeight());
                image.Rescale(std::max(1, int(image.GetWidth() * fit)), std::max(1, int(image.GetHeight() * fit)), wxIMAGE_QUALITY_HIGH);
                s.page = wxBitmap(image, -1, k);
            }
        }
        return s.page;
    }
    static std::vector<wxString> twoLines(wxDC& dc, const wxString& text, int width) {
        std::vector<wxString> lines(1);
        for (auto& word : wxSplit(text, ' ', '\0')) {
            auto next = lines.back().empty() ? word : lines.back() + " " + word;
            if (!lines.back().empty() && dc.GetTextExtent(next).x > width) {
                if (lines.size() == 2) { lines.back() = wxControl::Ellipsize(next, dc, wxELLIPSIZE_END, width); return lines; }
                lines.push_back(word);
            } else lines.back() = next;
        }
        return lines;
    }
    void paint(wxPaintEvent&) {
        wxAutoBufferedPaintDC dc(this);
        dc.SetBackground(wxBrush(card));
        dc.Clear();
        DoPrepareDC(dc);
        std::unique_ptr<wxGraphicsContext> gc(wxGraphicsContext::Create(dc));
        if (!gc) return;
        bool focused = HasFocus();
        for (int i = 0; i < int(items.size()); ++i) {
            auto r = cardRect(i);
            auto& s = items[i];
            bool chosen = i == selected;
            if (chosen || i == hover) {
                gc->SetBrush(wxBrush(chosen ? ui::select : paper));
                gc->SetPen(chosen ? wxPen(accent, focused ? 2 : 1.5) : *wxTRANSPARENT_PEN);
                gc->DrawRoundedRectangle(r.x + 1, r.y + 1, r.width - 2, r.height - 2, 10);
            }
            // the first page, on a soft shadow
            const auto& bitmap = page(s);
            wxSize size = bitmap.IsOk() ? bitmap.GetLogicalSize() : wxSize(150, 194);
            double x = r.x + (r.width - size.x) / 2.0, y = r.y + 12 + (thumbH - 16 - size.y);
            gc->SetPen(*wxTRANSPARENT_PEN);
            for (int d = 4; d >= 1; --d) {
                gc->SetBrush(wxBrush(wxColour(0, 0, 0, 9)));
                gc->DrawRoundedRectangle(x - d, y - d + 2, size.x + 2 * d, size.y + 2 * d, 3);
            }
            gc->SetBrush(*wxWHITE_BRUSH);
            gc->SetPen(wxPen(wxColour(0, 0, 0, 30)));
            gc->DrawRectangle(x - .5, y - .5, size.x + 1, size.y + 1);
            if (bitmap.IsOk()) gc->DrawBitmap(bitmap, x, y, size.x, size.y);
            // its title and what it is for
            int ty = r.y + thumbH + 6;
            dc.SetFont(font(13, true));
            dc.SetTextForeground(chosen ? accent : ink);
            auto title = wxControl::Ellipsize(s.title, dc, wxELLIPSIZE_END, r.width - 20);
            dc.DrawText(title, r.x + (r.width - dc.GetTextExtent(title).x) / 2, ty);
            dc.SetFont(font(12));
            dc.SetTextForeground(muted);
            int ly = ty + 21;
            for (auto& line : twoLines(dc, s.note, r.width - 20)) {
                dc.DrawText(line, r.x + (r.width - dc.GetTextExtent(line).x) / 2, ly);
                ly += 17;
            }
        }
    }
};

// The recent papers: the folder's name, and where it is.
class RecentList : public wxVListBox {
public:
    std::vector<fs::path> folders;
    std::function<void(const fs::path&)> open;
    int hover = -1;
    explicit RecentList(wxWindow* parent) : wxVListBox(parent, wxID_ANY, wxDefaultPosition, wxDefaultSize, wxBORDER_NONE) {
        SetBackgroundColour(paper);
        SetName("Recent papers");
        SetCursor(wxCursor(wxCURSOR_HAND));
        Bind(wxEVT_LEFT_UP, [this](wxMouseEvent& e) {
            int i = VirtualHitTest(e.GetY());
            if (i != wxNOT_FOUND && open) { auto f = folders[i]; CallAfter([this, f] { open(f); }); }
        });
        Bind(wxEVT_MOTION, [this](wxMouseEvent& e) { int i = VirtualHitTest(e.GetY()); if (i != hover) { hover = i; Refresh(); } });
        Bind(wxEVT_LEAVE_WINDOW, [this](wxMouseEvent&) { hover = -1; Refresh(); });
    }
    void set(std::vector<fs::path> list) { folders = std::move(list); SetItemCount(folders.size()); Refresh(); }
private:
    void OnDrawItem(wxDC& dc, const wxRect& r, size_t n) const override {
        const auto& f = folders[n];
        dc.SetFont(font(13, true));
        dc.SetTextForeground(ink);
        dc.DrawText(wxControl::Ellipsize(label(f.filename()), dc, wxELLIPSIZE_END, r.width - 20), r.x + 10, r.y + 6);
        dc.SetFont(font(11));
        dc.SetTextForeground(muted);
        dc.DrawText(wxControl::Ellipsize(shown(f.parent_path()), dc, wxELLIPSIZE_START, r.width - 20), r.x + 10, r.y + 25);
    }
    wxCoord OnMeasureItem(size_t) const override { return 48; }
    void OnDrawBackground(wxDC& dc, const wxRect& r, size_t n) const override {
        dc.SetPen(*wxTRANSPARENT_PEN);
        dc.SetBrush(wxBrush(int(n) == hover ? ui::select : paper));
        dc.DrawRoundedRectangle(r.Deflate(0, 1), 6);
    }
};

StartScreen::StartScreen(wxWindow* parent, const fs::path& templates, const fs::path& logo, Actions a)
    : wxPanel(parent, wxID_ANY), actions(std::move(a)) {
    SetBackgroundColour(card);
    auto row = new wxBoxSizer(wxHORIZONTAL);
    SetSizer(row);

    // the side: the app, open a paper, the recent ones
    side = panel(this, paper);
    side->SetMinSize({280, -1});
    auto s = new wxBoxSizer(wxVERTICAL);
    side->SetSizer(s);
    s->AddSpacer(26);
    auto brand = new wxBoxSizer(wxHORIZONTAL);
    wxImage goat(label(logo), wxBITMAP_TYPE_PNG);
    if (goat.IsOk()) {
        double k = side->GetContentScaleFactor();
        goat.Rescale(int(44 * k), int(44 * k), wxIMAGE_QUALITY_HIGH);
        brand->Add(new wxStaticBitmap(side, wxID_ANY, wxBitmap(goat, -1, k)), 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 12);
    }
    auto names = new wxBoxSizer(wxVERTICAL);
    names->Add(text(side, "GOATeX", 22, true));
    versionText = text(side, "", 12, false, muted);
    names->Add(versionText);
    brand->Add(names, 0, wxALIGN_CENTER_VERTICAL);
    s->Add(brand, 0, wxLEFT | wxRIGHT, 24);
    s->AddSpacer(26);
    backButton = new Button(side, "Back", 232, [this] { if (actions.back) actions.back(); });
    s->Add(backButton, 0, wxLEFT | wxBOTTOM, 24);
    auto openFolder = new Button(side, "Open folder...", 232, [this] { if (actions.openFolder) actions.openFolder(); });
    openFolder->SetToolTip("Open a paper's folder (Ctrl+O)");
    s->Add(openFolder, 0, wxLEFT | wxBOTTOM, 24);
    auto clone = new Button(side, "Open repository...", 232, [this] { if (actions.openRepository) actions.openRepository(); });
    clone->SetToolTip("Clone a Git repository into a new folder and open it");
    s->Add(clone, 0, wxLEFT, 24);
    s->AddSpacer(28);
    recentTitle = text(side, "RECENT", 12, true, muted);
    s->Add(recentTitle, 0, wxLEFT, 26);
    s->AddSpacer(6);
    recents = new RecentList(side);
    recents->open = [this](const fs::path& f) { if (actions.open) actions.open(f); };
    s->Add(recents, 1, wxEXPAND | wxLEFT | wxRIGHT | wxBOTTOM, 16);
    row->Add(side, 0, wxEXPAND);
    rule(this, row, true);

    // a new paper: its name and place, the template
    auto main = new wxBoxSizer(wxVERTICAL);
    main->AddSpacer(26);
    main->Add(text(this, "New paper", 24, true), 0, wxLEFT, 32);
    main->AddSpacer(4);
    main->Add(text(this, "Choose a template, name the paper's folder, and create it.", 13, false, muted), 0, wxLEFT, 32);
    main->AddSpacer(18);
    auto form = new wxBoxSizer(wxHORIZONTAL);
    auto caption = [&](const wxString& t) { form->Add(text(this, t, 13, false, muted), 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 8); };
    caption("Name");
    name = new wxTextCtrl(this, wxID_ANY, "Untitled paper", wxDefaultPosition, {220, 28}, wxTE_PROCESS_ENTER);
    name->SetFont(font(13));
    name->SetName("Paper folder name");
    form->Add(name, 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 16);
    caption("in");
    location = new wxTextCtrl(this, wxID_ANY, "", wxDefaultPosition, {-1, 28}, wxTE_PROCESS_ENTER);
    location->SetFont(font(13));
    location->SetName("Create in");
    form->Add(location, 1, wxALIGN_CENTER_VERTICAL | wxRIGHT, 6);
    auto browse = new Button(this, "Browse...", 82, [this] {
        wxDirDialog dialog(this, "Create the paper in", location->GetValue(), wxDD_DEFAULT_STYLE | wxDD_DIR_MUST_EXIST);
        if (dialog.ShowModal() == wxID_OK) { location->ChangeValue(dialog.GetPath()); setError(""); }
    });
    form->Add(browse, 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 14);
    auto createButton = new Button(this, "Create paper", 116, [this] { create(); }, 0, true);
    form->Add(createButton, 0, wxALIGN_CENTER_VERTICAL);
    main->Add(form, 0, wxEXPAND | wxLEFT | wxRIGHT, 32);
    error = text(this, "", 12, false, wxColour(196, 52, 46));
    main->Add(error, 0, wxLEFT | wxRIGHT | wxTOP, 32);
    error->Hide();   // (shown with a message, between the form and the gallery)
    main->AddSpacer(14);
    gallery = new TemplateGallery(this, templates);
    gallery->SetName("Templates");
    gallery->activate = [this] { create(); };
    main->Add(gallery, 1, wxEXPAND | wxLEFT | wxRIGHT, 18);
    row->Add(main, 1, wxEXPAND);

    for (auto field : {name, location}) {
        field->Bind(wxEVT_TEXT, [this](wxCommandEvent& e) { setError(""); e.Skip(); });
        field->Bind(wxEVT_TEXT_ENTER, [this](wxCommandEvent&) { create(); });
    }
    Bind(wxEVT_CHAR_HOOK, [this](wxKeyEvent& e) {
        if (e.GetKeyCode() == WXK_ESCAPE && backButton->IsShown() && actions.back) actions.back();
        else e.Skip();
    });
}

void StartScreen::show(const std::vector<fs::path>& recent, const fs::path& where, const wxString& back, const wxString& version) {
    recents->set(recent);
    recentTitle->Show(!recent.empty());
    location->ChangeValue(shown(where));
    // (a name no folder there has yet)
    wxString base = "Untitled paper", candidate = base;
    for (int n = 2; n < 100 && fs::exists(where / pathOf(candidate)); ++n) candidate = wxString::Format("%s %d", base, n);
    name->ChangeValue(candidate);
    setError("");
    versionText->SetLabel(version);
    backButton->SetLabel(back.empty() ? wxString("Back") : wxString::FromUTF8("\xE2\x86\x90  Back to ") + back);
    backButton->Show(!back.empty());
    side->Layout();
    Layout();
}

void StartScreen::focusName() { name->SetFocus(); name->SelectAll(); }

void StartScreen::create() {
    try {
        auto value = name->GetValue().Trim().Trim(false);
        if (value.empty() || value == "." || value == ".." || value.find_first_of("\\/:*?\"<>|") != wxString::npos)
            throw std::runtime_error("Enter a folder name without path separators or reserved characters.");
        auto base = pathOf(location->GetValue().Trim().Trim(false));
        if (!base.is_absolute() || !fs::is_directory(base)) throw std::runtime_error("Choose an existing folder to create the paper in.");
        auto starter = gallery->current();
        if (!starter) throw std::runtime_error("Choose a template.");
        auto target = base / pathOf(value);
        std::map<fs::path, std::string> contents;
        for (auto& file : fs::directory_iterator(starter->folder)) {
            auto ext = file.path().extension();
            if ((ext == ".tex" || ext == ".bib") && file.is_regular_file() && !file.is_symlink())
                contents.emplace(file.path().filename(), bytes(file.path()));
        }
        if (!contents.count("main.tex")) throw std::runtime_error("This template is missing main.tex.");
        if (!fs::create_directory(target)) throw std::runtime_error("This folder already exists. Choose a different paper name.");
        for (const auto& [file, data] : contents) put(target / file, data);
        if (actions.open) actions.open(target);
    } catch (const std::exception& e) {
        setError(wxString::FromUTF8(e.what()));
        Layout();
    }
}

void StartScreen::setError(const wxString& message) {
    if (message == error->GetLabel() && error->IsShown() == !message.empty()) return;
    error->SetLabel(message);
    error->Show(!message.empty());
    Layout();
}
