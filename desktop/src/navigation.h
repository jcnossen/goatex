#pragma once
// Finding the places that the page and the source share: a figure's LaTeX from its drawn image,
// a figure's box on the pages from its LaTeX, and a figure cropped out of its page as an image.
#include "page.h"
#include <wx/image.h>
#include <optional>
#include <string>
#include <vector>

// "figs/plot.PDF" and "./figs/plot" name the same figure.
std::string figurePathKey(const std::string& path);

// A UTF-8 byte range of the source.
struct SourceRange { int start=0, end=0; };

// The occurrence-th \includegraphics of the image path in text: the whole figure environment
// when the command is in one, else the command itself.
std::optional<SourceRange> figureInText(const std::string& text, const std::string& imagePath, int occurrence);
// The image path of the \includegraphics at offset, or of the one in the figure environment
// around offset.
std::optional<std::string> figureAtOffset(const std::string& text, int offset);

// A box on page `page`, in page units (as Item coordinates).
struct PageBox { size_t page=0; double x0=0, y0=0, x1=0, y1=0; };
// The drawn box of an image item, through its transform.
PageBox imageBox(const Page& page, size_t index, size_t pageIndex);

// Which figure to capture: by its image path(s), its caption text, or its order in the document.
struct FigureQuery {
    std::vector<std::string> paths;
    std::string caption;
    int index=0;   // 1-based among all drawn images, 0 for none
    int page=0;    // 1-based: look on this page only, 0 for all
};
// The figure's image(s) and caption on the pages, with a small margin.
std::optional<PageBox> findFigure(const std::vector<Page>& pages, Painter& painter, const FigureQuery& query);
// The region of a page drawn as an image `width` pixels wide, on white.
wxImage renderRegion(Painter& painter, const Page& page, const fs::path& project, const PageBox& box, int width);
