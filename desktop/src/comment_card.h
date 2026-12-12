#pragma once

#include "comments.h"
#include <wx/panel.h>
#include <wx/timer.h>
#include <functional>
#include <memory>
#include <optional>

class wxConfigBase;

// One comment thread, or a new comment, in a card over the pages or the LaTeX source, beside its
// marker. Hovering a marker or highlight shows it ("peek"); a click on it or in it keeps it open.
class CommentCard final : public wxPanel {
public:
    using Changed = std::function<void()>;
    using Jump = std::function<void(const std::string&)>;
    enum class Where { Page, Source };

    CommentCard(wxWindow* parent, Comments& comments, wxConfigBase& settings,
                Changed changed, Changed folded, Jump jump);
    ~CommentCard() override;

    void showThread(const std::string& id, Where where, bool peek);
    void showNew(CommentAnchor anchor, Where where);
    // Hide it: a new comment's text is dropped.
    void fold();
    // Into host's client area at pos, width pixels wide.
    void place(wxWindow* host, wxPoint pos, int width);
    // Rebuild after the comments or the colours changed.
    void refresh();

    const std::string& activeId() const;
    bool composing() const;
    const std::optional<CommentAnchor>& draft() const;
    bool open() const { return composing() || !activeId().empty(); }
    Where where() const;
    bool peeking() const;
    void keep();
    // The focus is in it, or something is typed in it: the mouse does not take it away.
    bool busy() const;
    bool hovered() const;
    void mapDraft(const std::filesystem::path& file, const std::string& textAfter,
                  int start, int removed, int inserted);

private:
    struct Impl;
    std::unique_ptr<Impl> impl;
};
