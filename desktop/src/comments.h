#pragma once
#include "project.h"

// UI positions are UTF-8 bytes, as in Scintilla. Line/column metadata and
// webFrom/webTo follow CodeMirror's normalized UTF-16 document.
struct CommentAnchor {
    fs::path file;
    int from=0, to=0, startLine=1, startCol=0, endLine=1, endCol=0;
    std::string quote, prefix, suffix;
    int webFrom=0, webTo=0;
};
struct CommentReply {
    std::string id, user, text, createdAt, updatedAt;
};
struct CommentThread : CommentAnchor, CommentReply {
    bool resolved=false;
    std::vector<CommentReply> replies;
};

CommentAnchor captureComment(const fs::path& file,const std::string& text,int from,int to);
bool mapComment(CommentAnchor& anchor,const std::string& textAfter,int start,int removed,int inserted);

class Comments {
    struct Impl;
    std::unique_ptr<Impl> impl;
public:
    Comments();
    ~Comments();
    void open(const fs::path& root,std::string head);
    void setHead(std::string head);
    const std::vector<CommentThread>& threads() const;
    const CommentThread* find(const std::string& id) const;
    int openCount() const;
    bool hasFile(const fs::path& file) const;
    bool reanchor(const fs::path& file,const std::string& text);
    bool edit(const fs::path& file,const std::string& textAfter,int start,int removed,int inserted);
    bool sync(const fs::path& file,const std::string& textAfter);
    std::string create(const CommentAnchor& anchor,std::string user,std::string text);
    void reply(std::string id,std::string user,std::string text);
    void remove(std::string id);
    void status(std::string id,bool resolved,std::string user="Author");
    bool dirty() const;
    bool save();
    bool refresh();
};
