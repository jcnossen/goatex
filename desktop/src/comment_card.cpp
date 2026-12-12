#include "comment_card.h"
#include "widgets.h"

#include <wx/config.h>
#include <algorithm>

namespace {
using std::string;
wxString native(const string& s) { return wxString::FromUTF8(s); }
string trimmed(wxString s) { return s.Trim().Trim(false).ToStdString(wxConvUTF8); }

wxString location(const CommentAnchor& a) {
    auto result = label(a.file.filename()) + wxString::Format(":L%d", a.startLine);
    if (a.endLine > a.startLine) result += wxString::Format("-%d", a.endLine);
    return result;
}

wxString timestamp(const string& iso) {
    wxDateTime t;
    if (iso.size() < 19 || !t.ParseISOCombined(native(iso.substr(0, 19)))) return {};
    if (iso.back() == 'Z') t.MakeFromUTC();
    return t.Format("%b %d, %H:%M");
}

// User text written literally: wxStaticText reads ampersands as mnemonics, and a long URL
// must not widen the card.
wxStaticText* paragraph(wxWindow* parent, wxString value, int width, int px, bool bold, wxColour colour) {
    value.Replace("\r", "");
    auto* t = ui::text(parent, "", px, bold, colour);
    t->SetBackgroundColour(ui::card);
    t->SetLabelText(value);
    t->Wrap(width);
    t->SetMinSize({1, t->GetBestSize().y});
    return t;
}

ui::Button* button(wxWindow* parent, const wxString& name, int width, std::function<void()> action,
                   bool primary = false) {
    auto* b = new ui::Button(parent, name, width, std::move(action), 0, primary);
    b->Bind(wxEVT_SET_FOCUS, [b](wxFocusEvent& e) { b->on(true); e.Skip(); });
    b->Bind(wxEVT_KILL_FOCUS, [b](wxFocusEvent& e) { b->on(false); e.Skip(); });
    return b;
}

wxTextCtrl* editor(wxWindow* parent, const wxString& name, int height, const wxString& hint, long style = 0) {
    auto* field = new wxTextCtrl(parent, wxID_ANY, "", wxDefaultPosition, {1, height},
                                 wxTE_MULTILINE | wxTE_WORDWRAP | wxBORDER_SIMPLE | style, wxDefaultValidator, name);
    field->SetMinSize({1, height});
    field->SetName(name);
    field->SetFont(ui::font(13));
    field->SetForegroundColour(ui::ink);
    field->SetBackgroundColour(ui::card);
    field->SetHint(hint);
    return field;
}
} // namespace

struct CommentCard::Impl {
    CommentCard& card;
    Comments& model;
    wxConfigBase& settings;
    Changed changed, folded;
    Jump jump;
    string active;
    std::optional<CommentAnchor> draft;
    Where where = Where::Page;
    bool peek = false, queued = false, focusNext = false;
    int width = 300;
    string built;   // what the card shows now: a thread's id, replies and status, or "new"
    wxTextCtrl *author = nullptr, *body = nullptr, *reply = nullptr;
    wxStaticText* error = nullptr;

    Impl(CommentCard& owner, Comments& comments, wxConfigBase& config, Changed save, Changed closed, Jump go)
        : card(owner), model(comments), settings(config), changed(std::move(save)), folded(std::move(closed)),
          jump(std::move(go)) {}

    string user() const {
        auto s = trimmed(settings.Read("commentUser", "Author"));
        return s.empty() ? "Author" : s;
    }
    string signature() const {
        if (draft) return "new";
        auto* t = model.find(active);
        if (!t) return {};
        string s = t->id + (t->resolved ? ":r" : ":o") + std::to_string(t->startLine) + ":" + t->text;
        for (const auto& r : t->replies) s += ":" + r.id;
        return s;
    }
    template<class F> void run(F operation) {
        try { operation(); }
        catch (const std::exception& e) {
            if (error) {
                error->SetLabelText(native(e.what()));
                error->Wrap(width - 24);
                error->Show();
                resize();
            }
        }
    }
    void resize() {
        card.Layout();
        auto height = card.GetSizer() ? card.GetSizer()->GetMinSize().y : 40;
        card.SetSize(width, height);
        card.Layout();
        card.Refresh();
    }
    // Clicking or typing in a card shown by hovering keeps it open.
    void keepOnInput(wxWindow* w) {
        w->Bind(wxEVT_LEFT_DOWN, [this](wxMouseEvent& e) { if (!draft) peek = false; e.Skip(); });
        w->Bind(wxEVT_SET_FOCUS, [this](wxFocusEvent& e) { if (!draft) peek = false; e.Skip(); });
        for (auto* child : w->GetChildren()) keepOnInput(child);
    }
    void post() {
        if (!draft || !body) return;
        auto text = trimmed(body->GetValue());
        if (text.empty()) { body->SetFocus(); return; }
        run([&] {
            model.create(*draft, user(), text);
            changed();
            card.fold();   // posted: folded to its marker
        });
    }
    void respond() {
        if (!reply) return;
        auto text = trimmed(reply->GetValue());
        if (text.empty()) { reply->SetFocus(); return; }
        run([&] {
            model.reply(active, user(), text);
            reply->ChangeValue("");   // posted: the field starts empty again
            peek = false;
            changed();
            rebuild(true);
        });
    }
    void build() {
        built = signature();
        card.Freeze();
        // Keep what is typed when the thread gains a reply meanwhile.
        wxString typed = reply ? reply->GetValue() : wxString();
        card.DestroyChildren();
        author = body = reply = nullptr;
        auto* s = new wxBoxSizer(wxVERTICAL);
        card.SetSizer(s);
        const int inner = width - 24;
        error = paragraph(&card, "", inner, 12, false, wxColour(ui::dark ? "#ffaba0" : "#b42318"));
        error->Hide();
        if (draft) {
            auto* who = new wxBoxSizer(wxHORIZONTAL);
            auto* as = ui::text(&card, "As", 13, false, ui::muted);
            as->SetBackgroundColour(ui::card);
            who->Add(as, 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 8);
            author = new wxTextCtrl(&card, wxID_ANY, settings.Read("commentUser", "Author"), wxDefaultPosition,
                                    wxDefaultSize, 0, wxDefaultValidator, "Comment author");
            author->SetFont(ui::font(13));
            author->SetForegroundColour(ui::ink);
            author->SetBackgroundColour(ui::card);
            author->SetMaxLength(60);
            author->SetHint("Your name");
            author->Bind(wxEVT_TEXT, [this](wxCommandEvent&) { settings.Write("commentUser", author->GetValue()); });
            who->Add(author, 1);
            s->Add(who, 0, wxEXPAND | wxLEFT | wxRIGHT | wxTOP, 12);
            body = editor(&card, "New comment", 62, "Add a comment... (Ctrl+Enter to post, Esc to cancel)");
            s->Add(body, 0, wxEXPAND | wxLEFT | wxRIGHT | wxTOP, 12);
            auto key = [this](wxKeyEvent& e) {
                if (e.GetKeyCode() == WXK_ESCAPE) card.fold();
                else if (e.CmdDown() && (e.GetKeyCode() == WXK_RETURN || e.GetKeyCode() == WXK_NUMPAD_ENTER)) post();
                else e.Skip();
            };
            // The native multiline EDIT can receive Return without a character hook first.
            body->Bind(wxEVT_CHAR_HOOK, key);
            body->Bind(wxEVT_KEY_DOWN, key);
            auto* actions = new wxBoxSizer(wxHORIZONTAL);
            actions->Add(button(&card, "Comment", 88, [this] { post(); }, true));
            actions->Add(button(&card, "Cancel", 67, [this] { card.fold(); }), 0, wxLEFT, 6);
            s->Add(actions, 0, wxALL, 12);
            s->Add(error, 0, wxEXPAND | wxLEFT | wxRIGHT | wxBOTTOM, 12);
        } else if (auto* t = model.find(active)) {
            const auto id = t->id;
            auto* top = new wxBoxSizer(wxHORIZONTAL);
            top->Add(button(&card, t->resolved ? "Reopen" : "Resolve", 75, [this, id] {
                run([&] {
                    auto* thread = model.find(id);
                    if (!thread) return;
                    bool resolve = !thread->resolved;
                    model.status(id, resolve, user());
                    changed();
                    if (resolve) card.fold();   // resolved: only its faint marker stays
                    else rebuild(true);
                });
            }));
            top->Add(button(&card, "Delete", 65, [this, id] {
                run([&] { model.remove(id); changed(); card.fold(); });
            }), 0, wxLEFT, 6);
            top->AddStretchSpacer();
            auto* close = button(&card, wxString::FromUTF8("\xe2\x96\xb4"), 28, [this] { card.fold(); });
            close->SetToolTip("Fold (Esc)");
            close->SetName("Fold");
            top->Add(close);
            s->Add(top, 0, wxEXPAND | wxLEFT | wxRIGHT | wxTOP, 10);
            // The commented place: a click selects its text.
            auto* where = ui::text(&card, location(*t), 12, false, ui::accent);
            where->SetBackgroundColour(ui::card);
            where->SetCursor(wxCursor(wxCURSOR_HAND));
            where->SetToolTip("Select the commented text");
            where->Bind(wxEVT_LEFT_UP, [this, id](wxMouseEvent&) { run([&] { jump(id); }); });
            s->Add(where, 0, wxLEFT | wxRIGHT | wxTOP, 10);
            auto message = [&](const CommentReply& m, bool root) {
                const int indent = root ? 0 : 12;
                auto* bar = new wxBoxSizer(wxHORIZONTAL);
                auto name = m.user.empty() ? wxString("Author") : native(m.user);
                auto* who = ui::text(&card, "", 13, true);
                who->SetBackgroundColour(ui::card);
                who->SetWindowStyleFlag(wxST_ELLIPSIZE_END);
                who->SetLabelText(name);
                who->SetMinSize({1, 18});
                auto* time = ui::text(&card, timestamp(m.createdAt), 12, false, ui::muted);
                time->SetBackgroundColour(ui::card);
                time->SetToolTip(native(m.createdAt));
                bar->Add(who, 1, wxRIGHT, 6);
                bar->Add(time, 0, wxALIGN_CENTER_VERTICAL);
                if (!root) {
                    auto* remove = button(&card, wxString::FromUTF8("×"), 26, [this, rid = m.id] {
                        run([&] { model.remove(rid); changed(); rebuild(true); });
                    });
                    remove->SetName("Delete reply");
                    remove->SetToolTip("Delete this reply");
                    bar->Add(remove, 0, wxLEFT, 6);
                }
                auto* item = new wxBoxSizer(wxVERTICAL);
                item->Add(bar, 0, wxEXPAND);
                item->AddSpacer(2);
                item->Add(paragraph(&card, native(m.text), inner - indent, root ? 14 : 13, false,
                                    t->resolved ? ui::muted : ui::ink), 0, wxEXPAND);
                auto* row = new wxBoxSizer(wxHORIZONTAL);
                row->AddSpacer(indent);
                row->Add(item, 1, wxEXPAND);
                s->Add(row, 0, wxEXPAND | wxTOP | wxLEFT | wxRIGHT, 10);
            };
            message(*t, true);
            for (const auto& r : t->replies) message(r, false);
            auto* row = new wxBoxSizer(wxHORIZONTAL);
            reply = editor(&card, "Reply", 32, "Reply... (Enter to send)", wxTE_NO_VSCROLL);
            reply->ChangeValue(typed);
            auto key = [this](wxKeyEvent& e) {
                if (e.GetKeyCode() == WXK_ESCAPE) card.fold();
                else if (!e.ShiftDown() && (e.GetKeyCode() == WXK_RETURN || e.GetKeyCode() == WXK_NUMPAD_ENTER)) respond();
                else e.Skip();
            };
            reply->Bind(wxEVT_CHAR_HOOK, key);
            reply->Bind(wxEVT_KEY_DOWN, key);
            row->Add(reply, 1, wxALIGN_CENTER_VERTICAL);
            row->Add(button(&card, "Reply", 56, [this] { respond(); }), 0, wxLEFT | wxALIGN_CENTER_VERTICAL, 6);
            s->Add(row, 0, wxEXPAND | wxALL, 10);
            s->Add(error, 0, wxEXPAND | wxLEFT | wxRIGHT | wxBOTTOM, 10);
        }
        keepOnInput(&card);
        card.Thaw();
        resize();
    }
    // Never destroy a clicked control while its handler runs.
    void rebuild(bool focusReply = false) {
        if (queued) return;
        queued = true;
        card.CallAfter([this, focusReply] {
            queued = false;
            if (!card.open()) return;
            build();
            if (focusReply && reply) reply->SetFocus();
        });
    }
};

CommentCard::CommentCard(wxWindow* parent, Comments& comments, wxConfigBase& settings,
                         Changed changed, Changed folded, Jump jump)
    : wxPanel(parent, wxID_ANY, wxDefaultPosition, {300, 40}, wxBORDER_NONE | wxTAB_TRAVERSAL, "Comment card"),
      impl(std::make_unique<Impl>(*this, comments, settings, std::move(changed), std::move(folded), std::move(jump))) {
    SetBackgroundStyle(wxBG_STYLE_PAINT);
    Bind(wxEVT_PAINT, [this](wxPaintEvent&) {
        wxAutoBufferedPaintDC dc(this);
        auto size = GetClientSize();
        dc.SetBackground(wxBrush(ui::card));
        dc.Clear();
        dc.SetBrush(*wxTRANSPARENT_BRUSH);
        dc.SetPen(wxPen(ui::dark ? wxColour("#59606b") : wxColour("#c9c9d1")));
        dc.DrawRectangle(0, 0, size.x, size.y);
    });
    Hide();
}
CommentCard::~CommentCard() = default;

void CommentCard::showThread(const std::string& id, Where where, bool peek) {
    impl->draft.reset();
    impl->active = id;
    impl->where = where;
    impl->peek = peek;
    impl->build();
}
void CommentCard::showNew(CommentAnchor anchor, Where where) {
    impl->active.clear();
    impl->draft = std::move(anchor);
    impl->where = where;
    impl->peek = false;
    impl->focusNext = true;   // the text field focused once the card is placed
    impl->build();
}
void CommentCard::fold() {
    bool was = open();
    impl->active.clear();
    impl->draft.reset();
    impl->peek = false;
    impl->reply = impl->body = nullptr;
    Hide();
    if (was) impl->folded();
}
void CommentCard::place(wxWindow* host, wxPoint pos, int width) {
    if (GetParent() != host) Reparent(host);
    if (width != impl->width) {
        impl->width = width;
        impl->build();
    }
    if (GetPosition() != pos) Move(pos);
    if (!IsShown()) Show();
    Raise();
    if (impl->focusNext && impl->body) {
        impl->focusNext = false;
        impl->body->SetFocus();
    }
}
void CommentCard::refresh() {
    if (!open()) return;
    if (!impl->draft && !impl->model.find(impl->active)) { fold(); return; }
    impl->built.clear();
    impl->rebuild();
}
const std::string& CommentCard::activeId() const { return impl->active; }
bool CommentCard::composing() const { return impl->draft.has_value(); }
const std::optional<CommentAnchor>& CommentCard::draft() const { return impl->draft; }
CommentCard::Where CommentCard::where() const { return impl->where; }
bool CommentCard::peeking() const { return impl->peek; }
void CommentCard::keep() { impl->peek = false; }
bool CommentCard::busy() const {
    for (auto* w = wxWindow::FindFocus(); w; w = w->GetParent())
        if (w == this) return true;
    for (auto* field : {impl->body, impl->reply})
        if (field && !trimmed(field->GetValue()).empty()) return true;
    return false;
}
bool CommentCard::hovered() const {
    if (!IsShown()) return false;
    for (auto* w = wxFindWindowAtPoint(wxGetMousePosition()); w; w = w->GetParent())
        if (w == this) return true;
    return false;
}
void CommentCard::mapDraft(const fs::path& file, const std::string& textAfter, int start, int removed, int inserted) {
    if (impl->draft && impl->draft->file == file)
        mapComment(*impl->draft, textAfter, start, removed, inserted);
}
