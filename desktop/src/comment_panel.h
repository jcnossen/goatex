#pragma once

#include "comments.h"
#include <wx/panel.h>
#include <functional>
#include <memory>
#include <optional>

class wxConfigBase;

class CommentPanel final : public wxPanel {
public:
    using Capture = std::function<std::optional<CommentAnchor>()>;
    using Jump = std::function<void(const std::string&)>;
    using Changed = std::function<void()>;

    CommentPanel(wxWindow* parent, Comments& comments, wxConfigBase& settings,
                 Capture capture, Jump jump, Changed changed);
    ~CommentPanel() override;

    void refresh();
    void reset();
    void startNew();
    void activate(const std::string& id);
    const std::string& activeId() const;
    bool composing() const;
    void setFile(const std::filesystem::path& file);
    void mapDraft(const std::filesystem::path& file, const std::string& textAfter,
                  int start, int removed, int inserted);

private:
    struct Impl;
    std::unique_ptr<Impl> impl;
};
