#include "references.h"
#include "figures.h"
#include <wx/string.h>
#include <algorithm>
#include <cctype>
#include <map>
#include <regex>
#include <sstream>

namespace {
using std::string;
using Path = std::filesystem::path;
using Files = std::set<Path>;

string trim(const string& text) {
    auto a = text.find_first_not_of(" \t\n\r");
    return a == string::npos ? "" : text.substr(a, text.find_last_not_of(" \t\n\r") + 1 - a);
}

string compact(const string& text) {
    std::istringstream stream(text);
    string word, result;
    while (stream >> word) {
        if (!result.empty()) result += " ";
        result += word;
    }
    return result;
}

string fold(const string& text) {
    auto value = wxString::FromUTF8(text).Lower();
    static const std::pair<wxString, char> groups[] = {
        {wxString::FromUTF8("áàäâãåāăą"),'a'}, {wxString::FromUTF8("çćč"),'c'},
        {wxString::FromUTF8("éèëêēėęě"),'e'}, {wxString::FromUTF8("íìïîī"),'i'},
        {wxString::FromUTF8("ñń"),'n'}, {wxString::FromUTF8("óòöôõőō"),'o'},
        {wxString::FromUTF8("úùüûūůű"),'u'}, {wxString::FromUTF8("ýÿ"),'y'},
        {wxString::FromUTF8("śš"),'s'}, {wxString::FromUTF8("žźż"),'z'}};
    wxString result;
    for (wxUniChar c : value) {
        if (c >= 0x300 && c <= 0x36f) continue;
        if (c >= 128) {
            for (const auto& group : groups) {
                if (group.first.find(c) != wxString::npos) { c = group.second; break; }
            }
        }
        result += c;
    }
    return result.ToStdString(wxConvUTF8);
}

// Quoted BibTeX fields may contain braced text, including embedded quotes.
size_t closing(const string& text, size_t start) {
    int depth = 0;
    for (size_t i = start + 1; i < text.size(); ++i) {
        if (text[i] == '\\') { ++i; continue; }
        if (text[i] == '{') ++depth;
        if (!depth && text[i] == (text[start] == '"' ? '"' : '}')) return i;
        if (text[i] == '}' && depth > 0) --depth;
    }
    return string::npos;
}

Path resolve(const Files& known, const Path& base, const string& name, const string& ext) {
    if (name.empty() || name.find_first_of("\\:{}") != string::npos) return {};
    auto relative = std::filesystem::u8path(name);
    if (relative.has_root_path()) return {};
    auto path = (base.parent_path() / relative).lexically_normal();
    if (known.count(path)) return path;
    path += ext;
    return known.count(path) ? path : Path{};
}

} // namespace

BibFields bibFields(const string& text) {
    BibFields fields;
    size_t i = 0;
    while ((i = text.find_first_not_of(" \t\r\n,", i)) != string::npos) {
        if (text[i] == '%') { i = text.find('\n', i); continue; }
        size_t sep = text.find('=', i);
        if (sep == string::npos) break;
        string name = fold(trim(text.substr(i, sep - i)));
        i = text.find_first_not_of(" \t\r\n", sep + 1);
        if (i == string::npos) break;
        bool grouped = text[i] == '{' || text[i] == '"';
        size_t end = grouped ? closing(text, i) : text.find_first_of(" \t\r\n,})", i);
        if (end == string::npos) break;
        string value = text.substr(i + grouped, end - i - grouped);
        value.erase(std::remove_if(value.begin(), value.end(), [](char c){ return c=='{' || c=='}'; }), value.end());
        fields[name] = compact(value);
        i = end + grouped;
        if (!grouped && i < text.size() && (text[i] == ')' || text[i] == '}')) break;
    }
    return fields;
}

string authorYear(const BibFields& fields) {
    auto get = [&](const string& key) {
        auto it = fields.find(key);
        return it == fields.end() ? string{} : it->second;
    };
    string first = get("author");
    if (first.empty()) first = get("editor");
    static const std::regex andName(R"(\s+and\s+)",std::regex::icase);
    std::smatch split;
    if(std::regex_search(first,split,andName))first.resize(split.position());
    string family = first.substr(0, first.find(','));
    if (family == first) {
        size_t start = family.rfind(' ') + 1;
        while (start) {
            size_t prev = start > 1 ? family.rfind(' ', start-2) + 1 : 0;
            if (!std::islower(static_cast<unsigned char>(family[prev]))) break;
            start = prev;
        }
        family.erase(0, start);
    }
    if (family.empty()) family = get("title").substr(0, get("title").find(' '));
    string key = fold(family);
    key.erase(std::remove_if(key.begin(), key.end(), [](unsigned char c){ return !std::isalnum(c); }), key.end());
    string year = get("year") + " " + get("date");
    static const std::regex date("[0-9]{4}");
    std::smatch m;
    return (key.empty() ? "ref" : key) + (std::regex_search(year, m, date) ? m.str() : "nd");
}

namespace {
void bibliography(const string& data, std::vector<ReferenceEntry>& out) {
    static const std::regex header(R"((?:^|\n)[ \t]*@([A-Za-z]+)\s*[{(]\s*([A-Za-z0-9][A-Za-z0-9_.:+/-]*)\s*,)");
    for (std::sregex_iterator it(data.begin(),data.end(),header), end; it != end;) {
        auto match = *it++;
        auto type = fold(match[1]);
        if (type == "comment" || type == "string" || type == "preamble") continue;
        auto start = match.position() + match.length();
        auto fields = bibFields(data.substr(start, it == end ? string::npos : it->position() - start));
        string description;
        for (auto field : {"title","author","year"}) {
            if (fields[field].empty()) continue;
            if (!description.empty()) description += " · ";
            description += fields[field];
        }
        out.push_back({match[2], {}, {}, description, authorYear(fields)});
    }
}

void labels(const string& text, std::vector<ReferenceEntry>& out) {
    const auto captions = figureCaptions(text);
    static const std::map<string,string> kinds = {
        {"figure","Figure"},{"subfigure","Figure"},{"wrapfigure","Figure"},{"wraptable","Table"},{"table","Table"},
        {"equation","Equation"},{"align","Equation"},{"alignat","Equation"},{"flalign","Equation"},
        {"displaymath","Equation"},{"eqnarray","Equation"},{"gather","Equation"},{"multline","Equation"},
        {"itemize","Item"},{"enumerate","Item"},{"description","Item"},{"theorem","Theorem"},{"lemma","Lemma"},
        {"proposition","Proposition"},{"corollary","Corollary"},{"definition","Definition"},{"remark","Remark"},{"example","Example"}};
    static const std::regex token(R"(\\(begin|end|label)\s*\{([^{}]+)\})");
    static const std::regex heading(R"(\\(part|chapter|section|subsection|subsubsection|paragraph)\*?(?:\[[^\]\n]*\])?\{)");
    static const std::regex caption(R"(\\caption(?:\[[^\]]*\])?\s*\{)");
    static const std::regex label(R"(\\label\s*\{[^{}]+\})");
    struct Environment { string name, kind; size_t start; };
    std::vector<Environment> stack;
    for (std::sregex_iterator it(text.begin(),text.end(),token), end; it != end; ++it) {
        auto pos = size_t(it->position());
        string name = (*it)[2];
        if ((*it)[1] == "begin") {
            string base = name;
            if (!base.empty() && base.back()=='*') base.pop_back();
            auto kind = kinds.find(base);
            stack.push_back({name, kind == kinds.end() ? "" : kind->second, pos + it->length()});
            continue;
        }
        if ((*it)[1] == "end") {
            auto match = std::find_if(stack.rbegin(), stack.rend(), [&](const auto& e){ return e.name==name; });
            if (match!=stack.rend()) stack.erase(match.base()-1,stack.end());
            continue;
        }
        auto env = std::find_if(stack.rbegin(), stack.rend(), [](const auto& e){ return !e.kind.empty(); });
        auto start = pos ? text.rfind('\n', pos-1) + 1 : 0;
        if (start > 1 && trim(text.substr(start, pos-start)).empty()) start = text.rfind('\n', start-2) + 1;
        auto prior = text.substr(start, pos-start);
        string kind, what;
        std::smatch m;
        if (std::regex_search(prior,m,heading)) {
            kind = m[1]=="part" ? "Part" : m[1]=="chapter" ? "Chapter" : "Section";
            auto brace = start + m.position()+m.length()-1;
            auto close = closing(text,brace);
            if (close!=text.npos) what = text.substr(brace+1,close-brace-1);
        } else if (env!=stack.rend()) {
            kind = env->kind;
            auto finish = text.find("\\end{"+env->name+"}",pos);
            if (finish == text.npos) finish=pos;
            if (kind=="Equation") what=text.substr(env->start,finish-env->start);
            if (kind=="Figure" && captions.count(name)) what=captions.at(name);
            if ((kind=="Figure" || kind=="Table") && what.empty()) {
                auto body = text.substr(env->start,finish-env->start);
                for (std::sregex_iterator cap(body.begin(),body.end(),caption);cap!=end;++cap) {
                    auto brace = size_t(cap->position()+cap->length()-1);
                    if (!what.empty() && env->start+brace > pos) break;
                    auto close = closing(body,brace);
                    if (close!=body.npos) what=body.substr(brace+1,close-brace-1);
                }
            }
        }
        out.push_back({name,kind,{},compact(std::regex_replace(what,label,"")),{}});
    }
}
} // namespace

std::string visibleLatex(const std::string& source) {
    string out = source;
    auto mask = [&](size_t start, size_t end) {
        for (size_t i=start; i<end; ++i) if (out[i]!='\n' && out[i]!='\r') out[i]=' ';
    };
    static const std::set<string> literals = {"verbatim","verbatim*","Verbatim","Verbatim*","alltt","alltt*",
        "lstlisting","lstlisting*","minted","minted*","comment"};
    for (size_t i=0; i<source.size();) {
        size_t start=i++;
        if (source[start]=='%') {
            i=std::min(source.size(),source.find('\n',i));
            mask(start,i);
        } else if (source[start]=='\\' && i<source.size()) {
            if (source[i]=='\\') { mask(start,++i); continue; }
            if (source[i]=='%') { ++i; continue; }
            if (source.compare(i,4,"verb")==0 && i+4<source.size() &&
                !std::isalpha(static_cast<unsigned char>(source[i+4]))) {
                i+=4;
                if (source[i]=='*') ++i;
                if (i>=source.size() || std::isspace(static_cast<unsigned char>(source[i]))) continue;
                auto close=source.find(source[i],i+1);
                i=std::min(close==source.npos ? source.size() : close+1,source.find('\n',i));
                mask(start,i);
            } else if (source.compare(i,6,"begin{")==0) {
                auto close=source.find('}',i+6);
                if (close==source.npos) continue;
                auto name=source.substr(i+6,close-i-6);
                if (!literals.count(name)) continue;
                auto terminator="\\end{"+name+"}";
                size_t stop=source.find(terminator,close+1);
                i=stop==source.npos ? source.size() : stop+terminator.size();
                mask(start,i);
            }
        }
    }
    return out;
}

std::vector<Path> linkedSources(const Path& main, const Path& active, const std::vector<Path>& files,
                                const ReadSource& read) {
    static const std::regex include(R"(\\(?:input|include|subfile)\b\s*(?:\{([^{}]+)\}|([^\s%{}\\]+)))");
    Files known(files.begin(),files.end()), seen;
    std::vector<Path> paths;
    auto add = [&](const Path& path) {
        if (!path.empty() && seen.insert(path).second) paths.push_back(path);
    };
    add(main);
    add(active);
    for (size_t index=0; index<paths.size(); ++index) {
        auto path=paths[index];
        auto data=visibleLatex(read(path));
        for (std::sregex_iterator it(data.begin(),data.end(),include),end;it!=end;++it) {
            auto name=trim((*it)[1].matched ? (*it)[1].str() : (*it)[2].str());
            auto child=resolve(known,main,name,".tex");
            add(child.empty() ? resolve(known,path,name,".tex") : child);
        }
    }
    return paths;
}

std::vector<ReferenceEntry> documentReferences(const Path& main,const Path& active,
    const std::vector<Path>& files,const ReadSource& read,const string& aux,bool citations) {
    static const std::regex bib(R"(\\(?:bibliography|addbibresource)\s*(?:\[[^\]]*\]\s*)?\{([^{}]+)\})");
    static const std::regex item(R"(\\bibitem(?:\[[^\]]*\])?\{([^{}]+)\}\s*([^\n\\]*))");
    static const std::regex citeNumber(R"(\\bibcite\{([^{}]+)\}\{\{?([^{}]*))");
    static const std::regex labelNumber(R"(\\newlabel\{([^{}]+)\}\{\{([^{}]*)\})");
    std::map<string,string> numbers;
    for (std::sregex_iterator it(aux.begin(),aux.end(),citations?citeNumber:labelNumber),end;it!=end;++it)
        numbers[(*it)[1]]=(*it)[2];
    Files known(files.begin(),files.end()), visited;
    std::vector<ReferenceEntry> entries;
    std::map<Path,string> sources;
    auto cached = [&](const Path& path) {
        auto [it,inserted]=sources.try_emplace(path);
        if (inserted) it->second=read(path);
        return it->second;
    };
    auto paths=linkedSources(main,active,files,cached);
    auto current=std::find(paths.begin(),paths.end(),active);
    if (current!=paths.end()) std::rotate(paths.begin(),current,current+1);
    for (const auto& path : paths) {
        auto text=visibleLatex(sources.at(path));
        if (!citations) { labels(text,entries); continue; }
        for (std::sregex_iterator it(text.begin(),text.end(),item),end;it!=end;++it)
            entries.push_back({(*it)[1],{},{},trim((*it)[2]),{}});
        for (std::sregex_iterator it(text.begin(),text.end(),bib),end;it!=end;++it) {
            std::istringstream stream((*it)[1].str());
            string name;
            while (std::getline(stream,name,',')) {
                auto target=resolve(known,main,trim(name),".bib");
                if (target.empty()) target=resolve(known,path,trim(name),".bib");
                if (!target.empty() && visited.insert(target).second) bibliography(read(target),entries);
            }
        }
    }
    std::set<string> keys;
    entries.erase(std::remove_if(entries.begin(),entries.end(),[&](auto& entry){
        entry.number=numbers[entry.key];
        return !keys.insert(entry.key).second;
    }),entries.end());
    return entries;
}

string ReferenceEntry::display() const {
    string details=kind;
    if (!number.empty()) details+=(details.empty()?"":" ")+number;
    if (!description.empty()) details+=(details.empty()?"":" · ")+description;
    return details;
}

std::optional<ReferenceSlot> referenceSlot(const string& value,size_t caret) {
    static const std::regex begin(R"(^\\([A-Za-z]+)\*?\s*(?:\[[^\]\n]*\]\s*)*\{)");
    static const std::set<string> labels={"ref","eqref","nameref","autoref","pageref","cref","Cref"};
    std::smatch m;
    if (!std::regex_search(value,m,begin)) return {};
    ReferenceSlot slot;
    slot.command=m[1];
    slot.citation=fold(slot.command).find("cite")!=string::npos;
    if (!slot.citation && !labels.count(slot.command)) return {};
    slot.prefix=m.str();
    slot.keys=value.substr(slot.prefix.size());
    if (!slot.keys.empty() && slot.keys.back()=='}') slot.keys.pop_back();
    if (slot.keys.find_first_of("{}\n\r")!=string::npos) return {};
    slot.end=slot.keys.size();
    if (slot.citation) {
        auto pos=std::min(slot.end,std::max(caret,slot.prefix.size())-slot.prefix.size());
        slot.start=pos ? slot.keys.rfind(',',pos-1)+1 : 0;
        slot.end=std::min(slot.end,slot.keys.find(',',pos));
    }
    slot.token=trim(slot.keys.substr(slot.start,slot.end-slot.start));
    return slot;
}

string ReferenceSlot::complete(const string& key,bool append) const {
    if (!citation) return prefix+key+"}";
    if (append) {
        auto stripped=trim(keys);
        return prefix+keys+(!stripped.empty() && stripped.back()!=',' ? "," : "")+key+"}";
    }
    auto first=std::min(end,keys.find_first_not_of(" \t",start));
    return prefix+keys.substr(0,first)+key+keys.substr(end)+"}";
}

std::set<string> ReferenceSlot::used(bool append) const {
    std::set<string> result;
    std::istringstream stream(keys);
    string key;
    while (std::getline(stream,key,',')) result.insert(trim(key));
    if (!append) result.erase(token);
    return result;
}

std::vector<size_t> matchingReferences(const std::vector<ReferenceEntry>& entries,
    const ReferenceSlot& slot,const string& query,bool append) {
    const auto used=slot.used(append);
    auto term=fold(trim(query));
    std::istringstream stream(term);
    std::vector<string> words;
    for (string word; stream>>word;) words.push_back(word);
    std::vector<size_t> result;
    for (size_t i=0; i<entries.size(); ++i) {
        auto& e=entries[i];
        if (used.count(e.key)) continue;
        if (!words.empty()) {
            auto haystack=fold(e.key+" "+e.alias+" "+e.description);
            if (std::any_of(words.begin(),words.end(),[&](auto& s){return haystack.find(s)==string::npos;})) continue;
        }
        result.push_back(i);
    }
    if (!slot.citation) {
        auto rank=[&](size_t index) {
            auto& e=entries[index];
            auto key=fold(e.key);
            int priority=key==term?0:key.rfind(term,0)==0?1:2;
            return std::make_pair(priority,slot.command=="eqref" && e.kind!="Equation");
        };
        std::stable_sort(result.begin(),result.end(),[&](size_t a,size_t b){ return rank(a)<rank(b); });
    }
    return result;
}
