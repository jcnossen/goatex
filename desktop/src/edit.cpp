// Native counterparts of GOATeX app/preview.js pageEnter, pageDelete and replaceSel.
// See LICENSE for copyright and license terms.
#include "edit.h"
#include "elements.h"
#include <algorithm>
#include <cctype>
#include <regex>
#include <vector>

namespace {
using std::string;
using Result = std::optional<Edit>;
using std::regex_match;
using std::regex_search;
#define RX(pattern)                                                                                            \
    ([]() -> const std::regex & {                                                                              \
        static const std::regex re(pattern);                                                                   \
        return re;                                                                                             \
    }())
const auto &section = RX("part|chapter|(?:sub)*section|(?:sub)?paragraph");
const auto &block = RX("part|chapter|(?:sub)*section|(?:sub)?paragraph|title|author|date|caption|thanks|"
                       "footnote|footnotetext|address|affil|affiliation|email|institute|keywords");
const auto &wrap = RX("emph|textbf|textit|textsl|textsc|texttt|textsf|textrm|textup|textmd|textnormal|"
                      "underline|uline|textcolor|colorbox|hl");
const auto &table = RX(
    R"((?:tabular[x*]?|array|longtable|align|alignat|flalign|eqnarray|gather|multline|split|aligned|gathered|[pbBvV]?matrix|smallmatrix|cases|dcases)\*?)");
const auto &rows = RX(R"((?:align|alignat|flalign|gather|multline|eqnarray)\*?)");
const auto &verb = RX(R"((?:verbatim|lstlisting|minted|Verbatim|alltt)\*?)");
const auto &note = RX("footnote|footnotetext|thanks");
const auto &field = RX("cite[a-zA-Z]*|[cC]?ref|eqref|autoref|pageref|nameref|url|href|footnotemark");
const auto &silent = RX("label|index|glossary|nocite|phantomsection|hypertarget|noindent|par|vspace|hspace|"
                        "smallskip|medskip|bigskip|centering|raggedright|raggedleft|protect");
const auto &hidden =
    RX("input|include|includeonly|includegraphics|includepdf|lstinputlisting|bibliography|bibliographystyle|"
       "addbibresource|usepackage|RequirePackage|documentclass|graphicspath|newcommand|renewcommand|"
       "providecommand|newenvironment|renewenvironment|def|let|setlength|addtolength|newlength|setcounter|"
       "addtocounter|pagestyle|thispagestyle|pagenumbering|newtheorem|theoremstyle|DeclareMathOperator|color|"
       "rule|definecolor|colorlet|selectlanguage|hypersetup|geometry|captionsetup|setlist|linespread|fontsize|"
       "usetikzlibrary|tikzset|pgfplotsset|sisetup|numberwithin|counterwithin|bibitem|raisebox|resizebox|"
       "scalebox|parbox|makebox|framebox");
const auto &frac = RX("[dtc]?frac|[dt]?binom|genfrac|sfrac|nicefrac|stackrel|overset|underset");
const auto &delim = RX("left|right|middle|[bB]igg?[lrm]?");
const auto &prefix = RX(R"([ \t]*(?:\\[A-Za-z@]+\*?(?:\[[^\]\n]*\])?\{|\{)+)");
const auto &blockLine = RX(
    R"(\\(?:part|chapter|(?:sub)*section|frametitle|framesubtitle|opening|maketitle|tableofcontents|begin|label|par|medskip|bigskip|smallskip|newpage|clearpage)\*?(?![A-Za-z@])(?:\[[^\]\n]*\]|\{[^{}\n]*\})*(?:\\label\{[^}\n]*\})*\s*(?:%.*)?)");
const auto &paragraphStop = RX(
    R"(^[ \t]*(?:%|\\(?:begin|end|item|part|chapter|(?:sub)*section|(?:sub)?paragraph|frametitle|framesubtitle|label|maketitle|tableofcontents|caption|includegraphics|centering|par|bibliography|printbibliography|newpage|clearpage)(?![A-Za-z@])|\\\[|\\\]|\$\$))");
bool letter(char c) { return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '@'; }
bool space(char c) { return c && std::isspace(static_cast<unsigned char>(c)); }
bool horizontal(char c) { return c == ' ' || c == '\t'; }
bool blank(const string &s) { return s.find_first_not_of(" \r\t\n") == string::npos; }
bool continuation(char c) { return (static_cast<unsigned char>(c) & 0xc0) == 0x80; }
Edit change(int a, int b, string s) { return {a, b, s, a + int(s.size())}; }
Edit move(int p) { return change(p, p, ""); }
struct Group {
    int q, z, start;
    string name;
};
struct Env {
    string name;
    int start = -1, body = 0;
};
struct Source {
    const string &s;
    int n;
    explicit Source(const string &s) : s(s), n(int(s.size())) {}
    char at(int i) const { return i >= 0 && i < n ? s[i] : 0; }
    string slice(int a, int b) const {
        a = std::clamp(a, 0, n);
        return s.substr(a, std::clamp(b, a, n) - a);
    }
    bool escaped(int i) const {
        int j = i;
        while (at(j - 1) == '\\')
            --j;
        return (i - j) % 2;
    }
    int ls(int i) const { return i <= 0 ? 0 : int(s.rfind('\n', i - 1) + 1); }
    int le(int i) const {
        auto p = s.find('\n', i);
        return p == s.npos ? n : int(p);
    }
    int brace(int i, int dir) const {
        int d = 0;
        for (int j = i + dir; j >= 0 && j < n && std::abs(i - j) <= 20000; j += dir) {
            char c = at(j);
            if ((c != '{' && c != '}') || escaped(j))
                continue;
            if (c == (dir > 0 ? '}' : '{')) {
                if (!d)
                    return j;
                --d;
            } else
                ++d;
        }
        return -1;
    }
    Group group(int q) const {
        int j = q - 1;
        Group g{q, brace(q, 1), q, ""};
        for (int k = 0; k < 8 && j >= 0; ++k) {
            if (at(j) == '}' && !escaped(j)) {
                j = brace(j, -1);
                if (j < 0)
                    return g;
            } else if (at(j) == ']') {
                int z = j;
                j = int(s.rfind('[', j));
                if (j < 0 || z - j > 400)
                    return g;
            } else
                break;
            --j;
        }
        if (at(j) == '*')
            --j;
        int e = j + 1;
        while (letter(at(j)))
            --j;
        if (at(j) == '\\' && j + 1 < e && !escaped(j)) {
            g.start = j;
            g.name = slice(j + 1, e);
        }
        return g;
    }
    std::vector<Group> groups(int o) const {
        std::vector<Group> out;
        for (int i = o; out.size() < 12;) {
            int q = brace(i, -1);
            if (q < 0)
                break;
            auto g = group(q);
            if (g.z < o)
                break;
            out.push_back(g);
            i = q;
        }
        return out;
    }
    bool inName(int o) const {
        if (!letter(at(o)) || !letter(at(o - 1)))
            return false;
        int i = o;
        while (letter(at(i - 1)))
            --i;
        return at(i - 1) == '\\' && !escaped(i - 1);
    }
    Env env(int o) const {
        std::vector<Env> stack;
        const auto &pattern = RX(R"(\\(begin|end)\{([^}]*)\})");
        auto from = s.begin() + std::max(0, o - 20000);
        for (std::sregex_iterator it(from, s.end(), pattern), end; it != end; ++it) {
            int p = int(it->position() + std::distance(s.begin(), from));
            if (p >= o)
                break;
            string name = (*it)[2];
            if ((*it)[1] == "begin")
                stack.push_back({name, p, p + int(it->length())});
            else
                for (int i = int(stack.size()) - 1; i >= 0; --i)
                    if (stack[i].name == name) {
                        stack.resize(i);
                        break;
                    }
        }
        return stack.empty() ? Env{} : stack.back();
    }
    bool math(int o) const {
        auto ranges = findElements(s);
        for (const auto &e : ranges)
            if (e.body != e.start && o >= e.body && o <= e.endBody)
                return true;
        return false;
    }
    bool endsName(int o) const {
        int j = o;
        while (letter(at(j - 1)))
            --j;
        return j < o && at(j - 1) == '\\' && !escaped(j - 1);
    }
    bool afterDelimiter(int o) const {
        return regex_search(slice(o - 15, o), RX(R"(\\(?:left|right|middle|[bB]igg?[lrm]?)\s*$)"));
    }
    bool option(int i) const {
        if (at(i) != '[' || escaped(i))
            return false;
        auto pre = slice(i - 60, i);
        return (regex_search(pre, RX(R"(\\[A-Za-z@]+\*?\s*$)")) && !afterDelimiter(i)) ||
               regex_search(pre, RX(R"(\\(?:begin|end)\{[^}]*\}$)"));
    }
    bool endOption(int i) const {
        if (at(i) != ']')
            return false;
        int j = int(s.rfind('[', i));
        return j >= 0 && i - j < 300 && int(s.find(']', j)) == i && option(j);
    }
    Edit separate(Edit r) const {
        if (letter(r.insert.empty() ? at(r.b) : r.insert[0]) && endsName(r.a)) {
            r.insert.insert(0, " ");
            if (r.caret >= r.a)
                ++r.caret;
        }
        return r;
    }
    Edit tidy(int a, int b) const {
        if ((at(a - 1) == '^' || at(a - 1) == '_') && !escaped(a - 1) && math(a))
            return change(a - 1, b, "");
        if (at(a - 1) == '$' && at(b) == '$' && !escaped(a - 1) && math(a) && at(a - 2) != '$' &&
            at(b + 1) != '$')
            return change(a - 1, b + 1, "");
        if (at(a - 1) == '{' && at(b) == '}' && !escaped(a - 1)) {
            if ((at(a - 2) == '^' || at(a - 2) == '_') && !escaped(a - 2))
                return change(a - 2, b + 1, "");
            auto g = group(a - 1);
            if (!g.name.empty() && !regex_match(g.name, block) && g.name != "begin" && g.name != "end" &&
                at(a - 2) != '}' && at(b + 1) != '{' && at(a - 2) != ']')
                return change(g.start, b + 1, "");
        }
        return change(a, b, "");
    }
    Edit paragraphAfter(int e, bool empty = false) const {
        const auto &label = RX(R"(^[ \t]*\\label\{[^}\n]*\})");
        std::smatch m;
        while (std::regex_search(s.cbegin() + e, s.cend(), m, label))
            e += int(m.length());
        int last = e;
        while (horizontal(at(last)) || (empty && at(last) == '\n'))
            ++last;
        if (empty)
            return {e, last, "\n\n\n\n", e + 2};
        return {e, last, last == n || at(last) == '\n' ? "\n\n" : "\n\n\n", e + 1};
    }
    Result listEnter(const Env &env, int o, int a, int b, const string &close, const string &open) const;
    Result enter(int o, bool shift) const;
    Result erase(int o, int dir) const;
};
Result Source::listEnter(const Env &env, int o, int a, int b, const string &close, const string &open) const {
    const auto &pattern = RX(R"(\\(begin|end)\{[^}]*\}|\\item(?![A-Za-z@]))");
    int current = -1, count = 0, depth = 0, end = -1, endAfter = -1, next = -1;
    for (std::sregex_iterator it(s.begin() + env.body, s.end(), pattern), last; it != last; ++it) {
        int p = env.body + int(it->position());
        if (escaped(p))
            continue;
        if ((*it)[1] == "begin")
            ++depth;
        else if ((*it)[1] == "end") {
            if (!depth) {
                end = p;
                endAfter = p + int(it->length());
                break;
            }
            --depth;
        } else if (!depth) {
            ++count;
            if (p < o)
                current = p;
            else if (next < 0)
                next = p;
        }
    }
    if (current < 0 || end < 0)
        return {};
    std::smatch item;
    std::regex_search(s.begin() + current, s.end(), item, RX(R"(^\\item(?:\[[^\]]*\])?[ \t]*)"));
    int body = current + int(item.length());
    if (o < body - int(horizontal(at(body - 1))))
        return {};
    int line = ls(current), indent = line;
    while (horizontal(at(indent)))
        ++indent;
    if (next < 0 && blank(slice(body, end)) && open.empty()) {
        if (count == 1) {
            int first = blank(slice(ls(env.start), env.start)) ? ls(env.start) : env.start;
            while (horizontal(at(endAfter)))
                ++endAfter;
            return change(first, endAfter, "");
        }
        int first = blank(slice(line, current)) ? line : current;
        auto kept = slice(std::max(first, ls(end)), endAfter);
        auto after = paragraphAfter(endAfter);
        return Edit{first, after.b, kept + after.insert, first + int(kept.size()) + 1};
    }
    return change(a, b, close + "\n" + slice(line, indent) + "\\item " + open);
}
Result Source::enter(int o, bool shift) const {
    if (inName(o))
        return {};
    auto document = s.find("\\begin{document}");
    if (document == s.npos || o <= int(document) + 16)
        return {};
    auto e = env(o);
    if (regex_match(e.name, verb))
        return change(o, o, "\n");
    std::smatch m;
    if (math(o)) {
        auto after = slice(o, o + 200);
        if (!shift && !regex_match(e.name, rows) &&
            regex_search(after, m, RX(R"(^[\s.,;]*(\\end\{(?:equation\*?|displaymath)\}|\\\]))")))
            return paragraphAfter(o + int(m.length()));
        if (regex_match(e.name, rows) && brace(o, -1) < e.body &&
            !regex_search(slice(e.body, o), RX(R"(\\left(?!.*\\right))")))
            return change(o, o, " \\\\\n");
        return {};
    }
    auto before = slice(o - 60, o);
    if (regex_search(before, m, RX(R"(\\end\{([^}]*)\}[ \t]*$|\\\][ \t]*$)"))) {
        if (shift || regex_match(m[1].str(), RX("document|frame|letter|columns?")))
            return {};
        int end = o;
        while (horizontal(at(end - 1)))
            --end;
        return paragraphAfter(end);
    }
    string close, open;
    bool inNote = false;
    for (auto g : groups(o)) {
        if (g.q < e.body)
            break;
        if (g.name.empty() || regex_match(g.name, wrap)) {
            close += "}";
            string reopen = slice(g.start, g.q + 1);
            if (g.name.empty()) {
                string content = slice(g.q + 1, g.z);
                std::smatch decl;
                regex_search(content, decl, RX(R"(^(?:\s*\\[A-Za-z@]+\*?(?:\[[^\]\n]*\]|\{[^{}\n]*\})*)*)"));
                string d = std::regex_replace(decl.str(), RX(R"(\s+)"), " ");
                auto pos = d.find_first_not_of(' ');
                if (pos != d.npos)
                    d.erase(0, pos);
                reopen = "{" + d + (regex_search(d, RX(R"(\\[A-Za-z@]+\*?$)")) ? " " : "");
            }
            open = reopen + open;
            continue;
        }
        if (regex_match(g.name, note)) {
            inNote = true;
            break;
        }
        bool heading = regex_match(g.name, section);
        bool title = g.name == "begin" && g.q >= e.body &&
                     regex_match(e.name, RX("frame|block|alertblock|exampleblock|letter"));
        bool line =
            regex_match(g.name,
                        RX("title|subtitle|author|date|address|signature|institute|location|telephone|name")) ||
            (title && e.name == "letter");
        if (!heading && !title && !line && !regex_match(g.name, RX("frametitle|framesubtitle|opening")))
            return {};
        bool start = blank(slice(g.q + 1, o));
        if (line || shift)
            return start ? Result{} : change(o, o, "\\\\ ");
        if (blank(slice(o, g.z))) {
            int end = g.z + 1;
            while (at(end) == '{') {
                int z = brace(end, 1);
                if (z < 0)
                    break;
                end = z + 1;
            }
            return paragraphAfter(end, true);
        }
        if (start) {
            if (title || !blank(slice(ls(g.start), g.start)))
                return {};
            return Edit{ls(g.start), ls(g.start), "\n\n", o + 2};
        }
        if (!heading || !close.empty())
            return {};
        int a = o, b = o;
        while (horizontal(at(a - 1)))
            --a;
        while (horizontal(at(b)))
            ++b;
        auto head = std::regex_replace(slice(g.start, g.q + 1), RX(R"(\[[^\]]*\])"), "");
        return change(a, b, "}\n\n" + head);
    }
    if (regex_match(e.name, table) && !inNote)
        return {};
    int a = o, b = o;
    while (horizontal(at(a - 1)))
        --a;
    while (horizontal(at(b)))
        ++b;
    if (shift) {
        auto pre = slice(o - 600, o);
        int k = int(pre.size());
        while (k && space(pre[k - 1]))
            --k;
        if (!k || blank(slice(ls(o), le(o))) || regex_search(pre, RX(R"(\n[ \t]*\n[ \t]*$)")) ||
            regex_search(
                pre.substr(0, k),
                RX(R"((?:\\item(?:\[[^\]\n]*\])?|\\begin\{[^}]*\}(?:\[[^\]\n]*\])?(?:\{[^{}\n]*\})*|\\end\{[^}]*\}|\\maketitle|\\\\|\\par|\\(?:part|chapter|(?:sub)*section|(?:sub)?paragraph|frametitle|framesubtitle|opening)\*?(?:\[[^\]\n]*\])?\{[^{}\n]*\}(?:\\label\{[^}\n]*\})*)$)")))
            return {};
        return change(o, o, "\\\\\n");
    }
    if (!inNote && regex_match(e.name, RX("enumerate|itemize|description")))
        return listEnter(e, o, a, b, close, open);
    int line = ls(o);
    auto pre = slice(line, o), prev = slice(ls(line - 1), line - 1);
    if ((blank(pre) || regex_match(pre, prefix)) &&
        (blank(slice(line, le(o))) || blank(prev) || regex_match(prev, blockLine))) {
        int begin = blank(pre) ? a : line, end = blank(pre) ? b : line;
        int left = begin, right = end;
        while (space(at(left - 1)))
            --left;
        while (space(at(right)))
            ++right;
        int count = int(std::count(s.begin() + left, s.begin() + begin, '\n') +
                        std::count(s.begin() + end, s.begin() + right, '\n'));
        int add = std::max(4, count + (count % 2 ? 1 : 2)) - count;
        return Edit{begin, end, string(add, '\n'), (blank(pre) ? begin : o) + add};
    }
    if (at(a - 1) == '\n' && at(a - 2) != '\n' && a - 1 > e.body)
        --a;
    else if (at(b) == '\n' && at(b + 1) != '\n' && regex_search(slice(b + 1, b + 40), RX(R"(^[ \t]*[^\s\\%])")))
        ++b;
    return change(a, b, close + "\n\n" + open);
}
Result Source::erase(int o, int dir) const {
    int slot = o;
    if (ls(o) > 0 && regex_match(slice(ls(o), o), prefix))
        slot = ls(o);
    int left = slot, right = slot;
    while (space(at(left - 1)))
        --left;
    while (space(at(right)))
        ++right;
    std::vector<int> lines;
    for (int j = left; j < right; ++j)
        if (at(j) == '\n')
            lines.push_back(j);
    auto doc = s.find("\\begin{document}");
    if (lines.size() >= 4 && right - left <= 4000 && doc != s.npos && left >= int(doc) + 16 &&
        s.compare(right, 14, "\\end{document}") && !escaped(left) && !math(slot) &&
        !regex_match(env(slot).name, verb) && !regex_search(slice(ls(left), left), RX(R"((^|[^\\])%)"))) {
        int count = (int(lines.size()) - 2) / 2,
            k = int(std::lower_bound(lines.begin(), lines.end(), slot) - lines.begin());
        if ((dir < 0 && k) || (dir > 0 && k < int(lines.size()))) {
            int rm = int(lines.size()) - 2 * count;
            int a = lines[dir < 0 ? std::max(0, k - rm) : k],
                b = lines[dir < 0 ? k - 1 : std::min(int(lines.size()), k + rm) - 1] + 1;
            return Edit{a, b, "", dir < 0 ? o - (b - a) : std::min(o, a)};
        }
    }
    if (inName(o))
        return {};
    auto headingBefore = [&](int i) -> std::optional<Group> {
        for (int step = 0; step < 4; ++step) {
            while (space(at(i - 1)))
                --i;
            if (at(i - 1) != '}' || escaped(i - 1))
                break;
            int q = brace(i - 1, -1);
            if (q < 0)
                break;
            auto g = group(q);
            if (regex_match(g.name, section))
                return g;
            if (!regex_match(g.name, silent))
                break;
            i = g.start;
        }
        return {};
    };
    auto headingAfter = [&](int i) -> std::optional<Group> {
        while (space(at(i)))
            ++i;
        std::smatch m;
        auto tail = slice(i, i + 300);
        if (!regex_search(tail, m, RX(R"(^\\([A-Za-z]+)\*?(?:\[[^\]\n]*\])?\{)")) ||
            !regex_match(m[1].str(), section))
            return {};
        auto g = group(i + int(m.length()) - 1);
        if (g.z < 0)
            return {};
        return g;
    };
    auto removeHead = [&](Group g) {
        int a = g.start, b = g.z + 1;
        if (blank(slice(ls(a), a)) && blank(slice(b, le(b)))) {
            a = ls(a);
            b = std::min(n, le(b) + 1);
        }
        return change(a, b, "");
    };
    auto joinParagraph = [&](int p, Group h) -> Result {
        auto line = slice(ls(p), p);
        auto first = line.find_first_not_of(" \t");
        if (first == s.npos)
            return {};
        line.erase(0, first);
        if (!p || regex_search(line, RX(R"((^|[^\\])%|^\\(?:item|\[|\])|\\\]$|\\[A-Za-z@]+$)")) ||
            regex_match(line, RX(R"((?:\\[A-Za-z@]+\*?(?:\[[^\]]*\])?(?:\{[^{}]*\})*\s*)+)")) || math(p) ||
            (doc != s.npos && int(doc) > p))
            return {};
        auto envName = env(p).name;
        if (!envName.empty() &&
            !regex_match(envName, RX("document|abstract|quote|quotation|center|flushleft|flushright|minipage")))
            return {};
        int b = h.z + 1;
        auto brk = at(b) == '\n' && at(b + 1) != '\n' && !blank(slice(b, n)) ? "\n" : "";
        return Edit{p, b, slice(h.q + 1, h.z) + brk, p};
    };
    auto emptyHead = [&](Group h) { return blank(slice(h.q + 1, h.z)); };
    std::optional<Group> inner;
    for (auto g : groups(o))
        if (!g.name.empty() && g.name != "begin" && g.name != "end") {
            inner = g;
            break;
        }
    if (dir < 0) {
        if (inner && regex_match(inner->name, section) && inner->q + 1 == o) {
            if (emptyHead(*inner))
                return removeHead(*inner);
            if (auto h = headingBefore(inner->start)) {
                if (emptyHead(*h))
                    return removeHead(*h);
                auto between = slice(h->z + 1, inner->start);
                auto start = between.find_first_not_of(" \t\n");
                between = start == between.npos
                              ? ""
                              : between.substr(start, between.find_last_not_of(" \t\n") - start + 1);
                return Edit{h->z, inner->z + 1, slice(inner->q + 1, inner->z) + "}" + between, h->z};
            }
            int p = inner->start;
            while (space(at(p - 1)))
                --p;
            return joinParagraph(p, *inner);
        }
        if (auto h = headingBefore(o))
            return emptyHead(*h) ? removeHead(*h) : move(h->z);
    } else {
        if (inner && regex_match(inner->name, section) && inner->z == o) {
            if (emptyHead(*inner))
                return removeHead(*inner);
            if (auto h = headingAfter(o + 1))
                return emptyHead(*h) ? removeHead(*h) : change(o, h->q + 1, "");
            return {};
        }
        if (auto h = headingAfter(o)) {
            if (emptyHead(*h))
                return removeHead(*h);
            return space(at(o - 1)) ? Result{} : joinParagraph(o, *h);
        }
    }
    bool inTable = regex_match(env(o).name, table);
    int q = o;
    for (int step = 0; step < 60 && ((dir < 0 && q > 0) || (dir > 0 && q < n)); ++step) {
        int i = dir < 0 ? q - 1 : q;
        char c = at(i);
        if (dir > 0 && c == '\\' && !escaped(i)) {
            if (!letter(at(i + 1))) {
                if (at(i + 1) && string("()[]").find(at(i + 1)) != string::npos) {
                    q += 2;
                    continue;
                }
                if ((at(i + 1) == '\\' && inTable) || afterDelimiter(i))
                    return {};
                return tidy(i, std::min(i + 2, n));
            }
            int end = i + 1;
            while (letter(at(end)))
                ++end;
            auto name = slice(i + 1, end);
            if (at(end) == '*')
                ++end;
            if (name == "begin" || name == "end" || name == "item" || regex_match(name, note) ||
                regex_match(name, hidden) || regex_match(name, delim))
                return {};
            if (regex_match(name, section)) {
                auto h = headingAfter(i);
                if (!h)
                    return {};
                return emptyHead(*h) ? removeHead(*h) : move(h->q + 1);
            }
            std::vector<Group> args;
            while (end < n) {
                if (at(end) == '[') {
                    int z = int(s.find(']', end));
                    if (z < 0 || z - end > 300)
                        break;
                    end = z + 1;
                    continue;
                }
                if (at(end) != '{')
                    break;
                auto g = group(end);
                if (g.z < 0)
                    break;
                args.push_back(g);
                end = g.z + 1;
            }
            if (regex_match(name, silent)) {
                q = end;
                continue;
            }
            if (regex_match(name, block))
                return args.empty() ? Result{} : move(args.front().q + 1);
            if (regex_match(name, field) ||
                std::all_of(args.begin(), args.end(), [&](Group g) { return blank(slice(g.q + 1, g.z)); }))
                return tidy(i, end);
            q = (regex_match(name, frac) ? args.front() : args.back()).q + 1;
            continue;
        }
        if (c == '}' && !escaped(i)) {
            int a = brace(i, -1);
            if (a < 0) {
                q += dir;
                continue;
            }
            auto g = group(a);
            if (regex_match(g.name, section)) {
                if (dir < 0)
                    return emptyHead(g) ? removeHead(g) : move(i);
                return i == o ? Result{} : erase(i, 1);
            }
            if (g.name == "begin" || g.name == "end")
                return {};
            if (dir < 0) {
                if (regex_match(g.name, hidden) || regex_match(g.name, note))
                    return {};
                if (regex_match(g.name, silent)) {
                    q = g.start;
                    continue;
                }
                if (!g.name.empty() && (regex_match(g.name, field) || blank(slice(a + 1, i))))
                    return tidy(g.start, q);
                --q;
                continue;
            }
            if (regex_match(g.name, block))
                return {};
            if (at(q + 1) == '{' && regex_match(g.name, frac))
                return move(q + 2);
            while (!g.name.empty() && at(q + 1) == '{') {
                int z = brace(q + 1, 1);
                if (z < 0)
                    break;
                q = z;
            }
            ++q;
            continue;
        }
        if (c == '{' && !escaped(i)) {
            if (dir > 0) {
                ++q;
                continue;
            }
            auto g = group(i);
            if (regex_match(g.name, section))
                return q == o ? Result{} : erase(q, -1);
            if (regex_match(g.name, block) || g.name == "begin" || g.name == "end")
                return {};
            if (at(i - 1) == '}' && !escaped(i - 1) && regex_match(g.name, frac))
                return move(i - 1);
            q = g.name.empty() && (at(i - 1) == '_' || at(i - 1) == '^') && !escaped(i - 1) ? i - 1 : g.start;
            continue;
        }
        if (c == '$' && !escaped(i)) {
            q += dir;
            continue;
        }
        if (dir < 0 && string("()[]").find(c) != string::npos && at(i - 1) == '\\' && !escaped(i - 1)) {
            q -= 2;
            continue;
        }
        if (dir < 0 && letter(c)) {
            int j = i;
            while (letter(at(j - 1)))
                --j;
            if (at(j - 1) == '\\' && !escaped(j - 1)) {
                auto name = slice(j, q);
                if (regex_match(name, silent)) {
                    q = j - 1;
                    continue;
                }
                if (name == "begin" || name == "end" || name == "item" || regex_match(name, block) ||
                    regex_match(name, delim))
                    return {};
                return tidy(j - 1, q);
            }
        }
        if (dir > 0 && (c == '_' || c == '^') && !escaped(i) && math(i)) {
            ++q;
            continue;
        }
        if (dir > 0 && c == '%' && !escaped(i))
            return {};
        if (c == '&' && inTable && !escaped(i))
            return {};
        if (space(c) && math(i) && math(i + 1)) {
            q += dir;
            continue;
        }
        if (space(c) && endsName(i))
            return {};
        if (option(i)) {
            if (dir < 0)
                return {};
            ++q;
            continue;
        }
        if (endOption(i))
            return dir < 0 ? Result(move(i)) : Result{};
        if (c == '\n' && regex_search(slice(ls(i), i), RX(R"((^|[^\\])%)")))
            return {};
        int a = i, b = i + 1;
        if (dir < 0) {
            if (at(i - 1) == '\\' && !escaped(i - 1)) {
                if (c == '\\' && inTable)
                    return {};
                --a;
            } else
                while (a > 0 && continuation(at(a)))
                    --a;
        } else
            while (b < n && continuation(at(b)))
                ++b;
        if (afterDelimiter(a))
            return {};
        return tidy(a, b);
    }
    return {};
}

std::vector<string> tableMarks(const string &s);
bool wholeSpan(const Source &t, int a, int b) {
    int depth = 0, dollars = 0;
    for (int i = a; i < b; ++i) {
        char c = t.at(i);
        if (c == '\\') {
            ++i;
            continue;
        }
        if (c == '{')
            ++depth;
        if (c == '}' && --depth < 0)
            return false;
        if (c == '$')
            ++dollars;
        if (c == '%')
            return false;
    }
    auto s = t.slice(a, b);
    if (t.afterDelimiter(a) || t.afterDelimiter(b))
        return false;
    auto count = [&](const std::regex &r) {
        return std::distance(std::sregex_iterator(s.begin(), s.end(), r), std::sregex_iterator());
    };
    if (count(RX(R"(\\left(?![A-Za-z]))")) != count(RX(R"(\\right(?![A-Za-z]))")))
        return false;
    if (!tableMarks(s).empty() && regex_match(t.env(a).name, table))
        return false;
    return !depth && !(dollars % 2) && !regex_search(s, RX(R"(\\(?:begin|end)\b)")) && t.math(a) == t.math(b) &&
           !t.inName(a) && !t.inName(b) && !(letter(t.at(a)) && t.inName(a + 1) && t.at(a - 1) == '\\') &&
           !(letter(t.at(b)) && regex_search(s, RX(R"(\\[A-Za-z@]*$)")));
}
std::vector<string> tableMarks(const string &s) {
    std::vector<string> out;
    const auto &pattern = RX(R"(\\\\\s*|\\[\s\S]|&)");
    for (std::sregex_iterator it(s.begin(), s.end(), pattern), end; it != end; ++it) {
        auto v = it->str();
        if (v == "&" || v.compare(0, 2, "\\\\") == 0)
            out.push_back(v);
    }
    return out;
}
struct Piece {
    int a, b;
    string extra;
};
struct Copied {
    int a, b;
    bool args = false;
    string text, kept;
};
struct Crossing {
    int a, b;
    string name;
    bool closing;
};
Copied copyLatex(const Source &t, int a, int b) {
    const string &s = t.s;
    std::vector<int> closes, opens;
    std::vector<Crossing> environments;
    bool args = false;
    const auto &wrapEnv = RX(
        R"((?:itemize|enumerate|description|equation|align|alignat|flalign|gather|multline|eqnarray|math|displaymath|quote|quotation|center|flushleft|flushright|verse)\*?)");
    const auto &list = RX("itemize|enumerate|description");
    auto cuts = [&] {
        closes.clear();
        opens.clear();
        environments.clear();
        for (int i = a; i < b; ++i) {
            if (t.escaped(i))
                continue;
            if (t.at(i) == '{')
                opens.push_back(i);
            if (t.at(i) == '}') {
                if (opens.empty())
                    closes.push_back(i);
                else
                    opens.pop_back();
            }
        }
        const auto &tag = RX(R"(\\(begin|end)\{([^}]*)\})");
        for (std::sregex_iterator it(s.begin() + a, s.begin() + b, tag), end; it != end; ++it) {
            int p = a + int(it->position()), z = p + int(it->length());
            bool closing = (*it)[1] == "end";
            string name = (*it)[2];
            if (closing && !environments.empty() && !environments.back().closing &&
                environments.back().name == name)
                environments.pop_back();
            else
                environments.push_back({p, z, name, closing});
        }
    };
    auto envHead = [&](int i) {
        string tail = t.slice(i, i + 400);
        std::smatch m;
        return regex_search(tail, m, RX(R"(^\\begin\{[^}]*\}(?:\s*\[[^\]]*\])?(?:\{[^}]*\})*)"))
                   ? i + int(m.length())
                   : i;
    };
    auto more = [&](int i) {
        int next = i;
        while (t.at(next) == '{') {
            int z = t.brace(next, 1);
            if (z < 0)
                break;
            next = z + 1;
        }
        if (next > i)
            args = true;
        return next;
    };
    for (int step = 0; step < 12; ++step) {
        cuts();
        int oldA = a, oldB = b;
        for (int z : closes) {
            int q = t.brace(z, -1);
            if (q >= 0 && blank(t.slice(q + 1, a))) {
                a = t.group(q).start;
                break;
            }
        }
        if (a != oldA)
            continue;
        for (int q : opens) {
            auto g = t.group(q);
            if (g.z >= b && blank(t.slice(b, g.z))) {
                b = g.name.empty() ? g.z + 1 : more(g.z + 1);
                break;
            }
        }
        if (b != oldB)
            continue;
        for (const auto &env : environments)
            if (env.closing) {
                int p = int(s.rfind("\\begin{" + env.name + "}", a));
                if (p >= 0 && blank(t.slice(envHead(p), a))) {
                    a = p;
                    break;
                }
            }
        if (a != oldA)
            continue;
        for (const auto &env : environments)
            if (!env.closing) {
                string tag = "\\end{" + env.name + "}";
                int z = int(s.find(tag, b));
                if (z >= 0 && blank(t.slice(b, z))) {
                    b = z + int(tag.size());
                    break;
                }
            }
        if (b != oldB)
            continue;
        if (closes.empty() && opens.empty()) {
            int q = t.brace(a, -1);
            if (q >= 0) {
                auto g = t.group(q);
                if (g.z >= b && g.name != "begin" && g.name != "end" && blank(t.slice(q + 1, a)) &&
                    blank(t.slice(b, g.z))) {
                    a = g.start;
                    b = g.name.empty() ? g.z + 1 : more(g.z + 1);
                    continue;
                }
            }
        }
        if (environments.empty()) {
            auto env = t.env(a);
            if (regex_match(env.name, wrapEnv)) {
                string tag = "\\end{" + env.name + "}";
                int z = int(s.find(tag, b));
                auto lead = std::regex_replace(t.slice(envHead(env.start), a),
                                               RX(R"(^\s*\\item\b(?:\[[^\]]*\])?)"), "");
                if (z >= 0 && blank(lead) && blank(t.slice(b, z))) {
                    a = env.start;
                    b = z + int(tag.size());
                    continue;
                }
            }
        }
        break;
    }
    const auto formulas = findElements(s);
    auto formula = [&](int o) -> const Element * {
        for (auto &f : formulas)
            if (f.start != f.body && f.body <= o && f.endBody >= o)
                return &f;
        return nullptr;
    };
    auto left = formula(a), right = formula(b);
    bool same = left && right && left->start == right->start;
    auto inlineMath = [&](const Element *f) {
        return f && f->closed &&
               (t.at(f->start) == '$' || t.at(f->start + 1) == '(' || t.at(f->start + 1) == '[');
    };
    string mp, ms;
    if (inlineMath(left)) {
        if (a == left->endBody && b > a)
            a = std::min(left->end, b);
        else if (a < left->endBody) {
            if (blank(t.slice(left->body, a)) && !(same && !blank(t.slice(b, right->endBody))))
                a = left->start;
            else
                mp = t.slice(left->start, left->body);
        }
    }
    if (inlineMath(right)) {
        if (b == right->body && b > a)
            b = std::max(a, right->start);
        else if (b > right->body) {
            if (blank(t.slice(b, right->endBody)) && mp.empty())
                b = right->end;
            else
                ms = t.slice(right->endBody, right->end);
        }
    }
    cuts();
    std::vector<Piece> keep, drop;
    string pre, post;
    std::vector<std::vector<Piece>> delimiters;
    auto hold = [&](Piece p) {
        keep.push_back(p);
        drop.push_back(p);
    };
    const auto &paired = RX(R"(\\(left|middle|right)(?![A-Za-z@])\s*(?:\\(?:[A-Za-z@]+|[^\s])|[^\s\\]))");
    for (std::sregex_iterator it(s.begin() + a, s.begin() + b, paired), end; it != end; ++it) {
        int pos = a + int(it->position());
        if (t.escaped(pos) || !t.math(pos))
            continue;
        Piece part{pos, pos + int(it->length()), {}};
        if ((*it)[1] == "left")
            delimiters.push_back({part});
        else if ((*it)[1] == "middle" && !delimiters.empty())
            delimiters.back().push_back(part);
        else if ((*it)[1] == "right" && !delimiters.empty())
            delimiters.pop_back();
        else
            hold(part);
    }
    for (auto &open : delimiters)
        for (auto &part : open)
            hold(part);
    if (!mp.empty() && !same && left->endBody >= a && left->end <= b)
        keep.push_back({left->endBody, left->end, {}});
    if (!ms.empty() && !same && right->start >= a && right->body <= b)
        keep.push_back({right->start, right->body, {}});
    auto carry = [](const Group &g) {
        return !g.name.empty() && (!regex_match(g.name, block) || regex_match(g.name, section)) &&
               g.name != "begin" && g.name != "end";
    };
    for (int z : closes) {
        int q = t.brace(z, -1);
        if (q >= 0 && carry(t.group(q)))
            pre = t.slice(t.group(q).start, q + 1) + pre;
        else
            drop.push_back({z, z + 1, {}});
        keep.push_back({z, z + 1, {}});
    }
    for (int q : opens) {
        auto g = t.group(q);
        int p = g.start >= a ? g.start : q;
        if (carry(g))
            post += "}";
        else
            drop.push_back({p, q + 1, {}});
        keep.push_back({p, q + 1, {}});
    }
    for (const auto &e : environments)
        if (e.closing) {
            if (regex_match(e.name, wrapEnv)) {
                bool add = regex_match(e.name, list) && !regex_search(t.slice(a, b), RX(R"(^\s*\\item\b)"));
                pre = "\\begin{" + e.name + "}\n" + (add ? "\\item " : "") + pre;
            } else
                drop.push_back({e.a, e.b, {}});
            keep.push_back({e.a, e.b, {}});
        }
    for (auto it = environments.rbegin(); it != environments.rend(); ++it)
        if (!it->closing) {
            int end = std::min(envHead(it->a), b);
            if (regex_match(it->name, wrapEnv))
                post += "\n\\end{" + it->name + "}";
            else
                drop.push_back({it->a, end, {}});
            bool item = regex_match(it->name, list) && regex_search(t.slice(end, b), RX(R"(\\item\b)"));
            keep.push_back({it->a, end, item ? "\n\\item " : ""});
        }
    auto byStart = [](auto &u, auto &v) { return u.a < v.a; };
    std::stable_sort(drop.begin(), drop.end(), byStart);
    std::stable_sort(keep.begin(), keep.end(), byStart);
    string body, kept;
    int head = a;
    for (auto &p : drop)
        if (p.a >= head) {
            body += t.slice(head, p.a);
            head = p.b;
        }
    body += t.slice(head, b);
    string value = mp + pre + body + post + ms;
    head = a;
    if (value != t.slice(a, b))
        for (auto &p : keep)
            if (p.a >= head) {
                kept += t.slice(p.a, p.b) + p.extra;
                head = p.b;
            }
    return {a, b, args, value, kept};
}

Result groupCut(const Source &t, int a, int b, const string &ins) {
    // A cut leaving part of a group behind keeps its closing brace and
    // the braces of a fraction's subsequent arguments.
    int first = t.brace(a, -1);
    if (first >= 0) {
        auto g = t.group(first);
        if (g.z >= a && g.z < b && !regex_match(g.name, block) && !regex_match(g.name, hidden) &&
            g.name != "begin" && g.name != "end" && wholeSpan(t, a, g.z)) {
            string kept = "}";
            int i = g.z + 1;
            while (regex_match(g.name, frac) && t.at(i) == '{') {
                int z = t.brace(i, 1);
                if (z < 0)
                    return {};
                if (z >= b) {
                    if (!wholeSpan(t, i + 1, b))
                        return {};
                    if (!(blank(t.slice(first + 1, a)) && blank(t.slice(b, z)) && t.at(z + 1) != '{'))
                        return t.separate({a, b, ins + kept + "{", a + int(ins.size())});
                    return {};
                }
                kept += "{}";
                i = z + 1;
            }
            if (i <= b && wholeSpan(t, i, b)) {
                if (ins.empty() && kept == "}" && first + 1 == a && !g.name.empty() && t.at(first - 1) != '}' &&
                    t.at(first - 1) != ']' && t.at(b) != '{')
                    return t.separate(change(g.start, b, ""));
                return t.separate({a, b, ins + kept, a + int(ins.size())});
            }
        }
    }
    return {};
}
Result replace(const Source &t, int a, int b, const string &ins) {
    if (a == b)
        return t.separate(change(a, b, ins));
    auto selected = t.slice(a, b);
    if (!ins.empty() && selected.find_first_of("\\{}$%&#^_~") == string::npos)
        return t.separate(change(a, b, ins));
    auto commands = [&](const std::regex &r) {
        return std::distance(std::sregex_iterator(selected.begin(), selected.end(), r), std::sregex_iterator());
    };
    if (t.afterDelimiter(a) || t.afterDelimiter(b) ||
        commands(RX(R"(\\left(?![A-Za-z]))")) != commands(RX(R"(\\right(?![A-Za-z]))")))
        return {};
    auto marks = tableMarks(selected);
    bool inTable = !marks.empty() && regex_match(t.env(a).name, table);
    if (!inTable && wholeSpan(t, a, b)) {
        int z = int(t.s.find(']', a));
        string pre = t.option(a) && z >= b ? "[" : "";
        string post = z >= a && z < b && int(t.s.rfind('[', z)) < a && t.endOption(z) ? "]" : "";
        auto r = (!ins.empty() || !pre.empty() || !post.empty())
                     ? Edit{a, b, pre + ins + post, a + int(pre.size() + ins.size())}
                     : t.tidy(a, b);
        for (int j = a + 1; j < b; ++j)
            if (t.at(j) == '[' && t.option(j)) {
                int end = int(t.s.find(']', j));
                if (end >= r.b && t.slice(r.b, end).find_first_of("{}$\\") == string::npos) {
                    r.insert += t.slice(r.b, end);
                    r.b = end + 1;
                    break;
                }
            }
        return t.separate(r);
    }
    if (inTable) {
        int braces = 0, dollars = 0;
        if (regex_search(selected, RX(R"(\\(?:begin|end)\b)")))
            return {};
        for (int i = a; i < b; ++i) {
            char c = t.at(i);
            if (c == '\\') {
                ++i;
                continue;
            }
            if (c == '{')
                ++braces;
            if (c == '}' && --braces < 0)
                return {};
            if (c == '$')
                ++dollars;
        }
        if (braces || dollars % 2)
            return {};
        string kept;
        for (const auto &mark : marks) {
            if (!kept.empty())
                kept += " ";
            kept += mark;
        }
        return t.separate({a, b, ins + kept, a + int(ins.size())});
    }
    if (auto group = groupCut(t, a, b, ins))
        return group;
    auto copy = copyLatex(t, a, b);
    if (copy.args)
        return t.separate(change(a, b, ins));
    auto cut = change(copy.a, copy.b, copy.kept);
    auto middle = t.s.substr(0, cut.a) + cut.insert + t.s.substr(cut.b);
    auto sep = Source(middle).separate(change(cut.caret, cut.caret, {}));
    cut.insert += sep.insert;
    cut.caret += int(sep.insert.size());
    middle.insert(sep.a, sep.insert);
    auto typed = Source(middle).separate(change(cut.caret, cut.caret, ins));
    cut.insert += typed.insert;
    cut.caret = typed.caret;
    return cut;
}

// CodeMirror uses LF internally. Scintilla keeps the file's line endings; map
// transactions at the boundary, including the caret after inserted line breaks.
template <class F> Result withLineEndings(const string &text, int a, int b, F operation) {
    if (a < 0 || b < a || size_t(b) > text.size())
        return {};
    if (text.find("\r\n") == string::npos)
        return operation(Source(text), a, b);
    string normalized;
    normalized.reserve(text.size());
    std::vector<int> raw{0};
    int x = 0, y = 0;
    for (int i = 0; i < int(text.size());) {
        if (i == a)
            x = int(normalized.size());
        if (i == b)
            y = int(normalized.size());
        if (text[i] == '\r' && i + 1 < int(text.size()) && text[i + 1] == '\n')
            ++i;
        normalized += text[i++];
        raw.push_back(i);
    }
    if (a == int(text.size()))
        x = int(normalized.size());
    if (b == int(text.size()))
        y = int(normalized.size());
    auto r = operation(Source(normalized), x, y);
    if (!r)
        return {};
    int start = raw.at(r->a), end = raw.at(r->b);
    string converted;
    int caret = start;
    for (int i = 0; i < int(r->insert.size()); ++i) {
        if (r->insert[i] == '\n')
            converted += '\r';
        converted += r->insert[i];
        if (i < r->caret - r->a)
            caret = start + int(converted.size());
    }
    if (r->caret < r->a)
        caret = raw.at(r->caret);
    if (r->caret > r->a + int(r->insert.size()))
        caret = start + int(converted.size()) + raw.at(r->b + r->caret - r->a - int(r->insert.size())) - end;
    return Edit{start, end, converted, caret};
}
} // namespace

std::pair<int, int> sourceParagraph(const std::string &text, int offset) {
    Source t(text);
    int a = t.ls(offset), b = t.le(offset);
    auto prose = [&](int start, int end) {
        auto line = t.slice(start, end);
        return !blank(line) && !regex_search(line, paragraphStop);
    };
    if (prose(a, b)) {
        // A single newline can be a hard wrap. Keep explicit \par commands outside the selection.
        while (a > 0 && prose(t.ls(a - 1), a - 1)) a = t.ls(a - 1);
        while (b < t.n && prose(b + 1, t.le(b + 1))) b = t.le(b + 1);
        for (int p = a; p < b; ++p) {
            if (t.at(p) != '\\' || text.compare(p, 4, "\\par") || letter(t.at(p + 4)) || t.escaped(p))
                continue;
            if (p + 4 <= offset) a = p + 4;
            else { b = p; break; }
        }
        while (a < b && space(t.at(a))) ++a;
    }
    while (b > a && space(t.at(b - 1))) --b;
    return {a, b};
}

std::optional<Edit> pageEnter(const string &text, int offset, bool shift) {
    return withLineEndings(text, offset, offset,
                           [shift](const Source &t, int o, int) { return t.enter(o, shift); });
}
std::optional<Edit> pageDelete(const string &text, int offset, int direction) {
    return withLineEndings(text, offset, offset, [direction](const Source &t, int o, int) -> Result {
        auto r = t.erase(o, direction);
        if (r && (r->a != r->b || !r->insert.empty()))
            return t.separate(*r);
        return r;
    });
}
std::optional<Edit> pageReplace(const string &text, int a, int b, const string &insert) {
    string lf;
    lf.reserve(insert.size());
    for (size_t i = 0; i < insert.size(); ++i) {
        if (insert[i] == '\r' && i + 1 < insert.size() && insert[i + 1] == '\n')
            continue;
        lf += insert[i];
    }
    return withLineEndings(text, a, b, [&](const Source &t, int x, int y) { return replace(t, x, y, lf); });
}

std::string pageCopy(const string &text, int a, int b) {
    string copied;
    withLineEndings(text, a, b, [&](const Source &t, int x, int y) -> Result {
        if (x != y)
            copied = copyLatex(t, x, y).text;
        return {};
    });
    return copied;
}
std::optional<Edit> pagePaste(const string &text, int a, int b, const string &clipboard) {
    return withLineEndings(text, a, b, [&](const Source &t, int x, int y) -> Result {
        if (clipboard.empty())
            return {};
        string value = std::regex_replace(clipboard, RX(R"(\r\n?)"), "\n");
        auto copied = x != y ? copyLatex(t, x, y) : Copied{x, y, false, "", ""};
        if (x != y && (copied.text == value || t.slice(x, y) == value)) {
            x = copied.text == value ? copied.b : y;
            y = x;
        }
        if (t.math(x)) {
            std::smatch m;
            if (regex_match(value, m, RX(R"(\s*(\$\$?|\\\(|\\\[)([\s\S]*?)(\$\$?|\\\)|\\\])\s*)")) &&
                !regex_search(m[2].str(), RX(R"(\$|\\\(|\\\[)")))
                value = m[2].str();
        } else if (regex_search(
                       value,
                       RX(R"(^\s*\\(?:begin\{|(?:part|chapter|(?:sub)*section|(?:sub)?paragraph)\*?[\[{]))"))) {
            auto around = t.groups(x);
            bool group = std::any_of(around.begin(), around.end(), [](auto &g) {
                return !g.name.empty() && g.name != "begin" && g.name != "end";
            });
            if (!group) {
                if (!blank(t.slice(t.ls(x), x)))
                    value = "\n\n" + std::regex_replace(value, RX(R"(^\s+)"), "");
                if (!blank(t.slice(x, t.le(x))) && regex_search(value, RX(R"(\}\s*$)")))
                    value = std::regex_replace(value, RX(R"(\s+$)"), "") + "\n\n";
            }
        }
        if (x != y && t.slice(x, y) == value)
            return change(y, y, value);
        return replace(t, x, y, value);
    });
}
std::optional<Edit> pageCut(const string &text, int a, int b) {
    return withLineEndings(text, a, b, [&](const Source &t, int x, int y) -> Result {
        if (x == y)
            return {};
        if (auto group = groupCut(t, x, y, ""))
            return group;
        auto copied = copyLatex(t, x, y);
        if (copied.args)
            return change(x, y, "");
        auto r = change(copied.a, copied.b, copied.kept);
        auto after = t.s.substr(0, r.a) + r.insert + t.s.substr(r.b);
        auto sep = Source(after).separate(change(r.caret, r.caret, ""));
        r.insert += sep.insert;
        r.caret = sep.caret;
        return r;
    });
}

std::string generatedLabel(const string &text, int offset) {
    if (offset < 0 || size_t(offset) >= text.size() || text[offset] != '\\')
        return {};
    std::smatch m;
    auto tail = text.substr(offset, 120);
    if (!regex_search(tail, m, RX(R"(^\\(?:(begin|end)\s*\{([^}]+)\}|([A-Za-z]+)))")))
        return {};
    auto env = m[2].str(), name = m[3].str();
    if (m[1] == "begin") {
        if (env == "abstract")
            return "Generated abstract heading";
        if (env == "thebibliography")
            return "Generated bibliography heading";
        if (regex_match(env, RX("theorem|lemma|proposition|corollary|definition|remark|proof")))
            return "Generated theorem label";
    }
    if (m[1] == "end" && (regex_match(env, rows) || env == "equation" || env == "equation*"))
        return "Generated equation number";
    if (name == "tableofcontents" || name == "listoffigures" || name == "listoftables")
        return "Generated contents";
    if (name == "bibliography" || name == "printbibliography" || name == "bibitem")
        return "Generated bibliography label";
    if (name == "item")
        return "Generated list marker";
    if (regex_match(name, note) || name == "footnotemark")
        return "Generated footnote number";
    if (name == "caption" || name == "captionof")
        return "Generated caption label";
    if (regex_match(name, section))
        return "Generated section number";
    if (name == "maketitle")
        return "Generated title text";
    return {};
}

std::optional<Edit> pageTyped(const string &text, int a, int b, const string &value) {
    if (value != " " || a != b)
        return pageReplace(text, a, b, value);
    return withLineEndings(text, a, b, [](const Source &t, int o, int) -> Result {
        const int line = t.ls(o);
        auto left = t.slice(line, o);
        std::smatch m;
        if (regex_match(left, m, RX(R"(([ \t]*)([-*]|1[.)]))"))) {
            auto prev = line > 0 ? t.slice(t.ls(line - 1), line - 1) : "";
            auto doc = t.s.find("\\begin{document}");
            auto e = t.env(o);
            if (doc != t.s.npos && o > int(doc) + 16 && !t.math(o) && t.groups(o).empty() &&
                regex_match(e.name, RX("document|quote|quotation|center|flushleft|flushright|abstract|minipage|"
                                       "frame|column|block|alertblock|exampleblock")) &&
                (blank(prev) || regex_search(prev, paragraphStop))) {
                int end = t.le(o);
                while (end < t.n) {
                    int next = t.le(end + 1);
                    auto s = t.slice(end + 1, next);
                    if (blank(s) || regex_search(s, paragraphStop))
                        break;
                    end = next;
                }
                string indent = m[1], name = m[2].length() == 1 ? "itemize" : "enumerate";
                int start = o;
                while (horizontal(t.at(start)))
                    ++start;
                auto tail = t.slice(start, end);
                auto last = tail.find_last_not_of(" \t\n");
                if (last != tail.npos)
                    tail.resize(last + 1);
                else
                    tail.clear();
                auto pre = indent + "\\begin{" + name + "}\n" + indent + "  \\item ";
                return Edit{line, end, pre + tail + "\n" + indent + "\\end{" + name + "}",
                            line + int(pre.size())};
            }
        }
        int start = o - 1;
        while (start > 0 && continuation(t.at(start)))
            --start;
        auto previous = t.slice(start, o);
        // Unicode White_Space plus the byte-order mark, as used by ECMAScript \s.
        bool unicodeSpace = regex_match(
            previous,
            RX(R"(\xC2\xA0|\xE1\x9A\x80|\xE2\x80[\x80-\x8A\xA8\xA9\xAF]|\xE2\x81\x9F|\xE3\x80\x80|\xEF\xBB\xBF)"));
        return replace(t, o, o, space(t.at(o - 1)) || unicodeSpace || horizontal(t.at(o)) ? "~" : " ");
    });
}

Edit pageCommand(const string &text, int offset, const string &name, char kind, char then) {
    Source t(text);
    bool math = t.math(offset);
    string cmd = "\\" + name;
    if (kind == 'm' && !math) {
        bool adjacent =
            (t.at(offset) == '$' && !t.escaped(offset)) || (t.at(offset - 1) == '$' && !t.escaped(offset - 1));
        string pre = adjacent ? "\\(" : "$", post = adjacent ? "\\)" : "$";
        bool script = then == '^' || then == '_';
        auto edit = change(offset, offset, pre + cmd + (script ? string(1, then) + "{}" : "") + post);
        if (script)
            edit.caret -= int(post.size()) + 1;
        return edit;
    }
    if (kind == 't' && !math)
        return change(offset, offset, cmd + "{}");
    return change(offset, offset, cmd + (letter(t.at(offset)) || letter(then) ? " " : ""));
}
bool canTypeCommand(const string &text, int offset) {
    Source t(text);
    auto line = t.slice(t.ls(offset), offset);
    for (int i = t.ls(offset); i < offset; ++i)
        if (t.at(i) == '%' && !t.escaped(i))
            return false;
    return !regex_match(t.env(offset).name, verb) &&
           !regex_search(line,
                         RX(R"(\\(?:url|path|nolinkurl|href)\{[^}]*$|\\verb\*?([^A-Za-z\s])(?:(?!\1).)*$)"));
}
std::optional<Edit> pageEnvironment(const string &text, int a, int b, const string &name, char kind,
                                    const string &args) {
    return withLineEndings(text, a, b, [&](const Source &t, int x, int y) -> Result {
        auto bd = t.s.find("\\begin{document}");
        if (bd == t.s.npos || x <= int(bd) + 16 || t.math(x) || !canTypeCommand(t.s, x) ||
            !t.groups(x).empty() || regex_match(t.env(x).name, table))
            return {};
        string body = kind == 'l' ? "" : t.slice(x, y);
        if (!blank(body))
            body = body.substr(body.find_first_not_of(" \t\n"),
                               body.find_last_not_of(" \t\n") - body.find_first_not_of(" \t\n") + 1);
        else
            body.clear();
        if (kind == 'l')
            y = x;
        while (horizontal(t.at(x - 1)))
            --x;
        while (horizontal(t.at(y)))
            ++y;
        int line = t.ls(x), i = line;
        while (horizontal(t.at(i)))
            ++i;
        auto ind = t.slice(line, i);
        string pre = (x > line ? "\n" : "") + ind + "\\begin{" + name + "}" + args + "\n" + ind + "  " +
                     (kind == 'l' ? "\\item " : "") + body;
        auto post = "\n" + ind + "\\end{" + name + "}" + (y < t.n && t.at(y) != '\n' ? "\n" + ind : "");
        return Edit{x, y, pre + post, x + int(pre.size())};
    });
}

bool canTypeDollar(const string &text, int a, int b) {
    Source t(text);
    auto doc = text.find("\\begin{document}");
    if (doc == text.npos || a <= int(doc) + 16 || t.math(a) || t.escaped(a) || !canTypeCommand(text, a) ||
        t.env(a).name == "comment")
        return false;
    for (auto g : t.groups(a))
        if (regex_match(
                g.name,
                RX("begin|end|label|[a-zA-Z]*ref|cite[a-zA-Z]*|[a-z]*cite|includegraphics|input|include|"
                   "usepackage|documentclass|url|path|bibliography|bibliographystyle|newenvironment|lstinline|"
                   "mintinline|verb|hypersetup|setlength|addtolength|color|definecolor")))
            return false;
    return a == b || (wholeSpan(t, a, b) && !regex_search(t.slice(a, b), RX(R"(\r?\n[ \t]*\r?\n)")) &&
                      !t.math(b) && t.env(a).name == t.env(b).name);
}
