#pragma once
#include <wx/graphics.h>
#include <wx/affinematrix2d.h>
#include <wx/image.h>
#include <filesystem>
#include <map>
#include <memory>
#include <optional>
#include <functional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace fs = std::filesystem;
constexpr double pixel = 1.65 / 65536.0; // display pixels per TeX scaled point

struct Span { fs::path file; int offset = 0, length = 0; };
struct PageHit {
    Span glyph;
    double fraction;
};
struct Item {
    char kind{};
    unsigned char red{},green{},blue{};
    double x{}, y{}, w{}, h{};
    int font{}, code{};
    Span source;
    fs::path image;
    int imagePage=1;
    // GDL: c and t represent characters. C only paints part of a preceding t.
    bool character() const { return kind=='c'||kind=='t'; }
};
struct Font {
    fs::path file, encoding;
    double size{}, slant{}, extend{1};
    struct Metrics { double advance, left, right; }; // horizontal ink bounds relative to the origin
    mutable std::map<int,Metrics> metrics;
    struct Component { int font,code; double dx,dy; };
    std::map<int,std::vector<Component>> components;
};
struct Page {
    double width{}, height{};
    std::map<int, Font> fonts;
    std::vector<Item> items;
    std::map<size_t, wxAffineMatrix2D> imageTransforms;
    static Page load(const fs::path& state, const std::string& manifestLine);
    // The page of a manifest line from its display list (a .gdl file's bytes)
    static Page parse(const std::string& manifestLine, std::string_view data);
};
// The page with a paragraph's lines from the resident engine's message (desktop-para.h) in place
// of the lines it shows of it, those lines kept where they are (as many, the same first character
// where it was); none otherwise. root: the folder TeX's file names are from; live: a page item's
// source offset in the text TeX typeset the message from (-1: gone). The page's sources are then
// all offsets in that text: the lines' characters as the message has them, the others through live.
std::optional<Page> spliceParagraph(const Page& shown, const std::string& para, const fs::path& root,
                                    const std::function<int(const Span&)>& live, std::string* why = nullptr);
class Painter {
    struct Impl;
    std::unique_ptr<Impl> impl;
    const Font::Metrics& metrics(const Page& page,const Item& item);
    void wrapPrediction(Page& page,size_t at,double base,double em,double growth,wxRect2DDouble& damage);
public:
    Painter();
    ~Painter();
    void setNight(bool enabled);
    static wxColour paperColor(bool night);
    // slot: the sheet's place in the document. A page new to it is drawn as the one it showed
    // before with what changed drawn again (a keystroke's page: its paragraph's lines).
    void drawSheet(wxGraphicsContext& gc, const Page& page, const fs::path& project,
                   const std::string& hash, double scale, double density, size_t slot = size_t(-1));
    // The sheet's raster at factor device pixels per page pixel (made as drawSheet makes it), or
    // null if too large: to blit with a plain DC (GDI's BitBlt: GDI+ takes ~6 ms a sheet)
    const wxBitmap* sheet(const Page& page, const fs::path& project, const std::string& hash,
                          double factor, size_t slot = size_t(-1));
    const wxBitmap* cachedSheet(const std::string& hash) const;
    bool imageCached(const fs::path& path,int page) const;
    bool loadingFigure();
    bool startFigure(const fs::path& project,const Item& image);
    // only: the indices of the items to draw (all if null)
    void draw(wxGraphicsContext& gc, const Page& page, const fs::path& project,
              const std::vector<size_t>* only = nullptr);
    double advance(const Page& page,const Item& item);
    // Predict an ordinary text edit until TeX supplies the real line breaks.
    bool predict(Page& page,const fs::path& file,int start,std::string_view erased,std::string_view text,wxRect2DDouble& damage);
    static wxRect bandRect(const Page& page,const wxRect2DDouble& damage,double scale);
    wxBitmap predictionBitmap(const Page& page,const wxRect2DDouble& damage,double scale);
    void drawPrediction(wxGraphicsContext& gc,const Page& page,const fs::path& project,const wxRect2DDouble& damage);
    std::pair<double,double> caretEdges(const Page& page,size_t index);
    std::optional<PageHit> hit(const Page& page, double x, double y);
};
