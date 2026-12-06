#pragma once

#include <filesystem>
#include <functional>
#include <map>
#include <optional>
#include <set>
#include <string>
#include <vector>

class wxListBox;
class wxTextCtrl;

// Mask non-executable TeX without moving any source byte offsets.
std::string visibleLatex(const std::string& source);
using ReadSource = std::function<std::string(const std::filesystem::path&)>;
using BibFields = std::map<std::string, std::string>;
BibFields bibFields(const std::string& body);
std::string authorYear(const BibFields& fields);
std::vector<std::filesystem::path> linkedSources(const std::filesystem::path& main,
    const std::filesystem::path& active, const std::vector<std::filesystem::path>& files,
    const ReadSource& read);

struct ReferenceEntry {
    std::string key, kind, number, description, alias;
    std::string display() const;
};

std::vector<ReferenceEntry> documentReferences(const std::filesystem::path& main,
    const std::filesystem::path& active, const std::vector<std::filesystem::path>& files,
    const ReadSource& read, const std::string& aux, bool citations);

// All positions are UTF-8 byte offsets within the command, including its first backslash.
struct ReferenceSlot {
    std::string command, prefix, keys, token;
    size_t start = 0, end = 0;
    bool citation = false;
    std::string complete(const std::string& key, bool append = false) const;
    std::set<std::string> used(bool append) const;
};
std::optional<ReferenceSlot> referenceSlot(const std::string& value, size_t caret);
std::vector<size_t> matchingReferences(const std::vector<ReferenceEntry>& entries,
    const ReferenceSlot& slot, const std::string& query, bool append);

struct ReferencePicker {
    wxTextCtrl* search = nullptr;
    wxListBox* sourceList = nullptr;
    std::vector<ReferenceEntry> entries;
    std::vector<size_t> matches;
    std::set<std::string> original;
    bool reopened = false, edited = false, navigating = false;
    int sourceStart = -1, sourceEnd = -1;
    std::string sourceCommand;
};
