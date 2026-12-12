#pragma once
// The preamble format. A preview pass normally spends most of its time on the
// preamble: the document class and packages. After a full pass the app dumps a
// format at \begin{document} (TeX's own \dump, in an -ini run), and later passes
// load it and skip the preamble, until the preamble or a file it read changes.
// The engine saves its source positions in that format too (pdftex0.c,
// gtx_fmt_dump), so a \title's text still leads to the preamble.
#include "project.h"
#include <optional>
#include <string>

namespace preamble {
// Where \begin{document} starts in the main file, when the text before it can
// be skipped: \documentclass first (only comments and \RequirePackage-like
// lines before it), \begin{document} outside comments, and no \DocumentMetadata.
std::optional<size_t> documentStart(const std::string& text);
// A file name TeX's command line can carry as is.
bool plainName(const std::string& name);
// The TeX line after "&pdflatex" for the -ini run: read the main file, dump at
// \begin{document}, and make \documentclass skip to \begin{document} when the
// format is loaded.
std::string driver(const std::string& entryName);
// What a format also depends on: the engine, its base format, the main file.
std::string stamp(const fs::path& engine, const fs::path& baseFormat, const fs::path& entry);
// The folder holds a format for this preamble, and the files it read are as they were.
bool ready(const fs::path& dir, const fs::path& root, const std::string& preamble, const std::string& stamp);
// This preamble did not work as a format: don't build it again.
bool rejected(const fs::path& dir, const std::string& preamble, const std::string& stamp);
void reject(const fs::path& dir, const std::string& preamble, const std::string& stamp);
// After a successful -ini -recorder run in dir (job `stem`): note which files it
// read, so ready() can check them. False, and rejected, when it wrote anything
// besides its format, log and recorder file, or read a file that is gone.
bool record(const fs::path& dir, const fs::path& root, const fs::path& runtime, const std::string& stem,
            const fs::path& entry, const std::string& preamble, const std::string& stamp);
// Forget the format (before building a new one in its place).
void clear(const fs::path& dir);
}
