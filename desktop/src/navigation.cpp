#include "navigation.h"
#include <wx/bitmap.h>
#include <wx/dcmemory.h>
#include <wx/graphics.h>
#include <algorithm>
#include <cctype>
#include <cmath>
#include <memory>
#include <regex>

namespace {
constexpr double pt = 65536 * pixel; // page units per TeX point

std::string lower(std::string s) {
    for (auto& c : s) c = char(std::tolower(static_cast<unsigned char>(c)));
    return s;
}
bool samePath(const std::string& a, const std::string& b) {
    if (a.empty() || b.empty()) return false;
    auto ends = [](const std::string& s, const std::string& tail) {
        return s.size() > tail.size() && s.compare(s.size() - tail.size(), tail.size(), tail) == 0 &&
               s[s.size() - tail.size() - 1] == '/';
    };
    return a == b || ends(a, b) || ends(b, a);
}
// A % that starts a comment, before offset on its line.
bool commented(const std::string& text, size_t offset) {
    size_t start = text.rfind('\n', offset ? offset - 1 : 0);
    start = start == std::string::npos ? 0 : start + 1;
    for (size_t i = start; i < offset && i < text.size(); ++i) {
        if (text[i] == '\\') { ++i; continue; }
        if (text[i] == '%') return true;
    }
    return false;
}
struct Figure { size_t start, end; };   // \begin{figure...} .. the end of \end{figure...}
std::vector<Figure> figureEnvironments(const std::string& text) {
    static const std::regex begin(R"(\\begin\s*\{((?:wrap)?figure\*?)\})");
    std::vector<Figure> found;
    for (std::sregex_iterator it(text.begin(), text.end(), begin), end; it != end; ++it) {
        size_t at = size_t(it->position());
        if (commented(text, at)) continue;
        std::string close = "\\end{" + (*it)[1].str() + "}";
        auto stop = text.find(close, at + it->length());
        if (stop == std::string::npos) continue;
        found.push_back({at, stop + close.size()});
    }
    return found;
}
const std::regex& includeGraphics() {
    static const std::regex re(R"(\\includegraphics\s*(?:\[[^\]]*\]\s*)?\{([^}\n]+)\})");
    return re;
}

struct Line { double x0, y0, x1, y1; std::string text; };
// The page's glyphs as lines of text, in the order TeX shipped them.
std::vector<Line> pageLines(const Page& page, Painter& painter) {
    std::vector<Line> lines;
    double y = 0, end = 0, size = 0;
    for (const auto& item : page.items) {
        if (item.kind != 'c' && item.kind != 'C') continue;
        auto font = page.fonts.find(item.font);
        if (font == page.fonts.end()) continue;
        double s = font->second.size, w = painter.advance(page, item);
        bool fresh = lines.empty() || std::abs(item.y - y) > std::max(size, s) * .5 ||
                     item.x - end > std::max(s * 3, page.width * .1) || item.x < lines.back().x0 - s;
        if (fresh) lines.push_back({item.x, item.y - s * .78, item.x + w, item.y + s * .22, {}});
        auto& line = lines.back();
        if (!fresh && item.x - end > s * .2) line.text += ' ';
        if (item.code >= 32 && item.code < 127) line.text += char(item.code);
        line.x0 = std::min(line.x0, item.x); line.x1 = std::max(line.x1, item.x + w);
        line.y0 = std::min(line.y0, item.y - s * .78); line.y1 = std::max(line.y1, item.y + s * .22);
        y = item.y; end = item.x + w; size = s;
    }
    std::stable_sort(lines.begin(), lines.end(), [](const Line& a, const Line& b) { return a.y0 < b.y0; });
    return lines;
}
void unite(PageBox& box, double x0, double y0, double x1, double y1) {
    box.x0 = std::min(box.x0, x0); box.y0 = std::min(box.y0, y0);
    box.x1 = std::max(box.x1, x1); box.y1 = std::max(box.y1, y1);
}
std::string plainCaption(const std::string& caption) {
    static const std::regex command(R"(\\[A-Za-z@]+\*?\{?|\})"), space(R"(\s+)");
    auto s = std::regex_replace(std::regex_replace(caption, command, " "), space, " ");
    auto first = s.find_first_not_of(' ');
    s = first == std::string::npos ? std::string() : s.substr(first);
    while (!s.empty() && s.back() == ' ') s.pop_back();
    return lower(s);
}
// The caption lines just below (or above) the figure's box.
PageBox withCaption(const std::vector<Line>& lines, PageBox box, const std::string& hint) {
    static const std::regex label(R"(^(?:figure|fig\.?)\s*\d+)", std::regex::icase);
    for (size_t i = 0; i < lines.size(); ++i) {
        const auto& line = lines[i];
        bool below = line.y0 >= box.y1 - 8 * pt && line.y0 <= box.y1 + 90 * pt;
        bool above = line.y1 <= box.y0 + 8 * pt && line.y1 >= box.y0 - 45 * pt;
        if (!below && !above) continue;
        auto text = lower(line.text);
        if (!std::regex_search(text, label) && !(hint.size() >= 8 && text.find(hint.substr(0, 20)) != std::string::npos))
            continue;
        unite(box, line.x0, line.y0, line.x1, line.y1);
        for (size_t j = i + 1; j < lines.size(); ++j) {
            double height = std::max(10 * pt, lines[j - 1].y1 - lines[j - 1].y0);
            if (lines[j].y0 - lines[j - 1].y1 > height * 1.45) break;
            unite(box, lines[j].x0, lines[j].y0, lines[j].x1, lines[j].y1);
        }
        break;
    }
    return box;
}
} // namespace

std::string figurePathKey(const std::string& path) {
    std::string s = path;
    while (!s.empty() && std::isspace(static_cast<unsigned char>(s.back()))) s.pop_back();
    s.erase(0, std::min(s.size(), s.find_first_not_of(" \t")));
    std::replace(s.begin(), s.end(), '\\', '/');
    if (s.rfind("./", 0) == 0) s.erase(0, 2);
    s = lower(s);
    static const std::regex extension(R"(\.(png|jpe?g|pdf|eps|svg|webp|gif)$)");
    return std::regex_replace(s, extension, "");
}

std::optional<SourceRange> figureInText(const std::string& text, const std::string& imagePath, int occurrence) {
    auto want = figurePathKey(imagePath);
    if (want.empty()) return {};
    auto figures = figureEnvironments(text);
    std::vector<SourceRange> hits;
    for (std::sregex_iterator it(text.begin(), text.end(), includeGraphics()), end; it != end; ++it) {
        size_t at = size_t(it->position());
        if (commented(text, at) || !samePath(figurePathKey((*it)[1].str()), want)) continue;
        auto figure = std::find_if(figures.begin(), figures.end(), [&](const Figure& f) { return at >= f.start && at < f.end; });
        if (figure != figures.end()) hits.push_back({int(figure->start), int(figure->end)});
        else hits.push_back({int(at), int(at + it->length())});
    }
    if (hits.empty()) return {};
    return hits[std::min<size_t>(std::max(0, occurrence), hits.size() - 1)];
}

std::optional<std::string> figureAtOffset(const std::string& text, int offset) {
    if (offset < 0 || offset > int(text.size())) return {};
    size_t at = size_t(offset);
    for (std::sregex_iterator it(text.begin(), text.end(), includeGraphics()), end; it != end; ++it) {
        size_t a = size_t(it->position()), b = a + it->length();
        if (at >= a && at <= b && !commented(text, a)) return (*it)[1].str();
        if (a > at) break;
    }
    for (const auto& figure : figureEnvironments(text)) {
        if (at < figure.start || at >= figure.end) continue;
        std::smatch m;
        auto body = text.substr(figure.start, figure.end - figure.start);
        if (std::regex_search(body, m, includeGraphics())) return m[1].str();
    }
    return {};
}

PageBox imageBox(const Page& page, size_t index, size_t pageIndex) {
    const auto& item = page.items.at(index);
    PageBox box{pageIndex, item.x, item.y - item.h, item.x + item.w, item.y};
    auto transform = page.imageTransforms.find(index);
    if (transform == page.imageTransforms.end()) return box;
    const auto& m = transform->second;
    PageBox out{pageIndex, 1e30, 1e30, -1e30, -1e30};
    for (auto [x, y] : {std::pair{box.x0, box.y0}, {box.x1, box.y0}, {box.x0, box.y1}, {box.x1, box.y1}}) {
        auto p = m.TransformPoint({x, y});
        unite(out, p.m_x, p.m_y, p.m_x, p.m_y);
    }
    return out;
}

std::optional<PageBox> findFigure(const std::vector<Page>& pages, Painter& painter, const FigureQuery& query) {
    std::vector<std::string> wanted;
    for (const auto& p : query.paths) if (auto key = figurePathKey(p); !key.empty()) wanted.push_back(key);
    auto hint = plainCaption(query.caption).substr(0, 40);
    auto key = hint.substr(0, 32);
    std::vector<PageBox> all;
    size_t first = 0, last = pages.size();
    if (query.page >= 1 && size_t(query.page) <= pages.size()) { first = query.page - 1; last = query.page; }
    for (size_t n = first; n < last; ++n) {
        const auto& page = pages[n];
        auto lines = pageLines(page, painter);
        // By the image's path: every image of that name on the page, and its caption.
        std::optional<PageBox> hit;
        for (size_t i = 0; i < page.items.size(); ++i) {
            if (page.items[i].kind != 'I') continue;
            auto name = figurePathKey(page.items[i].image.generic_u8string());
            if (!std::any_of(wanted.begin(), wanted.end(), [&](const std::string& w) { return samePath(name, w); })) continue;
            auto box = imageBox(page, i, n);
            if (!hit) hit = box; else unite(*hit, box.x0, box.y0, box.x1, box.y1);
        }
        auto padded = [&](PageBox box) {
            const double pad = 14 * pt;
            box.x0 = std::max(0.0, box.x0 - pad); box.y0 = std::max(0.0, box.y0 - pad);
            box.x1 = std::min(page.width, box.x1 + pad); box.y1 = std::min(page.height, box.y1 + pad);
            return box;
        };
        if (hit) return padded(withCaption(lines, *hit, hint));
        // By the caption's text: its lines, and the images or rules just above it (TikZ too).
        if (key.size() >= 6) {
            auto needle = key.substr(0, std::min<size_t>(24, key.size()));
            for (size_t i = 0; i < lines.size(); ++i) {
                if (lower(lines[i].text).find(needle) == std::string::npos) continue;
                PageBox box{n, lines[i].x0, lines[i].y0, lines[i].x1, lines[i].y1};
                for (size_t j = i + 1; j < lines.size(); ++j) {
                    double height = std::max(10 * pt, lines[j - 1].y1 - lines[j - 1].y0);
                    if (lines[j].y0 - lines[j - 1].y1 > height * 1.45) break;
                    unite(box, lines[j].x0, lines[j].y0, lines[j].x1, lines[j].y1);
                }
                double top = std::max(0.0, box.y0 - 450 * pt), captionTop = box.y0;
                for (size_t k = 0; k < page.items.size(); ++k) {
                    const auto& item = page.items[k];
                    if (item.kind != 'I' && item.kind != 'R') continue;
                    auto drawn = item.kind == 'I' ? imageBox(page, k, n) : PageBox{n, item.x, item.y - item.h, item.x + item.w, item.y};
                    if (drawn.y1 <= captionTop + 12 * pt && drawn.y0 >= top) unite(box, drawn.x0, drawn.y0, drawn.x1, drawn.y1);
                }
                return padded(box);
            }
        }
        for (size_t i = 0; i < page.items.size(); ++i)
            if (page.items[i].kind == 'I') all.push_back(padded(withCaption(lines, imageBox(page, i, n), hint)));
    }
    if (query.index >= 1 && size_t(query.index) <= all.size()) return all[query.index - 1];
    if (query.page >= 1 && !all.empty()) return all.front();
    return {};
}

wxImage renderRegion(Painter& painter, const Page& page, const fs::path& project, const PageBox& box, int width) {
    width = std::clamp(width, 300, 2000);
    double w = std::max(1.0, box.x1 - box.x0), h = std::max(1.0, box.y1 - box.y0), scale = width / w;
    int height = std::max(1, int(std::lround(h * scale)));
    wxBitmap bitmap(width, height, 24);
    {
        wxMemoryDC dc(bitmap);
        dc.SetBackground(*wxWHITE_BRUSH);
        dc.Clear();
        std::unique_ptr<wxGraphicsContext> gc(wxGraphicsContext::Create(dc));
        if (gc) {
            gc->Scale(scale, scale);
            gc->Translate(-box.x0, -box.y0);
            painter.draw(*gc, page, project);
        }
        dc.SelectObject(wxNullBitmap);
    }
    return bitmap.ConvertToImage();
}
