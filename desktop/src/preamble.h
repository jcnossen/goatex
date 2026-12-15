#pragma once
// The preamble format. A preview pass normally spends most of its time on the
// preamble: the document class and packages. After a full pass the app dumps a
// format at \begin{document} (TeX's own \dump, in an -ini run), and later passes
// load it and skip the preamble, until the preamble or a file it read changes.
// The engine saves its source positions in that format too (pdftex0.c,
// gtx_fmt_dump), so a \title's text still leads to the preamble.
//
// Formats are shared: one folder per preamble (its slot), in the user's cache
// (cacheRoot) or shipped beside the app for the bundled starters (prebuilt with
// `goatex-desktop --build-preambles`). Files the preamble read in a project are
// hashed per project, so a slot serves every paper whose preamble and those
// files are the same. A preamble that failed is rejected per project.
#include "project.h"
#include <optional>
#include <string>
#include <vector>

class wxString;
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
// The -ini run's command line (after the engine) that dumps `entryName`'s
// preamble into `out` as <stem>.fmt, in the main file's folder.
std::vector<wxString> dumpArguments(const std::string& entryName, const fs::path& out);
// What a format also depends on: the engine and its base format (their contents,
// not where they are or their times, so a shipped format holds where the app is
// installed), and the main file's name.
std::string stamp(const fs::path& engine, const fs::path& baseFormat, const fs::path& entry);
// Starts working out stamp()'s hashes of the engine and base format on a thread
// (about 0.4 s the first time after an install), while the window is built.
void warm(const fs::path& engine, const fs::path& baseFormat);
// The folder name of this preamble's format.
std::string slot(const std::string& preamble, const std::string& stamp);
// The user's format cache (GOATEX_PREAMBLE_CACHE, else %LOCALAPPDATA%\GOATeX\preamble
// or ~/.cache/goatex/preamble).
fs::path cacheRoot();
// The folder holds a format for this preamble, and the files it read are as they were.
bool ready(const fs::path& dir, const fs::path& root, const std::string& preamble, const std::string& stamp);
// This preamble did not work as a format here: don't build or use it again.
bool rejected(const fs::path& dir, const std::string& preamble, const std::string& stamp);
void reject(const fs::path& dir, const std::string& preamble, const std::string& stamp);
// After a successful -ini -recorder run in dir (job `stem`): note which files it
// read, so ready() can check them. False when it wrote anything besides its
// format, log, recorder file and PDF, or read a file that is gone.
bool record(const fs::path& dir, const fs::path& root, const fs::path& runtime, const std::string& stem,
            const fs::path& entry, const std::string& preamble, const std::string& stamp);
// Moves a recorded build folder to its slot in the cache, in place of an older
// one there (if that is in use, the build goes). Keeps the cache to its newest
// slots.
bool install(const fs::path& built, const fs::path& slotDir);
// A slot just used: kept longest when the cache is trimmed.
void touch(const fs::path& slotDir);
// Forget the format (before building a new one in its place).
void clear(const fs::path& dir);
// Dumps the preambles of the starters (bin/templates/*) and examples
// (bin/examples/*) into bin/preamble/<slot>, as a new paper from them has them.
// For the installer build. Returns how many failed.
int buildShipped(const fs::path& bin);
}
