#include "comment_panel.h"
#include "widgets.h"

#include <wx/config.h>
#include <wx/scrolwin.h>
#include <algorithm>
#include <array>
#include <map>
#include <set>
#include <tuple>

namespace {
using std::string;
wxString native(const string& s) { return wxString::FromUTF8(s); }
string trimmed(wxString s) { return s.Trim().Trim(false).ToStdString(wxConvUTF8); }

wxString location(const CommentAnchor& a) {
    auto result = label(a.file.filename()) + wxString::Format(":L%d", a.startLine);
    if (a.endLine > a.startLine) result += wxString::Format("-%d", a.endLine);
    return result;
}

wxString quote(const CommentAnchor& a, size_t limit) {
    auto q = native(a.quote);
    q.Replace("\r", ""); q.Replace("\n", " ");
    if (q.empty()) return {};
    if (q.length() > limit) q = q.Left(limit) + wxString::FromUTF8("…");
    return wxString::FromUTF8("“") + q + wxString::FromUTF8("”");
}

wxString timestamp(const string& iso) {
    wxDateTime t;
    if (iso.size() < 19 || !t.ParseISOCombined(native(iso.substr(0, 19)))) return {};
    if (iso.back() == 'Z') t.MakeFromUTC();
    return t.Format("%b %d, %H:%M");
}

// Write user text literally. wxStaticText normally interprets ampersands as
// mnemonics and a single long URL can force the entire side pane wider.
void wrap(wxStaticText* label, wxString value, int width) {
    value.Replace("\r", "");
    label->SetMinSize(wxDefaultSize);
    label->SetLabelText(value);
    label->Wrap(width);
    label->SetMinSize({1, label->GetBestSize().y});
    label->Show(!value.empty());
}

ui::Button* button(wxWindow* parent, const wxString& name, int width,
                   std::function<void()> action, bool primary = false) {
    auto* b = new ui::Button(parent, name, width, std::move(action), 0, primary);
    b->Bind(wxEVT_SET_FOCUS, [b](wxFocusEvent& e) { b->on(true); e.Skip(); });
    b->Bind(wxEVT_KILL_FOCUS, [b](wxFocusEvent& e) { b->on(false); e.Skip(); });
    return b;
}

wxTextCtrl* editor(wxWindow* parent, const wxString& name, int height) {
    auto* field = new wxTextCtrl(parent, wxID_ANY, "", wxDefaultPosition, {1, height},
                                 wxTE_MULTILINE | wxTE_WORDWRAP | wxBORDER_SIMPLE);
    field->SetMinSize({1, height});
    field->SetName(name);
    field->SetFont(ui::font(13));
    field->SetForegroundColour(ui::ink);
    field->SetBackgroundColour(ui::card);
    return field;
}
} // namespace

struct CommentPanel::Impl {
    CommentPanel& pane;
    Comments& model;
    wxConfigBase& settings;
    Capture capture;
    Jump jump;
    Changed changed;
    wxTextCtrl *author, *body;
    wxPanel* composer;
    wxStaticText *draftLocation, *draftQuote, *error, *empty;
    wxScrolledWindow* list;
    wxBoxSizer* rows;
    ui::Button* add;
    std::array<ui::Button*, 3> filters{};
    enum { Open, Resolved, All };
    int filter = Open;
    bool queued = false, scrollToActive = false, resetCards = false;
    fs::path file;
    string active;
    std::optional<CommentAnchor> draft;

    struct Card {
        wxPanel *panel, *stripe;
        wxBoxSizer* content;
        wxTextCtrl* reply;
        CommentThread shown;
    };
    std::map<string, Card> cards;

    Impl(CommentPanel& owner, Comments& comments, wxConfigBase& config, Capture get,
         Jump go, Changed save)
        : pane(owner), model(comments), settings(config), capture(std::move(get)),
          jump(std::move(go)), changed(std::move(save)) {
        pane.SetBackgroundColour(ui::paper);
        pane.SetMinSize({300, -1});
        pane.SetName("Comments panel");
        auto* layout = new wxBoxSizer(wxVERTICAL);
        pane.SetSizer(layout);
        auto* heading = new wxBoxSizer(wxHORIZONTAL);
        heading->Add(ui::text(&pane, "Comments", 16, true), 1, wxALIGN_CENTER_VERTICAL);
        add = button(&pane, "+ Comment", 97, [this] { pane.startNew(); }, true);
        add->SetToolTip("Comment on the selection or cursor (Ctrl+Alt+M)");
        heading->Add(add);
        layout->Add(heading, 0, wxEXPAND | wxALL, 12);
        auto* who = new wxBoxSizer(wxHORIZONTAL);
        who->Add(ui::text(&pane, "As", 13, false, ui::muted), 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 8);
        author = new wxTextCtrl(&pane, wxID_ANY, settings.Read("commentUser", "Author"));
        author->SetName("Comment author");
        author->SetFont(ui::font(13));
        author->SetForegroundColour(ui::ink);
        author->SetBackgroundColour(ui::card);
        author->SetMaxLength(60);
        author->SetHint("Your name");
        author->Bind(wxEVT_TEXT, [this](wxCommandEvent&) { settings.Write("commentUser", native(user())); });
        who->Add(author, 1);
        layout->Add(who, 0, wxEXPAND | wxLEFT | wxRIGHT, 12);
        auto* tabs = new wxBoxSizer(wxHORIZONTAL);
        for (int i = 0; i < 3; ++i) {
            auto* b = new ui::Button(&pane, "", i == Resolved ? 108 : i == Open ? 85 : 71,
                [this, i] { filter = i; list->Scroll(0, 0); pane.refresh(); });
            b->Bind(wxEVT_SET_FOCUS, [b](wxFocusEvent& e) { b->on(true); e.Skip(); });
            b->Bind(wxEVT_KILL_FOCUS, [this, b, i](wxFocusEvent& e) { b->on(i == filter); e.Skip(); });
            filters[i] = b;
            tabs->Add(b);
            if (i != All) tabs->AddSpacer(6);
        }
        layout->Add(tabs, 0, wxEXPAND | wxALL, 12);
        error = ui::text(&pane, "", 12, false, ui::accent);
        layout->Add(error, 0, wxEXPAND | wxLEFT | wxRIGHT | wxBOTTOM, 12);
        error->Hide();
        composer = ui::panel(&pane, ui::card);
        auto* form = new wxBoxSizer(wxVERTICAL);
        composer->SetSizer(form);
        draftLocation = ui::text(composer, "", 12, true, ui::accent);
        draftQuote = ui::text(composer, "", 13, false, ui::muted);
        for (auto* t : {draftLocation, draftQuote}) {
            t->SetBackgroundColour(ui::card);
            form->Add(t, 0, wxEXPAND | wxLEFT | wxRIGHT | wxTOP, 8);
        }
        body = editor(composer, "New comment", 68);
        body->SetToolTip("Ctrl+Enter to post, Escape to cancel");
        form->Add(body, 0, wxEXPAND | wxALL, 8);
        auto* actions = new wxBoxSizer(wxHORIZONTAL);
        actions->Add(button(composer, "Comment", 88, [this] { post(); }, true));
        actions->Add(button(composer, "Cancel", 67, [this] { cancel(); }), 0, wxLEFT, 6);
        form->Add(actions, 0, wxLEFT | wxBOTTOM, 8);
        layout->Add(composer, 0, wxEXPAND | wxLEFT | wxRIGHT | wxBOTTOM, 10);
        composer->Hide();
        auto composeKey = [this](wxKeyEvent& e) {
            if (e.GetKeyCode() == WXK_ESCAPE) cancel();
            else if (e.CmdDown() && (e.GetKeyCode() == WXK_RETURN || e.GetKeyCode() == WXK_NUMPAD_ENTER)) post();
            else e.Skip();
        };
        // The native multiline EDIT can receive Return directly on Windows
        // without first forwarding a character hook to the control.
        body->Bind(wxEVT_CHAR_HOOK, composeKey);
        body->Bind(wxEVT_KEY_DOWN, composeKey);
        list = new wxScrolledWindow(&pane, wxID_ANY, wxDefaultPosition, wxDefaultSize,
                                    wxVSCROLL | wxBORDER_NONE | wxTAB_TRAVERSAL);
        list->SetName("Comment threads");
        list->SetScrollRate(0, 10);
        list->SetBackgroundColour(ui::paper);
        rows = new wxBoxSizer(wxVERTICAL);
        list->SetSizer(rows);
        empty = ui::text(list, "", 13, false, ui::muted);
        layout->Add(list, 1, wxEXPAND);
        render();
    }

    string user() const {
        auto s = trimmed(author->GetValue());
        return s.empty() ? "Author" : s;
    }
    template<class F> void run(F operation) {
        error->Hide();
        try { operation(); }
        catch (const std::exception& e) {
            wrap(error, native(e.what()), 267);
            error->SetToolTip(native(e.what()));
        }
        pane.Layout();
        pane.refresh();
    }
    void showDraft() {
        wrap(draftLocation, location(*draft), 252);
        wrap(draftQuote, quote(*draft, 80), 252);
        draftQuote->SetToolTip(native(draft->quote));
        composer->Show();
        pane.Layout();
    }
    void cancel() {
        draft.reset();
        body->ChangeValue("");
        composer->Hide();
        pane.Layout();
        add->SetFocus();
    }
    void post() {
        auto text = trimmed(body->GetValue());
        if (!draft || text.empty()) { body->SetFocus(); return; }
        run([&] {
            active = model.create(*draft, user(), text);
            if (filter == Resolved) filter = Open;
            scrollToActive = true;
            cancel();
            changed();
        });
    }
    void respond(const string& id, wxTextCtrl* field) {
        auto text = trimmed(field->GetValue());
        if (text.empty()) { field->SetFocus(); return; }
        run([&] {
            model.reply(id, user(), text);
            active = id;
            field->ChangeValue("");
            changed();
        });
    }
    void remove(const string& id) {
        run([&] {
            model.remove(id);
            if (active == id) active.clear();
            changed();
        });
    }
    void go(const string& id) {
        run([&] { active = id; jump(id); });
    }

    Card makeCard(const string& id) {
        Card c{};
        c.panel = ui::panel(list, ui::card);
        auto* row = new wxBoxSizer(wxHORIZONTAL);
        c.panel->SetSizer(row);
        c.stripe = ui::panel(c.panel, ui::line);
        c.stripe->SetMinSize({3, -1});
        row->Add(c.stripe, 0, wxEXPAND);
        auto* col = new wxBoxSizer(wxVERTICAL);
        row->Add(col, 1, wxEXPAND | wxALL, 9);
        c.content = new wxBoxSizer(wxVERTICAL);
        col->Add(c.content, 0, wxEXPAND);
        auto* bar = new wxBoxSizer(wxHORIZONTAL);
        c.reply = editor(c.panel, "Reply", 36);
        c.reply->SetToolTip("Enter to reply, Shift+Enter for a new line");
        auto send = [this, id, field = c.reply] { respond(id, field); };
        auto replyKey = [send](wxKeyEvent& e) {
            if (!e.ShiftDown() && (e.GetKeyCode() == WXK_RETURN || e.GetKeyCode() == WXK_NUMPAD_ENTER)) send();
            else e.Skip();
        };
        c.reply->Bind(wxEVT_CHAR_HOOK, replyKey);
        c.reply->Bind(wxEVT_KEY_DOWN, replyKey);
        bar->Add(c.reply, 1, wxALIGN_CENTER_VERTICAL);
        bar->Add(button(c.panel, "Reply", 56, send), 0, wxLEFT | wxALIGN_CENTER_VERTICAL, 6);
        col->Add(bar, 0, wxEXPAND | wxTOP, 8);
        c.panel->Bind(wxEVT_LEFT_UP, [this, id](wxMouseEvent&) { go(id); });
        return c;
    }

    void update(Card& c, const CommentThread& thread) {
        c.stripe->SetBackgroundColour(active == thread.id ? ui::accent : ui::line);
        c.stripe->Refresh();
        const auto& old = c.shown;
        if (old.id == thread.id && old.resolved == thread.resolved && old.file == thread.file &&
            old.startLine == thread.startLine && old.endLine == thread.endLine && old.quote == thread.quote &&
            old.text == thread.text && old.user == thread.user && old.createdAt == thread.createdAt &&
            std::equal(old.replies.begin(), old.replies.end(), thread.replies.begin(), thread.replies.end(),
                [](const CommentReply& a, const CommentReply& b) {
                    return a.id == b.id && a.text == b.text && a.user == b.user && a.createdAt == b.createdAt;
                })) return;
        c.shown = thread;
        auto* p = c.panel;
        auto* stack = c.content;
        stack->Clear(true);
        auto id = thread.id;
        auto click = [this, id](wxMouseEvent&) { go(id); };
        auto line = [&](const wxString& s, int px, bool bold, wxColour colour, int indent = 0) {
            auto* t = ui::text(p, "", px, bold, colour);
            t->SetBackgroundColour(ui::card);
            wrap(t, s, 236 - indent);
            t->Bind(wxEVT_LEFT_UP, click);
            t->SetCursor(wxCursor(wxCURSOR_HAND));
            stack->Add(t, 0, wxEXPAND | wxLEFT, indent);
            stack->AddSpacer(4);
            return t;
        };
        auto byline = [&](const CommentReply& a, int indent) {
            auto* bar = new wxBoxSizer(wxHORIZONTAL);
            auto name = a.user.empty() ? wxString("Author") : native(a.user);
            auto* who = ui::text(p, "", 13, true);
            who->SetWindowStyleFlag(wxST_ELLIPSIZE_END);
            who->SetLabelText(name);
            who->SetToolTip(name);
            who->SetMinSize({1, 18});
            auto* time = ui::text(p, timestamp(a.createdAt), 12, false, ui::muted);
            time->SetToolTip(native(a.createdAt));
            for (auto* t : {who, time}) {
                t->SetBackgroundColour(ui::card);
                t->Bind(wxEVT_LEFT_UP, click);
            }
            bar->Add(who, 1, wxRIGHT, 6);
            bar->Add(time);
            stack->Add(bar, 0, wxEXPAND | wxLEFT, indent);
            stack->AddSpacer(3);
        };
        byline(thread, 0);
        auto* loc = button(p, location(thread), 236, [this, id] { go(id); });
        wxClientDC dc(loc); dc.SetFont(loc->GetFont());
        loc->SetLabel(wxControl::Ellipsize(location(thread), dc, wxELLIPSIZE_MIDDLE, 222));
        loc->SetToolTip("Jump to " + label(thread.file) + wxString::Format(", line %d", thread.startLine));
        stack->Add(loc, 0, wxEXPAND | wxBOTTOM, 5);
        if (!thread.quote.empty()) line(quote(thread, 120), 12, false, ui::muted)->SetToolTip(native(thread.quote));
        line(native(thread.text), 14, false, thread.resolved ? ui::muted : ui::ink);
        auto* actions = new wxBoxSizer(wxHORIZONTAL);
        actions->Add(button(p, thread.resolved ? "Reopen" : "Resolve", 75, [this, id] {
            run([&] {
                auto* t = model.find(id);
                if (!t) return;
                const bool resolve = !t->resolved;
                model.status(id, resolve, user());
                if (resolve && active == id) active.clear();
                changed();
            });
        }));
        actions->Add(button(p, "Delete", 65, [this, id] { remove(id); }), 0, wxLEFT, 6);
        stack->Add(actions);
        for (const auto& reply : thread.replies) {
            stack->AddSpacer(8);
            byline(reply, 12);
            line(native(reply.text), 13, false, ui::ink, 12);
            stack->Add(button(p, "Delete reply", 96, [this, rid = reply.id] { remove(rid); }), 0, wxLEFT, 12);
        }
        p->Layout();
    }

    void render() {
        error->SetForegroundColour(wxColour(ui::dark ? "#ffaba0" : "#b42318"));
        const auto& threads = model.threads();
        int count = model.openCount(), total = int(threads.size());
        const wxString names[] = {wxString::Format("Open (%d)", count),
            wxString::Format("Resolved (%d)", total - count), wxString::Format("All (%d)", total)};
        for (int i = 0; i < 3; ++i) {
            filters[i]->SetName(names[i]); filters[i]->SetLabel(names[i]); filters[i]->on(i == filter);
        }
        add->Enable(!file.empty());
        const auto top = list->GetViewStart().y;
        list->Freeze();
        rows->Clear(false);
        std::set<string> ids;
        std::vector<const CommentThread*> shown;
        for (const auto& t : threads) {
            ids.insert(t.id);
            if (filter == All || (filter == Resolved) == t.resolved) shown.push_back(&t);
        }
        if (!ids.count(active)) active.clear();
        for (auto it = cards.begin(); it != cards.end();) {
            if (resetCards || !ids.count(it->first)) {
                it->second.panel->Destroy();
                it = cards.erase(it);
            } else ++it;
        }
        std::stable_sort(shown.begin(), shown.end(), [&](auto* a, auto* b) {
            if ((a->file == file) != (b->file == file)) return a->file == file;
            return std::tie(a->file, a->startLine, a->createdAt) < std::tie(b->file, b->startLine, b->createdAt);
        });
        for (const auto& t : threads) {
            auto it = cards.find(t.id);
            if (it != cards.end() && filter != All && (filter == Resolved) != t.resolved)
                it->second.panel->Hide();
        }
        for (const auto* t : shown) {
            auto it = cards.find(t->id);
            if (it == cards.end()) it = cards.emplace(t->id, makeCard(t->id)).first;
            auto& card = it->second;
            update(card, *t);
            card.panel->Show();
            rows->Add(card.panel, 0, wxEXPAND | wxLEFT | wxRIGHT | wxBOTTOM, 10);
        }
        empty->Show(shown.empty());
        if (shown.empty()) {
            empty->SetLabel(filter == Open ? "No open comments yet." :
                            filter == Resolved ? "No resolved comments." : "No comments yet.");
            rows->Add(empty, 0, wxALL, 12);
        }
        list->Layout(); list->FitInside();
        list->Scroll(0, resetCards ? 0 : top);
        if (scrollToActive && cards.count(active)) {
            auto* p = cards.at(active).panel;
            if (p->IsShown()) list->Scroll(0, std::max(0, list->GetViewStart().y + p->GetPosition().y / 10));
        }
        scrollToActive = resetCards = false;
        list->Thaw();
        pane.Layout();
    }
};

CommentPanel::CommentPanel(wxWindow* parent, Comments& comments, wxConfigBase& settings,
                           Capture capture, Jump jump, Changed changed)
    : wxPanel(parent), impl(std::make_unique<Impl>(*this, comments, settings, std::move(capture),
                                                  std::move(jump), std::move(changed))) {}
CommentPanel::~CommentPanel() = default;

void CommentPanel::refresh() {
    if (impl->queued) return;
    impl->queued = true;
    // Do not destroy a clicked control while its event handler is running.
    CallAfter([this] { impl->queued = false; impl->render(); });
}
void CommentPanel::reset() {
    impl->file.clear();
    impl->active.clear();
    impl->draft.reset();
    impl->body->ChangeValue("");
    impl->composer->Hide();
    impl->error->Hide();
    impl->resetCards = true;
    impl->filter = Impl::Open;
    refresh();
}
void CommentPanel::startNew() {
    impl->run([&] {
        auto anchor = impl->capture();
        if (!anchor) return;
        impl->draft = std::move(anchor);
        if (impl->filter == Impl::Resolved) impl->filter = Impl::Open;
        impl->showDraft();
        impl->body->SetFocus();
    });
}
void CommentPanel::activate(const string& id) {
    impl->active = id;
    if (auto* t = impl->model.find(id); t && impl->filter != Impl::All &&
        (impl->filter == Impl::Resolved) != t->resolved) impl->filter = Impl::All;
    impl->scrollToActive = true;
    refresh();
}
const string& CommentPanel::activeId() const { return impl->active; }
bool CommentPanel::composing() const { return impl->draft.has_value(); }
void CommentPanel::setFile(const fs::path& file) {
    impl->file = file;
    refresh();
}
void CommentPanel::mapDraft(const fs::path& file, const string& textAfter, int start, int removed, int inserted) {
    if (impl->draft && impl->draft->file == file && mapComment(*impl->draft, textAfter, start, removed, inserted))
        impl->showDraft();
}
