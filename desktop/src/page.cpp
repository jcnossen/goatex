#include "page.h"
#include "pdf_figure.h"
#include "project.h"
#include <wx/brush.h>
#include <wx/dcmemory.h>
#include <list>
#include <ft2build.h>
#include FT_FREETYPE_H
#include FT_OUTLINE_H
#include <fstream>
#include <sstream>
#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <charconv>
#include <limits>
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
    std::ifstream input(state / "dl" / (hash + ".gdl"), std::ios::binary|std::ios::ate);
    std::streamoff size=input.tellg();
    if (size<=0) throw std::runtime_error("Missing or unreadable engine page");
    std::string data(static_cast<size_t>(size),'\0');
    if (!input.seekg(0).read(data.data(),size)) throw std::runtime_error("Incomplete engine page");
    Page p;
    // Line count is an upper bound, usually within a few percent of the item
    // count. Avoid reallocating and moving thousands of paths as the page grows.
    p.items.reserve(std::count(data.begin(),data.end(),'\n')+1);
    std::vector<GraphicsState> graphics(1);
    int font = -1;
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
            p.fonts[id] = {fs::u8path(file), fs::u8path(enc), size*pixel,
                           slant/1000., extend ? extend/1000. : 1.};
        } else if (op == 'N') {
            int id; in >> id; sources[id].file = fs::u8path(afterSpace(in));
        } else if (op == 'L') graphicsLiteral(in, graphics);
    }
    if (!p.width || !p.height) throw std::runtime_error("Missing or unreadable engine page");
    return p;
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
    struct Raster {
        std::string hash;
        double scale;
        size_t pixels;
        wxGraphicsBitmap bitmap;
    };
    std::list<Raster> sheets;
    size_t cachedPixels=0;
    FT_Library library{};
    std::map<std::pair<fs::path,fs::path>, Face> faces;
    using Key = std::tuple<fs::path,fs::path,double,double,double,int>;
    std::map<Key, wxGraphicsPath> paths;
    std::map<Key,double> advances;
    std::map<std::pair<fs::path,int>,wxBitmap> images;
    std::unique_ptr<PdfFigures> pdf;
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

Painter::Painter() : impl(std::make_unique<Impl>()) {}
Painter::~Painter() = default;

// Cache static ink at device resolution. The canvas draws selections, the
// caret and revision marks separately, using the current source positions.
void Painter::drawSheet(wxGraphicsContext& gc,const Page& page,const fs::path& project,
                        const std::string& hash,double scale,double density) {
    const double factor=scale*density;
    const int w=int(std::ceil(page.width*factor)),h=int(std::ceil(page.height*factor));
    auto& sheets=impl->sheets;
    auto found=std::find_if(sheets.begin(),sheets.end(),[&](const Impl::Raster& row){
        return row.hash==hash && row.scale==factor;
    });
    if(found!=sheets.end()){
        sheets.splice(sheets.begin(),sheets,found);
    }else{
        constexpr size_t budget=16*1024*1024; // about 64 MiB at 32 bits per pixel
        const size_t pixels=size_t(w)*h;
        wxGraphicsBitmap bitmap;
        if(w>0 && h>0 && pixels<=budget && w<=8192 && h<=8192){
            while(!sheets.empty() && impl->cachedPixels+pixels>budget){
                impl->cachedPixels-=sheets.back().pixels;
                sheets.pop_back();
            }
            wxBitmap image(w,h);
            if(image.IsOk()){
                wxMemoryDC mem(image);
                mem.SetBackground(*wxWHITE_BRUSH);
                mem.Clear();
                std::unique_ptr<wxGraphicsContext> tile(wxGraphicsContext::Create(mem));
                if(tile){
                    tile->Scale(factor,factor);
                    draw(*tile,page,project);
                    tile.reset();
                    mem.SelectObject(wxNullBitmap);
                    bitmap=gc.CreateBitmap(image);
                }
            }
        }
        if(bitmap.IsNull()){
            gc.PushState();gc.Scale(scale,scale);draw(gc,page,project);gc.PopState();
            return;
        }
        sheets.push_front({hash,factor,pixels,bitmap});
        impl->cachedPixels+=pixels;
    }
    gc.DrawBitmap(sheets.front().bitmap,0,0,w/density,h/density);
}

void Painter::draw(wxGraphicsContext& gc,const Page& page,const fs::path& project) {
    gc.SetBrush(*wxBLACK_BRUSH); gc.SetPen(*wxTRANSPARENT_PEN);
    // Font IDs are local to the display list. Resolve the full font paths
    // once per distinct glyph, even on a cold rasterization.
    std::map<std::pair<int,int>,wxGraphicsPath> glyphs;
    unsigned current=0;
    for (size_t index = 0; index < page.items.size(); ++index) {
        const auto& i = page.items[index];
        unsigned fill=(unsigned(i.red)<<16)|(unsigned(i.green)<<8)|i.blue;
        if(fill!=current){
            gc.SetBrush(wxBrush(wxColour(i.red,i.green,i.blue)));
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
        auto& path=glyphs[{i.font,i.code}];
        if(path.IsNull()){
            const auto& f = page.fonts.at(i.font);
            Impl::Key key{f.file,f.encoding,f.size,f.slant,f.extend,i.code};
            auto it = impl->paths.find(key);
            if (it == impl->paths.end()) {
                auto ft = impl->glyph(f,i.code);
                if (!ft || !ft->units_per_EM) {
                    gc.DrawRectangle(i.x,i.y-f.size*.7,1,f.size*.7);
                    continue;
                }
                Outline o{gc.CreatePath(), f.size/ft->units_per_EM,f.slant,f.extend};
                FT_Outline_Funcs funcs{moveTo,lineTo,conicTo,cubicTo,0,0};
                FT_Outline_Decompose(&ft->glyph->outline,&funcs,&o);
                if (o.started) o.path.CloseSubpath();
                it=impl->paths.emplace(std::move(key),o.path).first;
            }
            path=it->second;
        }
        gc.PushState(); gc.Translate(i.x,i.y); gc.FillPath(path,wxWINDING_RULE); gc.PopState();
    }
}

double Painter::advance(const Page& page,const Item& item){
    const auto& f=page.fonts.at(item.font);
    auto [local,unknown]=f.widths.try_emplace(item.code,0.);
    if(!unknown)return local->second;
    auto [pos,first]=impl->advances.try_emplace({f.file,f.encoding,f.size,f.slant,f.extend,item.code},f.size*.5);
    if(!first)return local->second=pos->second;
    auto face=impl->glyph(f,item.code);
    if(face && face->units_per_EM)pos->second=face->glyph->metrics.horiAdvance*f.size*f.extend/face->units_per_EM;
    return local->second=pos->second;
}

std::optional<PageHit> Painter::hit(const Page& page,double x,double y) {
    const Item* best=nullptr;
    double bestRow=1e20,bestGap=1e20,bestCentre=1e20,fraction=0;
    for (const auto& i:page.items) {
        if (i.kind!='t'&&i.kind!='c'&&i.kind!='C') continue;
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
            fraction=std::clamp((x-i.x)/width,0.0,1.0);
        }
    }
    if(!best)return {};
    return PageHit{best->source,fraction};
}
