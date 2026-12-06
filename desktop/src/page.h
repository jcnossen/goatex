#pragma once
#include <wx/graphics.h>
#include <wx/affinematrix2d.h>
#include <wx/image.h>
#include <filesystem>
#include <map>
#include <memory>
#include <optional>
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
};
struct Font {
    fs::path file, encoding;
    double size{}, slant{}, extend{1};
    mutable std::map<int,double> widths;
};
struct Page {
    double width{}, height{};
    std::map<int, Font> fonts;
    std::vector<Item> items;
    std::map<size_t, wxAffineMatrix2D> imageTransforms;
    static Page load(const fs::path& state, const std::string& manifestLine);
};
class Painter {
    struct Impl;
    std::unique_ptr<Impl> impl;
public:
    Painter();
    ~Painter();
    void drawSheet(wxGraphicsContext& gc, const Page& page, const fs::path& project,
                   const std::string& hash, double scale, double density);
    void draw(wxGraphicsContext& gc, const Page& page, const fs::path& project);
    double advance(const Page& page,const Item& item);
    std::optional<PageHit> hit(const Page& page, double x, double y);
};
