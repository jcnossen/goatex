#include "page.h"
#include "pdf_figure.h"
#include "project.h"
#include <wx/brush.h>
#include <wx/dcmemory.h>
#include <wx/stdpaths.h>
#include <list>
#include <unordered_map>
#include <ft2build.h>
#include FT_FREETYPE_H
#include FT_OUTLINE_H
#include <fstream>
#include <future>
#include <sstream>
#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <charconv>
#include <limits>
#include <climits>
#include <string_view>

static std::string afterSpace(std::istream& s) {
    std::string result;
    std::getline(s >> std::ws, result);
    if (!result.empty() && result.back() == '\r') result.pop_back();
    return result;
}

// Match texlayout.js. TeX emits filled rules for backgrounds as well as
// ordinary lines. Color and transforms share the PDF save/restore stack.
struct GraphicsState {
    wxAffineMatrix2D matrix;
    unsigned char red{},green{},blue{};
    void fill(double r,double g,double b){
        auto byte=[](double v){return static_cast<unsigned char>(std::round(std::clamp(v,0.,1.)*255));};
        red=byte(r);green=byte(g);blue=byte(b);
    }
};
static void graphicsLiteral(std::istream& in, std::vector<GraphicsState>& stack) {
    int mode;
    double x, y;
    if (!(in >> mode >> x >> y)) return;
    std::vector<double> numbers;
    std::string token;
    while (in >> token) {
        char* end;
        auto n = std::strtod(token.c_str(), &end);
        if (!*end && std::isfinite(n)) {
            numbers.push_back(n);
            continue;
        }
        if(token=="g"&&!numbers.empty()){
            double gray=numbers.back();
            stack.back().fill(gray,gray,gray);
        }else if(token=="rg"&&numbers.size()>=3){
            auto rgb=numbers.end()-3;
            stack.back().fill(rgb[0],rgb[1],rgb[2]);
        }else if(token=="k"&&numbers.size()>=4){
            auto cmyk=numbers.end()-4;
            double white=1-cmyk[3];
            stack.back().fill((1-cmyk[0])*white,(1-cmyk[1])*white,(1-cmyk[2])*white);
        }else if (token == "q") stack.push_back(stack.back());
        else if (token == "Q" && stack.size() > 1) stack.pop_back();
        else if (token == "cm" && mode == 0 && numbers.size() >= 6) {
            const auto* m = numbers.data() + numbers.size() - 6;
            constexpr double bp = 65781.76 * pixel;
            wxAffineMatrix2D transform;
            transform.Set(wxMatrix2D(m[0], -m[1], -m[2], m[3]), wxPoint2DDouble(m[4] * bp, -m[5] * bp));
            stack.back().matrix.Translate(x * pixel, y * pixel);
            stack.back().matrix.Concat(transform);
            stack.back().matrix.Translate(-x * pixel, -y * pixel);
        }
        numbers.clear();
    }
}

// A page contains thousands of short numeric records. Parse these directly
// from the file buffer without allocating a stream or substrings per glyph.
namespace {
struct GdlRow {
    const char *pos, *end;
    bool more() {
        while (pos!=end && static_cast<unsigned char>(*pos)<=' ') ++pos;
        return pos!=end;
    }
    template<class T> T number() {
        if (more() && *pos=='+') ++pos;
        T value;
        auto result=std::from_chars(pos,end,value);
        if (result.ec!=std::errc{}) throw std::runtime_error("Invalid engine page number");
        pos=result.ptr;
        return value;
    }
};
struct GdlSource {
    fs::path file;
    int offset{};
    void advance(int delta) {
        auto next=static_cast<long long>(offset)+delta;
        if (next<std::numeric_limits<int>::min() || next>std::numeric_limits<int>::max())
            throw std::runtime_error("Invalid engine source offset");
        offset=static_cast<int>(next);
    }
};
}

Page Page::load(const fs::path& state, const std::string& manifest) {
    const auto hash = manifest.substr(0, manifest.find(' '));
    if (hash.size() != 16 || hash.find_first_not_of("0123456789abcdef") != std::string::npos)
        throw std::runtime_error("Invalid engine page manifest");
    std::ifstream input(state / "dl" / (hash + ".gdl"), std::ios::binary|std::ios::ate);
    std::streamoff size=input.tellg();
    if (size<=0) throw std::runtime_error("Missing or unreadable engine page");
    std::string data(static_cast<size_t>(size),'\0');
    if (!input.seekg(0).read(data.data(),size)) throw std::runtime_error("Incomplete engine page");
    return parse(manifest, data);
}

Page Page::parse(const std::string& manifest, std::string_view data) {
    std::istringstream meta(manifest);
    std::string hash, pair;
    meta >> hash;
    if (hash.size() != 16 || hash.find_first_not_of("0123456789abcdef") != std::string::npos)
        throw std::runtime_error("Invalid engine page manifest");
    std::map<int, GdlSource> sources;
    while (meta >> pair) {
        auto sep = pair.find(':');
        sources[std::stoi(pair.substr(0, sep))].offset = std::stoi(pair.substr(sep+1));
    }
    Page p;
    // Line count is an upper bound, usually within a few percent of the item
    // count. Avoid reallocating and moving thousands of paths as the page grows.
    p.items.reserve(std::count(data.begin(),data.end(),'\n')+1);
    std::vector<GraphicsState> graphics(1);
    int font = -1;
    std::vector<Font::Component>* components=nullptr;
    double origin=0,baseline=0;
    auto* source=&sources[-1]; // std::map keeps references stable across N records.
    std::string_view lines(data);
    while (!lines.empty()) {
        auto line=lines.substr(0,lines.find('\n'));
        lines.remove_prefix(line.size()+(line.size()<lines.size()));
        GdlRow row{line.data(),line.data()+line.size()};
        if (!row.more()) continue;
        char op=*row.pos++;
        if (op=='s') { source=&sources[row.number<int>()]; continue; }
        if (op=='f') { font=row.number<int>(); continue; }
        if (op=='c' || op=='C' || op=='t' || op=='R' || op=='I') {
            auto& item=p.items.emplace_back();
            const auto& style=graphics.back();
            item.red=style.red; item.green=style.green; item.blue=style.blue;
            item.kind=op;
            item.font=op=='t' ? row.number<int>() : font;
            bool rectangle=op=='R' || op=='I';
            if (!rectangle) item.code=row.number<int>();
            item.x=row.number<double>()*pixel;
            item.y=row.number<double>()*pixel;
            // Virtual fonts have no outline file. Learn each character's
            // expansion once from the real glyphs shipped by pdfTeX.
            if(op=='t'){
                auto [it,fresh]=p.fonts.at(item.font).components.try_emplace(item.code);
                components=fresh?&it->second:nullptr;
                origin=item.x;baseline=item.y;
            }else if(op=='C'&&components){
                components->push_back({item.font,item.code,item.x-origin,item.y-baseline});
            }else if(op=='c')components=nullptr;
            if (rectangle) {
                item.w=row.number<double>()*pixel;
                item.h=row.number<double>()*pixel;
                if (op=='I') {
                    row.number<int>(); // Image type
                    item.imagePage=row.number<int>();
                    row.more();
                    if (row.pos!=row.end && row.end[-1]=='\r') --row.end;
                    item.image=fs::u8path(row.pos,row.end);
                    if (!style.matrix.IsIdentity()) p.imageTransforms.emplace(p.items.size()-1,style.matrix);
                }
            } else if (row.more()) {
                source->advance(row.number<int>());
                item.source.file=source->file;
                item.source.offset=source->offset;
                item.source.length=1;
                if (row.pos!=row.end && *row.pos==':') {
                    ++row.pos;
                    int extra=row.number<int>();
                    if (extra==std::numeric_limits<int>::max())
                        throw std::runtime_error("Invalid engine source length");
                    item.source.length=extra+1;
                }
            }
            continue;
        }
        // Font names, paths and PDF literals have their own whitespace rules.
        std::istringstream in(std::string(row.pos,row.end));
        if (op == 'P') {
            in >> p.width >> p.height;
            p.width *= pixel; p.height *= pixel;
        } else if (op == 'F') {
            int id, size, slant = 0, extend = 0;
            std::string tfm, ps, file, enc;
            in >> id >> size >> tfm >> ps;
            if (in.peek() == '\t') {
                in.get(); std::getline(in, file, '\t'); std::getline(in, enc, '\t');
            } else in >> file >> enc;
            in >> slant >> extend;
            // The minimal TeX tree ships the 10pt CM-Super typewriter
            // outlines but not every optical size of EC typewriter. Keep
            // TeX's size and positions when using the available outlines.
            if(file=="-"&&tfm.rfind("ectt",0)==0&&tfm.size()>=8){
                static const auto root=[]{
                    wxString path;
                    if(wxGetEnv("GOATEX_TEXMF",&path))return pathOf(path);
                    return pathOf(wxStandardPaths::Get().GetExecutablePath()).parent_path()/"runtime"/"texmf";
                }();
                auto face=root/"fonts/type1/public/cm-super/sftt1000.pfb";
                auto encoding=root/"fonts/enc/dvips/cm-super/cm-super-t1.enc";
                if(fs::is_regular_file(face)&&fs::is_regular_file(encoding)){
                    file=face.u8string();enc=encoding.u8string();
                }
            }
            p.fonts[id] = {fs::u8path(file), fs::u8path(enc), size*pixel,
                           slant/1000., extend ? extend/1000. : 1.};
        } else if (op == 'N') {
            int id; in >> id; sources[id].file = fs::u8path(afterSpace(in));
        } else if (op == 'L') graphicsLiteral(in, graphics);
    }
    if (!p.width || !p.height) throw std::runtime_error("Missing or unreadable engine page");
    return p;
}

// ---- The edited paragraph's lines, before its page (desktop/tools/desktop-para.h) ----
// The message: "F" font lines as a page's, then per line "l <dv> <width> <ht> <dp>" and its
// characters "t <font> <code> <h> <dv> [<offset>[:<extra>]]" (after "s <fid> <name>": that file's
// absolute byte offsets) and rules "r <h> <bottom> <w> <ht>", in scaled points from the line box's
// left edge and its baseline; "g" (glue), "x" (material not followed: no splice).
namespace {
struct ParaChar { int font, code; long h, dv; int file; int offset, extra; };
struct ParaRule { long h, bottom, w, ht; };
struct ParaLine { long dv, width, ht, dp; std::vector<ParaChar> chars; std::vector<ParaRule> rules; };
}

std::optional<Page> spliceParagraph(const Page& shown, const std::string& para, const fs::path& root,
                                    const std::function<int(const Span&)>& live, std::string* why) {
    auto no = [&](const char* reason) -> std::optional<Page> { if (why) *why = reason; return std::nullopt; };
    std::map<int, Font> fonts;
    std::map<int, fs::path> files;
    std::vector<ParaLine> lines;
    int file = 0;
    std::string_view rest(para);
    while (!rest.empty()) {
        auto line = rest.substr(0, rest.find('\n'));
        rest.remove_prefix(line.size() + (line.size() < rest.size()));
        if (!line.empty() && line.back() == '\r') line.remove_suffix(1);
        if (line.empty()) continue;
        const char op = line[0];
        GdlRow row{line.data() + 1, line.data() + line.size()};
        try {
            if (op == 'x') return no("material not followed");
            if (op == 'l') {
                ParaLine l{};
                l.dv = row.number<long>(); l.width = row.number<long>(); l.ht = row.number<long>(); l.dp = row.number<long>();
                lines.push_back(std::move(l));
            } else if (op == 's') {
                file = row.number<int>();
                row.more();
                files[file] = (root / fs::u8path(row.pos, row.end)).lexically_normal();
            } else if (op == 't') {
                if (lines.empty()) return no("a character before a line");
                ParaChar c{};
                c.font = row.number<int>(); c.code = row.number<int>(); c.h = row.number<long>(); c.dv = row.number<long>();
                c.file = -1; c.offset = -1; c.extra = 0;
                if (row.more()) {
                    c.file = file; c.offset = row.number<int>();
                    if (row.pos != row.end && *row.pos == ':') { ++row.pos; c.extra = row.number<int>(); }
                }
                lines.back().chars.push_back(c);
            } else if (op == 'r') {
                if (lines.empty()) return no("a rule before a line");
                ParaRule r{};
                r.h = row.number<long>(); r.bottom = row.number<long>(); r.w = row.number<long>(); r.ht = row.number<long>();
                lines.back().rules.push_back(r);
            } else if (op == 'F') {
                std::istringstream in(std::string(row.pos, row.end));
                int id, size, slant = 0, extend = 0;
                std::string tfm, ps, path, enc;
                in >> id >> size >> tfm >> ps;
                if (in.peek() == '\t') { in.get(); std::getline(in, path, '\t'); std::getline(in, enc, '\t'); }
                else in >> path >> enc;
                in >> slant >> extend;
                // (no file: TeX finds a font's file when a page with it ships -- the page shown has it then,
                // by the same number --; or a virtual font, whose characters' own glyphs the message lacks)
                if (path.empty() || path == "-") {
                    auto o = shown.fonts.find(id);
                    if (o == shown.fonts.end() || ((o->second.file.empty() || o->second.file == "-") && o->second.components.empty()) ||
                        std::abs(o->second.size - size * pixel) > 1e-9) return no("a font the page does not show");
                    continue;
                }
                fonts[id] = {fs::u8path(path), fs::u8path(enc), size * pixel, slant / 1000., extend ? extend / 1000. : 1.};
            }
        } catch (const std::exception&) { return no("unreadable message"); }
    }
    if (lines.empty() || lines.front().chars.empty()) return no("no lines");
    for (const auto& [id, f] : fonts) {
        auto o = shown.fonts.find(id);
        if (o != shown.fonts.end() && (o->second.file != f.file || o->second.size != f.size)) return no("another font of the same number");
    }
    // The paragraph's text: its first and last characters' offsets (TeX's text)
    const ParaChar* first = nullptr; const ParaChar* last = nullptr;
    for (const auto& l : lines) for (const auto& c : l.chars) if (c.offset >= 0) { if (!first) first = &c; last = &c; }
    if (!first || !files.count(first->file)) return no("no source positions");
    const fs::path& path = files.at(first->file);
    // The page's lines of it: its first character (unchanged by the edit) and its last
    const Item* oldFirst = nullptr; const Item* oldLast = nullptr; const Item* oldStart = nullptr;
    int lastAt = -1, startAt = INT_MAX;
    double top = 1e30, bottom = -1e30;
    for (const auto& i : shown.items) {
        if ((i.kind != 'c' && i.kind != 'C' && i.kind != 't') || i.source.file.native() != path.native()) continue;
        const int at = live(i.source);
        if (at < first->offset || at > last->offset) continue;
        if (at == first->offset && !oldFirst) oldFirst = &i;
        if (at < startAt) { startAt = at; oldStart = &i; }
        if (at > lastAt) { lastAt = at; oldLast = &i; }
        top = std::min(top, i.y); bottom = std::max(bottom, i.y);
    }
    if (!oldLast) return no("not on this page");
    const auto& L0 = lines.front();
    double left, base;
    if (oldFirst && oldFirst->code == first->code) {
        // (its first character where it was: the lines' left edge and first baseline from it)
        left = oldFirst->x - first->h * pixel; base = oldFirst->y - first->dv * pixel;
    } else {
        // (an edit at its start: the left edge where the lines after the first begin, on the page and
        // in TeX's lines; the first baseline where the page's first character of it is)
        if (lines.size() < 2 || !oldStart) return no("its first character changed");
        long minH = LONG_MAX;
        for (size_t k = 1; k < lines.size(); ++k) if (!lines[k].chars.empty()) minH = std::min(minH, lines[k].chars.front().h);
        double minX = 1e30;
        for (const auto& i : shown.items) {
            if (!i.character() || i.source.file.native() != path.native() || i.y < oldStart->y + 3) continue;
            const int at = live(i.source);
            if (at >= first->offset && at <= last->offset) minX = std::min(minX, i.x);
        }
        if (minH == LONG_MAX || minX > 1e29) return no("its first character changed");
        left = minX - minH * pixel; base = oldStart->y - first->dv * pixel;
    }
    // As many lines (the last baseline where it was): what follows stays where it is
    const double newLast = base + lines.back().dv * pixel;
    const double oldLastBase = oldLast->y - last->dv * pixel;
    if (std::abs(newLast - oldLastBase) > .5) return no("its last line moves");
    // The lines' boxes: from the first line's top to the last line's bottom, the line's width
    const double y0 = std::min(base - L0.ht * pixel, top) - 1, y1 = std::max(newLast + lines.back().dp * pixel, bottom) + 1;
    const double x0 = left - 3, x1 = left + L0.width * pixel + 3;
    Page page;
    page.width = shown.width; page.height = shown.height;
    page.fonts = shown.fonts;
    for (const auto& [id, f] : fonts) page.fonts.emplace(id, f);
    page.items.reserve(shown.items.size() + 64);
    for (size_t n = 0; n < shown.items.size(); ++n) {
        const auto& i = shown.items[n];
        const bool inside = i.y >= y0 && i.y <= y1 && i.x >= x0 && i.x <= x1 && i.kind != 'I';
        if (!inside) {
            auto t = shown.imageTransforms.find(n);
            if (t != shown.imageTransforms.end()) page.imageTransforms.emplace(page.items.size(), t->second);
            page.items.push_back(i);
            // (its source where it is in the text TeX typeset, as the lines': the page's positions
            // all of that text, for the next splice and the clicks)
            if (!i.source.file.empty()) {
                const int offset = live(i.source);
                // A shortened paragraph can lose its entire last line. Its
                // old ink then lies outside this patch. Keep the local edit
                // visible until TeX supplies the complete replacement page.
                if (offset < 0) return no("deleted text outside paragraph");
                page.items.back().source.offset = offset;
            }
            continue;
        }
        // (coloured text there -- a link, \textcolor --: the message has no colours)
        if (i.red || i.green || i.blue) return no("coloured text");
    }
    // (in scaled points, as the page's are -- whole numbers, then pixels --: TeX's page to come has the
    // same positions, nothing of it to draw again)
    const long long leftSp = std::llround(left / pixel), baseSp = std::llround(base / pixel);
    for (const auto& l : lines) {
        for (const auto& c : l.chars) {
            if (!page.fonts.count(c.font)) return no("a font without its description");
            Item item;
            item.kind = 'c'; item.font = c.font; item.code = c.code;
            item.x = double(leftSp + c.h) * pixel; item.y = double(baseSp + l.dv + c.dv) * pixel;
            if (c.offset >= 0 && files.count(c.file)) item.source = {files.at(c.file), c.offset, c.extra + 1};
            const auto& parts=page.fonts.at(c.font).components;
            if(parts.empty())page.items.push_back(std::move(item));
            else{
                auto it=parts.find(c.code);
                if(it==parts.end()||it->second.empty())return no("unknown virtual character");
                item.kind='t';page.items.push_back(item);
                for(const auto& part:it->second){
                    auto real=item;real.kind='C';real.source={};real.font=part.font;real.code=part.code;
                    real.x+=part.dx;real.y+=part.dy;page.items.push_back(std::move(real));
                }
            }
        }
        for (const auto& r : l.rules) {
            Item item;
            item.kind = 'R';
            item.x = double(leftSp + r.h) * pixel; item.y = double(baseSp + l.dv + r.bottom) * pixel;
            item.w = double(r.w) * pixel; item.h = double(r.ht) * pixel;
            page.items.push_back(std::move(item));
        }
    }
    return page;
}

struct Outline {
    wxGraphicsPath path;
    double scale, slant, extend;
    bool started = false;
    wxPoint2DDouble point(const FT_Vector& v) const {
        return {(v.x * extend + v.y * slant) * scale, -v.y * scale};
    }
};
static int moveTo(const FT_Vector* p, void* data) {
    auto& o = *static_cast<Outline*>(data);
    if (o.started) o.path.CloseSubpath();
    o.path.MoveToPoint(o.point(*p)); o.started = true; return 0;
}
static int lineTo(const FT_Vector* p, void* data) {
    auto& o = *static_cast<Outline*>(data); o.path.AddLineToPoint(o.point(*p)); return 0;
}
static int conicTo(const FT_Vector* a, const FT_Vector* b, void* data) {
    auto& o = *static_cast<Outline*>(data);
    auto p = o.point(*a), q = o.point(*b);
    o.path.AddQuadCurveToPoint(p.m_x,p.m_y,q.m_x,q.m_y); return 0;
}
static int cubicTo(const FT_Vector* a, const FT_Vector* b, const FT_Vector* c, void* data) {
    auto& o = *static_cast<Outline*>(data);
    o.path.AddCurveToPoint(o.point(*a),o.point(*b),o.point(*c)); return 0;
}
struct Face {
    std::string bytes;
    FT_Face ft{};
    std::vector<std::string> encoding;
    ~Face() { if (ft) FT_Done_Face(ft); }
};
struct Painter::Impl {
    bool night=false;
    // A sheet's ink, item by item, to see what a new page of the same sheet changed: where it is
    // and what it draws (not its source). x0..y1: where it inks, in page pixels.
    struct Ink {
        char kind; int font, code; double x, y, w, h; unsigned rgb;
        double x0, y0, x1, y1;
        bool operator==(const Ink& o) const {
            return kind==o.kind && font==o.font && code==o.code && x==o.x && y==o.y && w==o.w && h==o.h && rgb==o.rgb;
        }
    };
    struct InkHash {
        size_t operator()(const Ink& k) const {
            size_t h=std::hash<double>()(k.x)*31+std::hash<double>()(k.y);
            return ((h*31+size_t(k.code))*31+size_t(k.font))*31+size_t(k.kind)+k.rgb;
        }
    };
    struct Raster {
        std::string hash;
        double scale;
        size_t pixels;
        wxGraphicsBitmap bitmap;
        wxBitmap image;              // (the same pixels, to draw a new page of the slot from)
        size_t slot;
        std::vector<Ink> inks;
        std::map<int, Font> fonts;
    };
    std::list<Raster> sheets;
    size_t cachedPixels=0;
    FT_Library library{};
    std::map<std::pair<fs::path,fs::path>, Face> faces;
    using Key = std::tuple<fs::path,fs::path,double,double,double,int>;
    std::map<Key, wxGraphicsPath> paths;
    std::map<Key, wxRect2DDouble> boxes;   // (each path's bounds)
    struct Mask { int x,y,w,h; std::vector<unsigned char> coverage; };
    std::map<std::pair<const wxGraphicsPath*,int>,Mask> masks;
    double maskScale=0;
    // Render a text band into one bitmap, avoiding a graphics context state
    // change and a vector path fill for every letter on every keystroke.
    wxBitmap textBand(const Page&,const std::vector<size_t>&,double,const wxRect&);
    const wxGraphicsPath* glyphPath(const Page& page, const Item& i);
    std::vector<Ink> inks(const Page& page);
    std::map<Key,Font::Metrics> metrics;
    std::map<std::pair<fs::path,int>,wxBitmap> images;
    std::unique_ptr<PdfFigures> pdf;
    // One PDFium call at a time. Destroy the future (joining its worker)
    // before unloading the library. GUI bitmaps stay on the main thread.
    std::pair<fs::path,int> loading;
    std::future<wxImage> figure;
    Impl() {
        if (FT_Init_FreeType(&library)) throw std::runtime_error("Cannot initialize FreeType");
    }
    ~Impl() { faces.clear(); FT_Done_FreeType(library); }
    FT_Face glyph(const Font& f, int code) {
        auto [it, fresh] = faces.try_emplace({f.file,f.encoding});
        Face& face = it->second;
        if (fresh && f.file != "-") {
            std::ifstream input(f.file, std::ios::binary);
            face.bytes.assign(std::istreambuf_iterator<char>(input), {});
            if (!face.bytes.empty())
                FT_New_Memory_Face(library, reinterpret_cast<const FT_Byte*>(face.bytes.data()),
                                   face.bytes.size(), 0, &face.ft);
            if (face.ft) {
                if (FT_Select_Charmap(face.ft, FT_ENCODING_ADOBE_CUSTOM))
                    FT_Select_Charmap(face.ft, FT_ENCODING_ADOBE_STANDARD);
                if (f.encoding != "-") {
                    std::ifstream enc(f.encoding);
                    std::string text, line;
                    while (std::getline(enc, line)) text += line.substr(0,line.find('%')) + " ";
                    auto left = text.find('['), right = text.find(']');
                    if (left != std::string::npos && right > left) {
                        auto i = text.find('/',left);
                        while (i < right) {
                            auto end = text.find_first_of("/ \r\n\t]", i+1);
                            face.encoding.push_back(text.substr(i+1,end-i-1));
                            i = text.find('/',end);
                        }
                    }
                }
            }
        }
        if (!face.ft) return nullptr;
        auto id = size_t(code) < face.encoding.size()
            ? FT_Get_Name_Index(face.ft, face.encoding[code].c_str()) : FT_Get_Char_Index(face.ft,code);
        if (!id || FT_Load_Glyph(face.ft,id,FT_LOAD_NO_SCALE | FT_LOAD_NO_HINTING)) return nullptr;
        return face.ft;
    }
};

// The glyph path of character item i (nullptr if its font has none)
const wxGraphicsPath* Painter::Impl::glyphPath(const Page& page,const Item& i) {
    const auto& f = page.fonts.at(i.font);
    Key key{f.file,f.encoding,f.size,f.slant,f.extend,i.code};
    auto it = paths.find(key);
    if (it == paths.end()) {
        auto ft = glyph(f,i.code);
        if (!ft || !ft->units_per_EM) return nullptr;
        Outline o{wxGraphicsRenderer::GetDefaultRenderer()->CreatePath(), f.size/ft->units_per_EM,f.slant,f.extend};
        FT_Outline_Funcs funcs{moveTo,lineTo,conicTo,cubicTo,0,0};
        FT_Outline_Decompose(&ft->glyph->outline,&funcs,&o);
        if (o.started) o.path.CloseSubpath();
        it=paths.emplace(std::move(key),o.path).first;
        boxes.emplace(it->first,it->second.GetBox());
    }
    return &it->second;
}

std::vector<Painter::Impl::Ink> Painter::Impl::inks(const Page& page) {
    std::vector<Ink> out;
    out.reserve(page.items.size());
    std::map<std::pair<int,int>,const wxRect2DDouble*> local;   // (font IDs are the page's: resolved once each)
    for (const auto& i : page.items) {
        Ink k{i.kind,i.font,i.code,i.x,i.y,i.w,i.h,(unsigned(i.red)<<16)|(unsigned(i.green)<<8)|i.blue,i.x,i.y,i.x,i.y};
        if (i.kind=='R' || i.kind=='I') { k.y0=i.y-i.h; k.x1=i.x+i.w; }
        else if (i.kind=='c' || i.kind=='C') {
            k.w=k.h=0;
            auto [at,fresh]=local.try_emplace({i.font,i.code},nullptr);
            if (fresh && glyphPath(page,i)) {
                const auto& f = page.fonts.at(i.font);
                at->second=&boxes.at(Key{f.file,f.encoding,f.size,f.slant,f.extend,i.code});
            }
            if (at->second) {
                const auto& b = *at->second;
                k.x0=i.x+b.m_x; k.y0=i.y+b.m_y; k.x1=k.x0+b.m_width; k.y1=k.y0+b.m_height;
            } else { const auto& f = page.fonts.at(i.font); k.y0=i.y-f.size*.7; k.x1=i.x+1; }   // (draw's placeholder)
        }
        out.push_back(k);
    }
    return out;
}

Painter::Painter() : impl(std::make_unique<Impl>()) {}
void Painter::setNight(bool enabled){
    if(impl->night==enabled)return;
    impl->night=enabled;
    impl->sheets.clear();
    impl->cachedPixels=0;
}
wxColour Painter::paperColor(bool night){
    return night?wxColour(32,35,42):wxColour(255,255,255);
}
// Match preview.js. Replace the black and white components with paper ink
// and background, retaining the hue of coloured links and mathematical rules.
static wxColour nightInk(int r,int g,int b){
    int lo=std::min({r,g,b}),hi=std::max({r,g,b});
    auto channel=[&](int c,int ink,int paper){
        return wxRound((ink*(255-hi)+paper*lo)/255.+.48*(hi-lo)+.5*(c-lo));
    };
    return wxColour(channel(r,230,32),channel(g,232,35),channel(b,237,42));
}
wxBitmap Painter::Impl::textBand(const Page& page,const std::vector<size_t>& visible,double scale,const wxRect& rect){
    if(rect.IsEmpty()||double(rect.width)*rect.height>4000000)return {};
    for(auto j:visible)if(page.items[j].kind=='I'||page.items[j].kind=='R')return {};
    if(scale!=maskScale||masks.size()>4096){masks.clear();maskScale=scale;}
    wxImage image(rect.width,rect.height,false);
    if(!image.IsOk())return {};
    const auto paper=Painter::paperColor(night);
    image.SetRGB(wxRect(0,0,rect.width,rect.height),paper.Red(),paper.Green(),paper.Blue());
    auto pixels=image.GetData();
    std::map<std::pair<int,int>,const wxGraphicsPath*> pathsHere;
    for(auto j:visible){
        const auto& i=page.items[j];
        if(i.kind=='t')continue;
        auto [p,fresh]=pathsHere.try_emplace({i.font,i.code},nullptr);
        if(fresh)p->second=glyphPath(page,i);
        if(!p->second)return {};
        // Quarter-pixel phases keep the same apparent kerning as vector
        // rendering. The underlying outline uniquely identifies face and size.
        const int px=wxRound(4*i.x*scale),py=wxRound(4*i.y*scale);
        const int fx=(px%4+4)%4,fy=(py%4+4)%4;
        const auto key=std::make_pair(p->second,4*fy+fx);
        auto found=masks.find(key);
        if(found==masks.end()){
            const auto& font=page.fonts.at(i.font);
            auto face=glyph(font,i.code);
            if(!face||!face->units_per_EM)return {};
            auto& outline=face->glyph->outline;
            const double k=font.size*scale*64/face->units_per_EM;
            for(int n=0;n<outline.n_points;++n){
                auto& v=outline.points[n];
                v.x=std::lround((v.x*font.extend+v.y*font.slant)*k)+16*fx;
                v.y=std::lround(v.y*k)-16*fy;
            }
            FT_BBox box;FT_Outline_Get_CBox(&outline,&box);
            const int x=std::floor(box.xMin/64.),y=std::ceil(box.yMax/64.);
            const int w=int(std::ceil(box.xMax/64.))-x,h=y-int(std::floor(box.yMin/64.));
            if(w>256||h>256||w<=0||h<=0)return {};
            Mask m{x,-y,w,h,std::vector<unsigned char>(w*h)};
            FT_Outline_Translate(&outline,-64*x,64*(h-y));
            FT_Bitmap bitmap{};
            bitmap.width=w;bitmap.rows=h;bitmap.pitch=w;bitmap.buffer=m.coverage.data();
            bitmap.pixel_mode=FT_PIXEL_MODE_GRAY;bitmap.num_grays=256;
            if(FT_Outline_Get_Bitmap(library,&outline,&bitmap))return {};
            found=masks.emplace(key,std::move(m)).first;
        }
        const auto& m=found->second;
        int x=(px-fx)/4+m.x-rect.x,y=(py-fy)/4+m.y-rect.y;
        int first=std::max(0,-x),last=std::min(m.w,rect.width-x);
        if(first>=last)continue;
        const auto color=night?nightInk(i.red,i.green,i.blue):wxColour(i.red,i.green,i.blue);
        const int ink[]={color.Red(),color.Green(),color.Blue()};
        for(int v=std::max(0,-y);v<std::min(m.h,rect.height-y);++v){
            auto dest=pixels+3*((v+y)*rect.width+x+first);
            auto src=m.coverage.data()+v*m.w+first;
            for(int u=first;u<last;++u,++src,dest+=3){
                if(!*src)continue;
                for(int c=0;c<3;++c)dest[c]=(dest[c]*(255-*src)+ink[c]*(*src)+127)/255;
            }
        }
    }
    return wxBitmap(image);
}
Painter::~Painter() = default;

// Cache static ink at device resolution. The canvas draws selections, the
// caret and revision marks separately, using the current source positions.
void Painter::drawSheet(wxGraphicsContext& gc,const Page& page,const fs::path& project,
                        const std::string& hash,double scale,double density,size_t slot) {
    const double factor=scale*density;
    const wxBitmap* image=sheet(page,project,hash,factor,slot);
    if(!image){gc.PushState();gc.Scale(scale,scale);draw(gc,page,project);gc.PopState();return;}
    auto& made=impl->sheets.front();
    if(made.bitmap.IsNull())made.bitmap=gc.CreateBitmap(*image);
    gc.DrawBitmap(made.bitmap,0,0,image->GetWidth()/density,image->GetHeight()/density);
}

const wxBitmap* Painter::cachedSheet(const std::string& hash) const {
    for(const auto& row:impl->sheets)if(row.hash==hash)return &row.image;
    return nullptr;
}
bool Painter::imageCached(const fs::path& path,int page) const {
    return impl->images.count({path,page})!=0;
}
bool Painter::loadingFigure(){
    auto& task=impl->figure;
    if(!task.valid())return false;
    if(task.wait_for(std::chrono::milliseconds(0))!=std::future_status::ready)return true;
    auto& bitmap=impl->images[impl->loading];
    auto image=task.get();
    if(image.IsOk())bitmap=wxBitmap(image);
    return false;
}
bool Painter::startFigure(const fs::path& project,const Item& image){
    auto path=project/image.image;
    if(imageCached(path,image.imagePage))return false;
    auto ext=label(path.extension()).Lower();
    if(ext!=".pdf"&&ext!=".png"&&ext!=".jpg"&&ext!=".jpeg")return false;
    std::error_code ec;
    if(!fs::is_regular_file(path,ec)||!within(project,path))return false;
    impl->loading={path,image.imagePage};
    if(ext==".pdf"){
        if(!impl->pdf)impl->pdf=std::make_unique<PdfFigures>();
        impl->figure=std::async(std::launch::async,[pdf=impl->pdf.get(),path,number=image.imagePage]{
            return pdf->read(path,number);
        });
    }else{
        impl->figure=std::async(std::launch::async,[path]{
            wxImage img;
            img.LoadFile(label(path),wxBITMAP_TYPE_ANY);
            return img;
        });
    }
    return true;
}

const wxBitmap* Painter::sheet(const Page& page,const fs::path& project,const std::string& hash,double factor,size_t slot) {
    const int w=int(std::ceil(page.width*factor)),h=int(std::ceil(page.height*factor));
    auto& sheets=impl->sheets;
    auto found=std::find_if(sheets.begin(),sheets.end(),[&](const Impl::Raster& row){
        return row.hash==hash && row.scale==factor;
    });
    if(found!=sheets.end()){
        sheets.splice(sheets.begin(),sheets,found);
    }else{
        constexpr size_t budget=24*1024*1024; // about 96 MiB at 32 bits per pixel
        const size_t pixels=size_t(w)*h;
        Impl::Raster made{hash,factor,pixels,{},{},slot,{},page.fonts};
        if(w>0 && h>0 && pixels<=budget && w<=8192 && h<=8192){
            // Use identical masks for the typeset sheet and the local echo.
            // Keep the vector renderer for mixed graphics and oversized sheets.
            std::vector<size_t> visible;
            visible.reserve(page.items.size());
            for(size_t j=0;j<page.items.size();++j)if(page.items[j].kind!='t')visible.push_back(j);
            wxBitmap image=impl->textBand(page,visible,factor,wxRect(0,0,w,h));
            if(!image.IsOk()){
            made.inks=impl->inks(page);
            // The sheet as it was (the last raster of this slot at this scale and size), if most of it holds
            auto before=slot==size_t(-1)?sheets.end():std::find_if(sheets.begin(),sheets.end(),[&](const Impl::Raster& row){
                return !row.inks.empty() && row.slot==slot && row.scale==factor && row.image.IsOk() && row.image.GetWidth()==w && row.image.GetHeight()==h;
            });
            std::vector<wxRect2DDouble> dirty;
            bool whole=before==sheets.end();
            if(!whole){
                // (a font of both pages that is another font now: all of it again)
                for(const auto& [id,f]:page.fonts){
                    auto o=before->fonts.find(id);
                    if(o!=before->fonts.end()&&(o->second.file!=f.file||o->second.encoding!=f.encoding||o->second.size!=f.size||
                                                 o->second.slant!=f.slant||o->second.extend!=f.extend)){whole=true;break;}
                }
            }
            if(!whole){
                std::unordered_map<Impl::Ink,int,Impl::InkHash> old;
                old.reserve(before->inks.size());
                for(const auto& k:before->inks)if(k.kind!='t')++old[k];
                double area=0;
                const double pad=1.5/factor;
                auto mark=[&](const Impl::Ink& k){
                    if(k.kind=='I')whole=true;
                    dirty.push_back({k.x0-pad,k.y0-pad,k.x1-k.x0+2*pad,k.y1-k.y0+2*pad});
                    area+=dirty.back().m_width*dirty.back().m_height;
                };
                for(const auto& k:made.inks){
                    if(k.kind=='t')continue;
                    auto it=old.find(k);
                    if(it!=old.end()&&it->second>0)--it->second;else mark(k);
                }
                for(const auto& k:before->inks){
                    if(k.kind=='t')continue;
                    auto it=old.find(k);
                    if(it!=old.end()&&it->second>0){--it->second;mark(k);}
                }
                if(area>page.width*page.height*.5)whole=true;
            }
            if(!whole){
                // the changed boxes as bands: those whose rows overlap as one (a paragraph's lines: one
                // band), each cleared and drawn again
                std::sort(dirty.begin(),dirty.end(),[](const wxRect2DDouble& a,const wxRect2DDouble& b){return a.m_y<b.m_y;});
                std::vector<wxRect2DDouble> bands;
                for(const auto& r:dirty){
                    if(!bands.empty()&&r.m_y<=bands.back().GetBottom()+1){
                        wxRect2DDouble u;wxRect2DDouble::Union(bands.back(),r,&u);bands.back()=u;continue;
                    }
                    bands.push_back(r);
                }
                // (in place: the raster it was is this page's now -- its only reference, or the DC would
                // copy it --; a page of the slot before goes from the cache)
                image=before->image;before->image=wxBitmap();
                impl->cachedPixels-=before->pixels;sheets.erase(before);
                if(image.IsOk()&&!bands.empty()){
                    wxMemoryDC mem(image);
                    std::unique_ptr<wxGraphicsContext> tile(wxGraphicsContext::Create(mem));
                    if(tile){
                        tile->Scale(factor,factor);
                        std::vector<size_t> only;
                        for(const auto& b:bands){
                            only.clear();
                            for(size_t n=0;n<made.inks.size();++n){
                                const auto& k=made.inks[n];
                                if(k.kind!='t'&&k.x1>=b.m_x&&k.x0<=b.GetRight()&&k.y1>=b.m_y&&k.y0<=b.GetBottom())only.push_back(n);
                                // (a virtual character's own glyphs follow its t record: drawn with it)
                            }
                            tile->PushState();
                            tile->Clip(b.m_x,b.m_y,b.m_width,b.m_height);
                            tile->SetPen(*wxTRANSPARENT_PEN);tile->SetBrush(wxBrush(paperColor(impl->night)));
                            tile->DrawRectangle(b.m_x,b.m_y,b.m_width,b.m_height);
                            draw(*tile,page,project,&only);
                            tile->PopState();
                        }
                        tile.reset();
                    }else image=wxBitmap();
                    mem.SelectObject(wxNullBitmap);
                }
            }
            if(!image.IsOk()){
                image=wxBitmap(w,h);
                if(image.IsOk()){
                    wxMemoryDC mem(image);
                    mem.SetBackground(wxBrush(paperColor(impl->night)));
                    mem.Clear();
                    std::unique_ptr<wxGraphicsContext> tile(wxGraphicsContext::Create(mem));
                    if(tile){
                        tile->Scale(factor,factor);
                        draw(*tile,page,project);
                        tile.reset();
                    }
                    mem.SelectObject(wxNullBitmap);
                }
            }
            }
            if(image.IsOk()){
                while(!sheets.empty() && impl->cachedPixels+pixels>budget){
                    impl->cachedPixels-=sheets.back().pixels;
                    sheets.pop_back();
                }
                made.image=image;
            }
        }
        if(!made.image.IsOk())return nullptr;
        // (a slot's older rasters stay only as other pages' cache: the newest is its base)
        sheets.push_front(std::move(made));
        impl->cachedPixels+=pixels;
    }
    return &sheets.front().image;
}

void Painter::draw(wxGraphicsContext& gc,const Page& page,const fs::path& project,const std::vector<size_t>* only) {
    gc.SetBrush(impl->night?wxBrush(nightInk(0,0,0)):*wxBLACK_BRUSH); gc.SetPen(*wxTRANSPARENT_PEN);
    unsigned current=0;
    // Font IDs are local to the display list. Resolve the full font paths
    // once per distinct glyph, even on a cold rasterization.
    std::map<std::pair<int,int>,const wxGraphicsPath*> glyphs;
    const size_t count=only?only->size():page.items.size();
    for (size_t k = 0; k < count; ++k) {
        const size_t index=only?(*only)[k]:k;
        const auto& i = page.items[index];
        unsigned fill=(unsigned(i.red)<<16)|(unsigned(i.green)<<8)|i.blue;
        if(fill!=current){
            gc.SetBrush(wxBrush(impl->night?nightInk(i.red,i.green,i.blue):wxColour(i.red,i.green,i.blue)));
            current=fill;
        }
        if (i.kind == 'R') { gc.DrawRectangle(i.x,i.y-i.h,i.w,i.h); continue; }
        if (i.kind == 'I') {
            fs::path path = project / i.image;
            auto [entry,fresh] = impl->images.try_emplace(std::make_pair(path,i.imagePage));
            std::error_code ec;
            if (fresh && fs::is_regular_file(path,ec) && within(project,path)) {
                wxImage img;
                auto ext=label(path.extension()).Lower();
                if(ext==".pdf"){
                    // A synchronous capture may request a different PDF
                    // while the document view is preparing its next figure.
                    if(impl->figure.valid())impl->figure.wait();
                    if(!impl->pdf)impl->pdf=std::make_unique<PdfFigures>();
                    img=impl->pdf->read(path,i.imagePage);
                }else if(ext==".png"||ext==".jpg"||ext==".jpeg"){
                    img.LoadFile(label(path),wxBITMAP_TYPE_ANY);
                }
                if (img.IsOk()) entry->second=wxBitmap(img);
            }
            auto transform = page.imageTransforms.find(index);
            gc.PushState();
            if (transform != page.imageTransforms.end()) gc.ConcatTransform(gc.CreateMatrix(transform->second));
            if (entry->second.IsOk()) gc.DrawBitmap(entry->second,i.x,i.y-i.h,i.w,i.h);
            else { gc.StrokeLine(i.x,i.y-i.h,i.x+i.w,i.y); }
            gc.PopState();
            continue;
        }
        if (i.kind == 't') continue; // the following C records draw the virtual character
        auto [at,fresh]=glyphs.try_emplace({i.font,i.code},nullptr);
        if(fresh)at->second=impl->glyphPath(page,i);
        const auto* path=at->second;
        if(!path){
            const auto& f = page.fonts.at(i.font);
            gc.DrawRectangle(i.x,i.y-f.size*.7,1,f.size*.7);
            continue;
        }
        gc.PushState(); gc.Translate(i.x,i.y); gc.FillPath(*path,wxWINDING_RULE); gc.PopState();
    }
}

const Font::Metrics& Painter::metrics(const Page& page,const Item& item){
    const auto& f=page.fonts.at(item.font);
    auto [local,unknown]=f.metrics.try_emplace(item.code);
    if(!unknown)return local->second;
    if(item.kind=='t'){
        auto& m=local->second;
        m={f.size*.5,0,f.size*.5};
        auto parts=f.components.find(item.code);
        if(parts==f.components.end())return m;
        bool first=true;
        for(const auto& part:parts->second){
            Item glyph;glyph.kind='C';glyph.font=part.font;glyph.code=part.code;
            const auto& ink=metrics(page,glyph);
            if(first)m={part.dx+ink.advance,part.dx+ink.left,part.dx+ink.right};
            else{
                m.advance=std::max(m.advance,part.dx+ink.advance);
                m.left=std::min(m.left,part.dx+ink.left);
                m.right=std::max(m.right,part.dx+ink.right);
            }
            first=false;
        }
        return m;
    }
    auto [pos,first]=impl->metrics.try_emplace({f.file,f.encoding,f.size,f.slant,f.extend,item.code});
    if(!first)return local->second=pos->second;
    auto& m=pos->second;
    m={f.size*.5,0,f.size*.5};
    auto face=impl->glyph(f,item.code);
    if(face && face->units_per_EM){
        const double scale=f.size/face->units_per_EM;
        m.advance=face->glyph->metrics.horiAdvance*scale*f.extend;
        m.right=m.advance;
        // The same horizontal transform as Outline::point, including synthetic slant.
        const auto& outline=face->glyph->outline;
        for(int j=0;j<outline.n_points;++j){
            const auto& p=outline.points[j];
            const double x=(p.x*f.extend+p.y*f.slant)*scale;
            m.left=j?std::min(m.left,x):x;
            m.right=j?std::max(m.right,x):x;
        }
    }
    return local->second=m;
}

double Painter::advance(const Page& page,const Item& item){
    if(item.character()&&item.code==' '&&item.w>0)return item.w;
    return metrics(page,item).advance;
}

// Carry whole words down the existing text column. Retain TeX's glyph spacing,
// baselines, superscripts and virtual glyph components within each run. TeX
// will supply exact justification, hyphenation and page breaks shortly.
void Painter::wrapPrediction(Page& page,size_t at,double base,double em,double growth,wxRect2DDouble& damage){
    auto& items=page.items;
    struct Row {size_t start,end;double x,y,right;};
    std::vector<Row> rows;
    size_t current=0;
    for(size_t j=0;j<items.size();++j){
        const auto& i=items[j];
        if(!i.character())continue;
        if(rows.empty()||std::abs(i.y-rows.back().y)>.68*em||i.x<rows.back().x-em){
            rows.push_back({j,j,i.x,i.y,i.x});
        }
        auto& row=rows.back();
        if(i.x>row.right+3*em)rows.push_back({j,j,i.x,i.y,i.x});
        auto& line=rows.back();
        line.end=j+1;
        while(line.end<items.size()&&items[line.end].kind=='C')++line.end;
        line.right=std::max(line.right,i.x+advance(page,i));
        if(j<=at)current=rows.size()-1;
    }
    if(rows.empty()||std::abs(rows[current].y-base)>.68*em)return;
    const auto& here=rows[current];
    double left=here.x,limit=0,step=1.2*em;
    for(const auto& row:rows){
        double dy=std::abs(row.y-base);
        if(dy<.7*em||dy>9*em||std::abs(row.x-here.x)>3*em)continue;
        left=std::min(left,row.x);
        limit=std::max(limit,row.right);
        if(dy<1.6*em)step=dy;
    }
    // Nearby short paragraphs can all be narrower than the unedited line.
    // Their ends cannot be its column edge. Wrapping there both moves the
    // caret into the next paragraph and clips the old ink out of the repaint.
    if(here.right-growth>limit+.25*em&&current+1<rows.size()){
        size_t last=here.end-1;
        while(last>here.start&&items[last].kind=='C')--last;
        const auto& a=items[last].source;
        const auto& b=items[rows[current+1].start].source;
        // A normal continuation may still need wrapping at a narrow column
        // edge. Only reject the estimate across a gap in the source markup.
        if(!a.file.empty()&&a.file==b.file&&b.offset>a.offset+a.length+2)return;
    }
    if(limit-left<.55*(here.right-left))limit=page.width-std::min(left,3*em);
    limit=std::min(limit,page.width-em);
    // Keep an adjacent column out of the repaint, including its antialiased edge.
    for(const auto& row:rows)if(row.x>limit&&row.x<damage.GetRight()+em){
        damage.m_width=std::min(damage.m_width,(limit+row.x)*.5-damage.m_x);
    }
    for(size_t r=current;r<rows.size();++r){
        auto row=rows[r];
        if(row.right<=limit+.25*em)break;
        size_t cut=row.end;
        double prev=row.x;
        for(size_t j=row.start;j<row.end;++j){
            const auto& i=items[j];
            if(!i.character())continue;
            if(i.x-prev>.12*em||i.code==' ')cut=j+(i.code==' ');
            prev=i.x+advance(page,i);
            if(prev>limit)break;
        }
        if(cut<=row.start||cut>=row.end)break;
        const double x=items[cut].x;
        double target=row.y+step;
        if(r+1<rows.size()&&rows[r+1].y>row.y&&std::abs(rows[r+1].x-left)<3*em){
            auto& next=rows[r+1];
            if(next.start!=row.end||std::abs(next.x-left)>.6*em||
               next.y-row.y<.8*em||next.y-row.y>1.6*em)break;
            target=next.y;
            size_t last=row.end-1;
            while(last>cut&&items[last].kind=='C')--last;
            // An automatic discretionary hyphen has no source. If that
            // break goes away, rejoin the two pieces without a word space.
            const bool hyphen=items[last].code=='-'&&items[last].source.file.empty();
            const double tail=hyphen?items[last].x:row.right+.28*em;
            if(hyphen)for(size_t j=last;j<row.end;++j)items[j].kind='x';
            const double shift=left+tail-x-next.x;
            for(size_t j=next.start;j<next.end;++j)items[j].x+=shift;
            next.start=cut;next.x=left;next.right+=shift;
        }else if(target>page.height-em)break;
        for(size_t j=cut;j<row.end;++j){
            items[j].x+=left-x;items[j].y+=target-row.y;
        }
        wxRect2DDouble band(left-.25*em,row.y-1.1*em,limit-left+.5*em,target-row.y+1.6*em);
        wxRect2DDouble combined;wxRect2DDouble::Union(damage,band,&combined);damage=combined;
    }
}

bool Painter::predict(Page& page,const fs::path& file,int start,std::string_view erased,std::string_view text,wxRect2DDouble& damage){
    // Only extrapolate a plain text run. A command, ligature replacement or
    // structural edit must be laid out by TeX. Never modify the engine page.
    const int end=start+int(erased.size());
    auto& items=page.items;
    size_t index=items.size(),previous=items.size();
    for(size_t j=0;j<items.size();++j){
        const auto& i=items[j];
        if(!i.character()||i.source.file.native()!=file.native())continue;
        if(i.source.offset==start){index=j;break;}
        if(i.source.offset+i.source.length==start)previous=j;
    }
    bool append=index==items.size();
    if(append&&(previous==items.size()||(!erased.empty()&&erased.front()!=' ')))return false;
    Item model=items[append?previous:index];
    if(!model.source.length||model.source.length!=1||model.code<32||model.code>126)return false;
    if(append){
        index=previous+1;
        while(index<items.size()&&items[index].kind=='C')++index;
        model.x+=advance(page,model);
    }
    const auto& font=page.fonts.at(model.font);
    size_t after=index;
    double removed=0;
    if(!erased.empty()){
        // TeX normally represents a space by the gap between two glyphs.
        // Locally typed spaces have an explicit item instead. Consume both
        // forms, validating the whole run before changing the displayed page.
        for(int pos=start;pos<end;++pos){
            const auto ch=static_cast<unsigned char>(erased[pos-start]);
            if(after==items.size()||!items[after].character()||
               items[after].source.file.native()!=file.native()||items[after].source.offset!=pos){
                if(ch==' ')continue;
                return false;
            }
            const auto& glyph=items[after];
            if(ch<32||ch>126||glyph.code!=ch||glyph.source.length!=1||
               glyph.y!=model.y||glyph.x<model.x)return false;
            removed=glyph.x+advance(page,glyph)-model.x;
            ++after;while(after<items.size()&&items[after].kind=='C')++after;
        }
        if(after<items.size()){
            const auto& next=items[after];
            if(next.character()&&next.y==model.y&&next.source.file.native()==file.native()&&
               next.source.offset==end&&next.x>=model.x&&next.x<=model.x+removed+2*font.size)
                removed=next.x-model.x;
        }
    }
    std::vector<Item> added;
    double width=0;
    for(size_t j=0;j<text.size();++j){
        Item i=model;i.code=static_cast<unsigned char>(text[j]);i.x+=width;
        i.source={file,start+int(j),1};
        if(i.code==' '){
            // An invisible logical glyph keeps the caret and the next
            // insertion addressable even when typing at the end of a word.
            i.kind='t';i.w=font.size*.28;width+=i.w;added.push_back(i);continue;
        }
        if(model.code==' '&&model.w>0&&font.components.empty())i.kind='c';
        i.w=0;
        if(i.kind=='t'){
            auto glyph=font.components.find(i.code);
            if(glyph==font.components.end()||glyph->second.empty()){
                // A previously unseen ASCII letter in a virtual text font:
                // use its physical face only when its ASCII mapping is direct.
                auto sample=font.components.find(model.code);
                if(sample==font.components.end()||sample->second.size()!=1||
                   sample->second.front().code!=model.code)return false;
                i.kind='c';i.font=sample->second.front().font;
            }else{
                added.push_back(i);
                for(const auto& part:glyph->second){
                    auto real=i;real.kind='C';real.source={};real.font=part.font;real.code=part.code;
                    real.x+=part.dx;real.y+=part.dy;added.push_back(std::move(real));
                }
            }
        }
        if(i.kind=='c')added.push_back(i);
        width+=advance(page,i);
    }
    // Follow this baseline only. Stop at a new line or a column gutter.
    double right=model.x+removed;
    for(size_t j=after;j<items.size();++j){
        auto& i=items[j];
        if(i.kind=='I'||std::abs(i.y-model.y)>.68*font.size||i.x<model.x-font.size*.2||i.x>right+2*font.size)break;
        right=std::max(right,i.x);i.x+=width-removed;
    }
    for(auto& i:items)if(i.source.offset>=end&&i.source.file.native()==file.native())
        i.source.offset+=int(text.size())-(end-start);
    if(!page.imageTransforms.empty()){
        decltype(page.imageTransforms) moved;
        for(const auto& [j,m]:page.imageTransforms)moved.emplace(j<after?j:j-(after-index)+added.size(),m);
        page.imageTransforms=std::move(moved);
    }
    items.erase(items.begin()+index,items.begin()+after);
    items.insert(items.begin()+index,added.begin(),added.end());
    wxRect2DDouble band(model.x-.3*font.size,model.y-1.08*font.size,
                        right-model.x+width+1.9*font.size,1.46*font.size);
    if(damage.m_width<=0)damage=band;
    else {wxRect2DDouble combined;wxRect2DDouble::Union(damage,band,&combined);damage=combined;}
    if(width>removed)wrapPrediction(page,index,model.y,font.size,width-removed,damage);
    return true;
}

static std::vector<size_t> predictionItems(const Page& page,const wxRect2DDouble& damage){
    // Keep the last typeset bitmap intact. Only the affected strip needs to
    // be painted over it while a new TeX pass is in progress.
    std::vector<size_t> visible;
    for(size_t j=0;j<page.items.size();++j){
        const auto& i=page.items[j];
        if(i.kind=='t'||i.kind=='x')continue;
        if(i.kind=='R'||i.kind=='I'){
            if(!page.imageTransforms.count(j)&&(i.x>damage.GetRight()||i.y<damage.m_y||
               i.x+i.w<damage.m_x||i.y-i.h>damage.GetBottom()))continue;
        }else{
            double em=page.fonts.at(i.font).size;
            if(i.x-2*em>damage.GetRight()||i.x+2*em<damage.m_x||
               i.y+em<damage.m_y||i.y-2*em>damage.GetBottom())continue;
        }
        visible.push_back(j);
    }
    return visible;
}

wxRect Painter::bandRect(const Page& page,const wxRect2DDouble& damage,double scale){
    const int x=std::max(0,int(std::floor(damage.m_x*scale))),y=std::max(0,int(std::floor(damage.m_y*scale)));
    const int w=int(std::ceil(std::min(page.width,damage.GetRight())*scale))-x;
    const int h=int(std::ceil(std::min(page.height,damage.GetBottom())*scale))-y;
    return wxRect(x,y,w,h);
}

wxBitmap Painter::predictionBitmap(const Page& page,const wxRect2DDouble& damage,double scale){
    return impl->textBand(page,predictionItems(page,damage),scale,bandRect(page,damage,scale));
}

void Painter::drawPrediction(wxGraphicsContext& gc,const Page& page,const fs::path& project,const wxRect2DDouble& damage){
    auto visible=predictionItems(page,damage);
    gc.PushState();
    gc.Clip(damage.m_x,damage.m_y,std::min(damage.m_width,page.width-damage.m_x),
            std::min(damage.m_height,page.height-damage.m_y));
    gc.SetPen(*wxTRANSPARENT_PEN);gc.SetBrush(wxBrush(paperColor(impl->night)));
    gc.DrawRectangle(damage.m_x-1,damage.m_y-1,damage.m_width+2,damage.m_height+2);
    draw(gc,page,project,&visible);
    gc.PopState();
}

std::pair<double,double> Painter::caretEdges(const Page& page,size_t index){
    const auto& item=page.items[index];
    if(item.code==' '&&item.w>0)return {item.x,item.x+item.w};
    const auto& m=metrics(page,item);
    double left=item.x+std::min(0.,m.left),right=item.x+std::max(m.advance,m.right);
    // Both glyphs must give the same insertion point. TeX can kern their origins,
    // and a font's advance need not split the white space evenly.
    auto join=[&](const Item& a,const Item& b,double& edge){
        if(a.source.file.native()!=b.source.file.native()||a.source.offset+a.source.length>b.source.offset||
           a.y!=b.y||a.x>=b.x||!a.source.length||!b.source.length)return;
        const auto& first=metrics(page,a);
        const double gap=b.x-(a.x+first.advance),em=page.fonts.at(a.font).size;
        if(gap<-.5*em||gap>.12*em)return; // separate runs, columns or words
        edge=(a.x+first.right+b.x+metrics(page,b).left)*.5;
    };
    auto prev=index,next=index+1;
    while(prev&&page.items[prev-1].kind=='C')--prev;
    while(next<page.items.size()&&page.items[next].kind=='C')++next;
    if(prev)join(page.items[prev-1],item,left);
    if(next<page.items.size())join(item,page.items[next],right);
    return {left,right};
}

std::optional<PageHit> Painter::hit(const Page& page,double x,double y) {
    const Item* best=nullptr;
    double bestRow=1e20,bestGap=1e20,bestCentre=1e20;
    for (const auto& i:page.items) {
        if (!i.character()) continue;
        const auto& f=page.fonts.at(i.font);
        double width=std::max(.1,advance(page,i));
        double row=std::max({i.y-f.size*.78-y,y-i.y-f.size*.2,0.0});
        double gap=std::max({i.x-x,x-i.x-width,0.0});
        // A directly clicked running page number has no editable source.
        // In the margin only editable glyphs compete for the closest line.
        if(i.source.file.empty()&&(row>0||gap>0))continue;
        double centre=std::abs(i.x+width*.5-x)+std::abs(i.y-f.size*.3-y);
        if (std::tie(row,gap,centre)<std::tie(bestRow,bestGap,bestCentre)) {
            best=&i;bestRow=row;bestGap=gap;bestCentre=centre;
        }
    }
    if(!best)return {};
    auto [left,right]=caretEdges(page,size_t(best-page.items.data()));
    return PageHit{best->source,std::clamp((x-left)/std::max(.1,right-left),0.0,1.0)};
}
