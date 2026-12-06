#include "comments.h"
#include "json.h"
#include <wx/file.h>
#include <wx/log.h>
#include <algorithm>
#include <chrono>
#include <climits>
#include <ctime>
#include <iomanip>
#include <random>
#include <set>
#include <sstream>

namespace {
using std::string;
using std::u16string;
using std::runtime_error;
using Object = json::Object;
using Row = CommentReply;

uint32_t decodeUtf8(const char*& p,const char* end) {
    unsigned char b0=static_cast<unsigned char>(*p++);
    if (b0<0x80) return b0;
    int need=0;
    uint32_t cp=0, minCp=0;
    if ((b0&0xe0)==0xc0) { need=1; cp=b0&0x1f; minCp=0x80; }
    else if ((b0&0xf0)==0xe0) { need=2; cp=b0&0x0f; minCp=0x800; }
    else if ((b0&0xf8)==0xf0) { need=3; cp=b0&0x07; minCp=0x10000; }
    else return 0xfffd;
    if (end-p<need) return 0xfffd;
    for (int i=0;i<need;++i) {
        unsigned char bx=static_cast<unsigned char>(p[i]);
        if ((bx&0xc0)!=0x80) return 0xfffd;
        cp=(cp<<6)|(bx&0x3f);
    }
    if (cp<minCp || cp>0x10ffff || (cp>=0xd800 && cp<=0xdfff)) return 0xfffd;
    p+=need;
    return cp;
}

void encodeUtf16(uint32_t cp,u16string& out) {
    if (cp>0x10ffff || (cp>=0xd800 && cp<=0xdfff)) cp=0xfffd;
    if (cp<=0xffff) {
        out.push_back(char16_t(cp));
    } else {
        cp-=0x10000;
        out.push_back(char16_t(0xd800|(cp>>10)));
        out.push_back(char16_t(0xdc00|(cp&0x3ff)));
    }
}

u16string toUtf16(const string& s) {
    u16string out;
    out.reserve(s.size());
    const char* p=s.data(), *end=p+s.size();
    while (p!=end) encodeUtf16(decodeUtf8(p,end),out);
    return out;
}

string toUtf8(std::u16string_view s) {
    string out;
    out.reserve(s.size());
    for (size_t i=0;i<s.size();++i) {
        uint32_t cp=s[i];
        if (cp>=0xd800 && cp<=0xdbff && i+1<s.size() && s[i+1]>=0xdc00 && s[i+1]<=0xdfff) {
            cp=0x10000+((cp-0xd800)<<10)+(uint32_t(s[++i])-0xdc00);
        }
        json::detail::appendUtf8(cp,out);
    }
    return out;
}

bool space(char16_t c) {
    return (c>=9 && c<=13) || c==' ' || c==0xa0 || c==0x1680 || (c>=0x2000 && c<=0x200a) ||
           c==0x2028 || c==0x2029 || c==0x202f || c==0x205f || c==0x3000 || c==0xfeff;
}

string trim(const string& s,int limit=INT_MAX) {
    auto text=toUtf16(s);
    auto start=std::find_if_not(text.begin(),text.end(),space);
    auto end=std::find_if_not(text.rbegin(),text.rend(),space).base();
    if (end<=start) return {};
    return toUtf8(u16string(start,start+std::min<int>(limit,int(end-start))));
}

// CodeMirror normalizes line separators, and the web project's TextDecoder
// strips a UTF-8 BOM. Keep a byte boundary for each UTF-16 position so file
// edits and Scintilla selections stay in the original, unmodified source.
struct Document {
    u16string text;
    std::vector<int> bytes, lines{0};
    explicit Document(const string& source) {
        auto p=source.data(), end=p+source.size();
        if (source.compare(0,3,"\xef\xbb\xbf")==0) p+=3;
        text.reserve(source.size());
        bytes.reserve(source.size()+1);
        while (p!=end) {
            int at=int(p-source.data());
            auto ch=decodeUtf8(p,end);
            if (ch=='\r') {
                if (p!=end && *p=='\n') ++p;
                ch='\n';
            }
            bytes.push_back(at);
            if (ch>0xffff) bytes.push_back(at);
            encodeUtf16(ch,text);
            if (ch=='\n') lines.push_back(int(text.size()));
        }
        bytes.push_back(int(source.size()));
    }
    int length() const {return int(text.size());}
    int unit(int byte) const {
        auto i=std::lower_bound(bytes.begin(),bytes.end(),byte);
        return i==bytes.end()?length():int(i-bytes.begin());
    }
    int position(int line,int col) const {
        if (line>int(lines.size())) return length();
        int index=std::max(1,line)-1;
        int end=index+1<int(lines.size())?lines[index+1]-1:length();
        return lines[index]+std::clamp(col,0,end-lines[index]);
    }
    CommentAnchor anchor(const fs::path& file,int a,int b,const string& oldQuote={}) const {
        CommentAnchor out;
        a=std::clamp(a,0,length());
        b=std::clamp(b,a,length());
        // Do not expose a position between two halves of a surrogate pair.
        if (a && bytes[a]==bytes[a-1]) --a;
        if (b && bytes[b]==bytes[b-1]) --b;
        out.file=file;
        out.webFrom=a; out.webTo=b;
        out.from=bytes[a]; out.to=bytes[b];
        out.startLine=int(std::upper_bound(lines.begin(),lines.end(),a)-lines.begin());
        out.endLine=int(std::upper_bound(lines.begin(),lines.end(),b)-lines.begin());
        out.startCol=a-lines[out.startLine-1]; out.endCol=b-lines[out.endLine-1];
        out.quote=a==b?oldQuote:toUtf8(text.substr(a,std::min(200,b-a)));
        out.prefix=toUtf8(text.substr(std::max(0,a-32),std::min(32,a)));
        out.suffix=toUtf8(text.substr(b,32));
        return out;
    }
    int nearest(const u16string& what,int near) const {
        int best=-1;
        for (size_t p=text.find(what);p!=text.npos;p=text.find(what,p+what.size())) {
            if (best<0 || std::abs(int(p)-near)<std::abs(best-near)) best=int(p);
            if (best>=near) break;
        }
        return best;
    }
    CommentAnchor locate(const CommentAnchor& old) const {
        int a=old.webFrom,b=old.webTo;
        if (a<0 || b<a) {
            a=position(old.startLine,old.startCol);
            b=old.endLine>0 ? position(old.endLine,old.endCol) : a;
        }
        a=std::clamp(a,0,length()); b=std::clamp(b,a,length());
        auto quote=toUtf16(old.quote);
        if (!quote.empty() && quote.size()<200 && text.compare(a,b-a,quote)!=0) {
            auto prefix=toUtf16(old.prefix),suffix=toUtf16(old.suffix);
            int hit=-1;
            if (!prefix.empty() || !suffix.empty()) {
                int pos=nearest(prefix+quote+suffix,std::max(0,a-int(prefix.size())));
                if (pos>=0) hit=pos+int(prefix.size());
            }
            if (hit<0) hit=nearest(quote,a);
            if (hit>=0) {a=hit; b=a+int(quote.size());}
        }
        return anchor(old.file,a,b,old.quote);
    }
};

bool update(CommentAnchor& current,CommentAnchor next) {
    bool changed=current.from!=next.from || current.to!=next.to || current.webFrom!=next.webFrom ||
        current.webTo!=next.webTo || current.startLine!=next.startLine || current.startCol!=next.startCol ||
        current.endLine!=next.endLine || current.endCol!=next.endCol || current.quote!=next.quote;
    current=std::move(next);
    return changed;
}

bool mapEdit(CommentAnchor& current,const Document& doc,int start,int removed,int inserted) {
    // CodeMirror ChangeDesc.mapPos: associate starts with the right side
    // and ends with the left. A point anchor sticks to the right.
    auto map=[&](int pos,bool right) {
        if (pos<start) return pos;
        if (pos<start+removed || (!removed && pos==start && !right))
            return pos==start || !right ? start : start+inserted;
        return pos-removed+inserted;
    };
    int a=map(current.from,true);
    int b=current.from==current.to?a:std::max(a,map(current.to,false));
    return update(current,doc.anchor(current.file,doc.unit(a),doc.unit(b),current.quote));
}

const json::Value* findField(const Object& row,const string& name) {
    auto it=row.find(name);
    return it==row.end()?nullptr:&it->second;
}
string field(const Object& row,const char* name) {
    auto v=findField(row,name);
    return v && v->isString()?v->asString():string{};
}
int number(const Object& row,const char* name,int fallback) {
    auto p=findField(row,name);
    if (!p || !p->isNumber()) return fallback;
    return static_cast<int>(std::clamp(p->asNumber(),0.,double(INT_MAX)));
}
CommentAnchor readAnchor(const Object& row) {
    CommentAnchor a;
    a.file=fs::u8path(field(row,"file"));
    a.webFrom=number(row,"from",-1); a.webTo=number(row,"to",-1);
    a.startLine=number(row,"start_line",1); a.startCol=number(row,"start_col",0);
    a.endLine=number(row,"end_line",0); a.endCol=number(row,"end_col",INT_MAX);
    a.quote=field(row,"quote"); a.prefix=field(row,"prefix"); a.suffix=field(row,"suffix");
    return a;
}
void writeAnchor(Object& row,const CommentAnchor& a) {
    row["file"]=a.file.generic_u8string();
    row["from"]=a.webFrom; row["to"]=a.webTo;
    row["start_line"]=a.startLine; row["start_col"]=a.startCol;
    row["end_line"]=a.endLine; row["end_col"]=a.endCol;
    row["quote"]=a.quote; row["prefix"]=a.prefix; row["suffix"]=a.suffix;
}
Row readReply(const Object& row) {
    return {field(row,"id"),field(row,"user"),field(row,"text"),field(row,"created_at"),field(row,"updated_at")};
}
string base36(uint64_t n) {
    string out;
    do {out+="0123456789abcdefghijklmnopqrstuvwxyz"[n%36]; n/=36;} while (n);
    std::reverse(out.begin(),out.end());
    return out;
}
int64_t millis() {
    using namespace std::chrono;
    return duration_cast<milliseconds>(system_clock::now().time_since_epoch()).count();
}
string timestamp(int64_t ms) {
    std::time_t time=ms/1000;
    std::ostringstream stamp;
    stamp<<std::put_time(std::gmtime(&time),"%Y-%m-%dT%H:%M:%S.")<<std::setfill('0')<<std::setw(3)<<ms%1000<<"Z";
    return stamp.str();
}
Object newRow(const string& user,const string& text) {
    auto ms=millis();
    auto stamp=timestamp(ms);
    string author=trim(user,60),body=trim(text);
    if (body.empty()) throw runtime_error("Enter a comment.");
    return {{"id","c_"+base36(ms)+"_"+base36(std::random_device{}())},
            {"parent_id",nullptr},{"user",author.empty()?"Author":author},{"text",body},
            {"created_at",stamp},{"updated_at",stamp}};
}

using Snapshot=std::optional<string>;
Object parse(const Snapshot& contents) {
    if (!contents) return {{"version",1},{"commit",nullptr},{"comments",json::Array{}}};
    std::string_view input=*contents;
    if (input.size()>=3 && input.compare(0,3,"\xef\xbb\xbf")==0) input.remove_prefix(3);
    constexpr auto invalid="Invalid .goatex/comments.json. Fix the file before saving comments.";
    json::Value doc;
    try {doc=json::parse(input);}
    catch (const std::exception&) {throw runtime_error(invalid);}
    if (!doc.isObject()) throw runtime_error(invalid);
    auto& object=doc.asObject();
    auto list=findField(object,"comments");
    auto version=findField(object,"version");
    if (!list || !list->isArray() || (version && *version!=json::Value(1)))
        throw runtime_error(invalid);
    std::set<string> ids;
    for (const auto& v:list->asArray()) {
        if (!v.isObject()) throw runtime_error(invalid);
        auto id=field(v.asObject(),"id");
        if (id.empty() || !ids.insert(id).second) throw runtime_error(invalid);
    }
    return std::move(object);
}

// Three-way merge by id and by field. A reply and an unrelated status/text
// edit can coexist. Never resurrect an externally deleted thread or discard
// an incoming reply to a thread removed locally.
Object merge(const Object& base,const Object& local,Object remote) {
    auto index=[](const Object& data) {
        std::map<string,const Object*> byId;
        for (const auto& v:data.at("comments").asArray()) byId[field(v.asObject(),"id")]=&v.asObject();
        return byId;
    };
    auto before=index(base),ours=index(local),theirs=index(remote);
    constexpr auto conflict="The same comment changed on disk. Review .goatex/comments.json before saving.";
    json::Array result;
    for (const auto& value:remote.at("comments").asArray()) {
        Object row=value.asObject();
        auto id=field(row,"id");
        if (before.count(id)) {
            const auto& prior=*before.at(id);
            if (!ours.count(id)) {
                if (row!=prior) throw runtime_error(conflict);
                continue;
            }
            for (const auto& [key,val]:*ours.at(id)) {
                const auto* old=findField(prior,key);
                const auto* other=findField(row,key);
                if (old && val==*old) continue;
                if (other && *other==val) continue;
                if (key=="updated_at") {
                    if (field(row,"updated_at")<field(*ours.at(id),"updated_at")) row[key]=val;
                    continue;
                }
                if ((old && (!other || *other!=*old)) || (!old && other)) throw runtime_error(conflict);
                row[key]=val;
            }
        } else if (ours.count(id) && row!=*ours.at(id)) throw runtime_error(conflict);
        auto parent=field(row,"parent_id");
        if (before.count(parent) && !ours.count(parent)) throw runtime_error(conflict);
        result.emplace_back(std::move(row));
    }
    for (const auto& value:local.at("comments").asArray()) {
        const auto& row=value.asObject();
        auto id=field(row,"id"), parent=field(row,"parent_id");
        if (theirs.count(id)) continue;
        if (before.count(id)) {
            if (row!=*before.at(id)) throw runtime_error(conflict);
            continue;
        }
        if (before.count(parent) && !theirs.count(parent)) throw runtime_error(conflict);
        result.push_back(value);
    }
    remote["comments"]=std::move(result);
    return remote;
}
} // namespace

CommentAnchor captureComment(const fs::path& file,const string& text,int from,int to) {
    Document doc(text);
    int a=doc.unit(std::min(from,to)),b=doc.unit(std::max(from,to));
    if (a==b) {
        auto word=[](char16_t c){return !space(c) && std::u16string_view(u"\\{}[](),.;:!?").find(c)==u16string::npos;};
        while (a && word(doc.text[a-1])) --a;
        while (b<doc.length() && word(doc.text[b])) ++b;
        if (a==b) {
            int start=a,end=b;
            while (start && doc.text[start-1]!='\n') --start;
            while (end<doc.length() && doc.text[end]!='\n') ++end;
            while (start<end && space(doc.text[start])) ++start;
            while (end>start && space(doc.text[end-1])) --end;
            if (start<end) {a=start;b=end;}
        }
    }
    return doc.anchor(file,a,b);
}

bool mapComment(CommentAnchor& anchor,const string& textAfter,int start,int removed,int inserted) {
    return mapEdit(anchor,Document(textAfter),start,removed,inserted);
}

struct Comments::Impl {
    fs::path root, path;
    string head;
    Snapshot baseline;
    Object data=parse(std::nullopt);
    std::vector<CommentThread> threads;
    std::map<fs::path,string> sources;
    bool changed=false;

    json::Array& rows() {return data.at("comments").asArray();}
    Object& row(const string& id) {
        for (auto& entry:rows()) if (field(entry.asObject(),"id")==id) return entry.asObject();
        throw runtime_error("This comment is no longer available.");
    }
    CommentThread& thread(const string& id) {
        for (auto& t:threads) if (t.id==id) return t;
        throw runtime_error("This thread is no longer available.");
    }
    bool safeSource(const fs::path& file) const {
        if (file.empty() || file.has_root_path() || file.lexically_normal()!=file ||
            *file.begin()==".." || *file.begin()==".goatex" || file.generic_u8string().find('\0')!=string::npos)
            return false;
        return !fs::is_symlink(root/file) && within(root,root/file);
    }
    Snapshot read() const {
        if (root.empty()) throw runtime_error("Open a project to use comments.");
        if (fs::is_symlink(path.parent_path()) || fs::is_symlink(path) || !within(root,path))
            throw runtime_error("Comments must be stored inside this project without symbolic links.");
        if (!fs::exists(path)) return std::nullopt;
        if (!fs::is_regular_file(path)) throw runtime_error("The comments path is not a regular file.");
        return bytes(path);
    }
    void rebuild() {
        std::vector<CommentThread> next;
        std::map<string,size_t> roots;
        std::map<fs::path,Document> docs;
        for (const auto& value:rows()) {
            const auto& r=value.asObject();
            if (!field(r,"parent_id").empty()) continue;
            auto a=readAnchor(r);
            if (!safeSource(a.file)) continue;
            auto file=a.file;
            if (!sources.count(file) && fs::is_regular_file(root/file)) sources[file]=bytes(root/file);
            if (auto source=sources.find(file);source!=sources.end())
                a=docs.try_emplace(file,source->second).first->second.locate(a);
            auto& t=next.emplace_back();
            static_cast<CommentAnchor&>(t)=std::move(a);
            static_cast<Row&>(t)=readReply(r);
            t.resolved=field(r,"status")=="resolved";
            roots[t.id]=next.size()-1;
        }
        for (const auto& value:rows()) {
            const auto& r=value.asObject();
            auto parent=roots.find(field(r,"parent_id"));
            if (parent!=roots.end()) next[parent->second].replies.push_back(readReply(r));
        }
        for (auto& t:next) std::stable_sort(t.replies.begin(),t.replies.end(),[](const Row& a,const Row& b){
            return a.createdAt<b.createdAt;
        });
        threads=std::move(next);
    }
};

Comments::Comments():impl(std::make_unique<Impl>()) {}
Comments::~Comments()=default;
void Comments::open(const fs::path& root,string head) {
    impl=std::make_unique<Impl>();
    impl->root=fs::canonical(root);
    impl->path=impl->root/".goatex/comments.json";
    impl->head=std::move(head);
    refresh();
}
void Comments::setHead(string head) {impl->head=std::move(head);}
const std::vector<CommentThread>& Comments::threads() const {return impl->threads;}
const CommentThread* Comments::find(const string& id) const {
    for (const auto& t:threads()) if (t.id==id) return &t;
    return nullptr;
}
int Comments::openCount() const {
    return int(std::count_if(threads().begin(),threads().end(),[](const auto& t){return !t.resolved;}));
}
bool Comments::hasFile(const fs::path& file) const {
    return std::any_of(threads().begin(),threads().end(),[&](const auto& t){return t.file==file;});
}
bool Comments::reanchor(const fs::path& file,const string& text) {
    if (!hasFile(file)) return false;
    impl->sources[file]=text;
    Document doc(text);
    bool changed=false;
    for (auto& t:impl->threads) if (t.file==file) changed|=update(t,doc.locate(t));
    return changed; // Loading a file never schedules a write.
}
bool Comments::edit(const fs::path& file,const string& text,int start,int removed,int inserted) {
    if (!hasFile(file)) return false;
    Document doc(text);
    bool changed=false;
    for (auto& t:impl->threads) if (t.file==file && mapEdit(t,doc,start,removed,inserted)) {
        writeAnchor(impl->row(t.id),t);
        changed=true;
    }
    impl->sources[file]=text;
    impl->changed|=changed;
    return changed;
}
bool Comments::sync(const fs::path& file,const string& text) {
    if (!hasFile(file)) return false;
    auto it=impl->sources.find(file);
    if (it==impl->sources.end()) return reanchor(file,text);
    const auto& old=it->second;
    if (old==text) return false;
    size_t start=0,a=old.size(),b=text.size();
    while (start<a && start<b && old[start]==text[start]) ++start;
    while (start && start<b && (text[start]&0xc0)==0x80) --start;
    while (a>start && b>start && old[a-1]==text[b-1]) {--a;--b;}
    while (b<text.size() && (text[b]&0xc0)==0x80) {++a;++b;}
    return edit(file,text,int(start),int(a-start),int(b-start));
}
string Comments::create(const CommentAnchor& anchor,string user,string text) {
    if (impl->root.empty() || !impl->safeSource(anchor.file)) throw runtime_error("Select text inside this project.");
    auto row=newRow(user,text);
    row["status"]="open";
    row["commit"]=impl->head.empty()?json::Value(nullptr):json::Value(impl->head);
    writeAnchor(row,anchor);
    CommentThread t;
    static_cast<CommentAnchor&>(t)=anchor;
    static_cast<Row&>(t)=readReply(row);
    if (!impl->sources.count(t.file) && fs::is_regular_file(impl->root/t.file))
        impl->sources[t.file]=bytes(impl->root/t.file);
    impl->rows().emplace_back(std::move(row));
    impl->threads.push_back(std::move(t));
    impl->changed=true;
    return impl->threads.back().id;
}
void Comments::reply(string id,string user,string text) {
    auto& t=impl->thread(id);
    auto row=newRow(user,text);
    row["parent_id"]=id;
    t.replies.push_back(readReply(row));
    t.updatedAt=t.replies.back().updatedAt;
    impl->row(id)["updated_at"]=t.updatedAt;
    impl->rows().emplace_back(std::move(row));
    impl->changed=true;
}
void Comments::status(string id,bool resolved,string) {
    auto& t=impl->thread(id);
    auto& row=impl->row(id);
    t.resolved=resolved;
    row["status"]=resolved?"resolved":"open";
    t.updatedAt=timestamp(millis());
    row["updated_at"]=t.updatedAt;
    impl->changed=true;
}
void Comments::remove(string id) {
    auto& list=impl->rows();
    auto end=std::remove_if(list.begin(),list.end(),[&](auto& v){
        auto& r=v.asObject();
        return field(r,"id")==id || field(r,"parent_id")==id;
    });
    if (end==list.end()) return;
    list.erase(end,list.end());
    for (auto& t:impl->threads) {
        auto& replies=t.replies;
        replies.erase(std::remove_if(replies.begin(),replies.end(),[&](auto& r){return r.id==id;}),replies.end());
    }
    auto& threads=impl->threads;
    threads.erase(std::remove_if(threads.begin(),threads.end(),[&](auto& t){return t.id==id;}),threads.end());
    impl->changed=true;
}
bool Comments::dirty() const {return impl->changed;}
bool Comments::refresh() {
    auto latest=impl->read();
    if (latest==impl->baseline) return false;
    auto next=parse(latest);
    if (dirty()) {
        if (!latest && impl->baseline) throw runtime_error("The comments file was removed outside GOATeX.");
        next=merge(parse(impl->baseline),impl->data,std::move(next));
    }
    auto previous=std::move(impl->data);
    impl->data=std::move(next);
    try {impl->rebuild();}
    catch (...) {impl->data=std::move(previous);throw;}
    impl->baseline=std::move(latest);
    return true;
}
bool Comments::save() {
    if (!dirty()) return true;
    for (int attempt=0;attempt<3;++attempt) {
        refresh();
        impl->data["version"]=1;
        if (!impl->head.empty()) impl->data["commit"]=impl->head;
        else if (!impl->data.count("commit")) impl->data["commit"]=nullptr;
        auto content=json::serialize(impl->data)+"\n";
        fs::create_directory(impl->path.parent_path());
        wxLogNull quiet;
        wxTempFile out(label(impl->path));
        if (!out.IsOpened() || !out.Write(content.data(),content.size()))
            throw runtime_error("Could not write .goatex/comments.json.");
        // Protect the time between reading the project and staging this write.
        if (impl->read()!=impl->baseline) continue;
        if (!out.Commit()) throw runtime_error("Could not save .goatex/comments.json.");
        impl->baseline=std::move(content);
        impl->changed=false;
        return true;
    }
    throw runtime_error("The comments file keeps changing. Retry after the other editor finishes saving.");
}
