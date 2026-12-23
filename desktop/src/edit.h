#pragma once
#include <optional>
#include <string>
#include <utility>

// Source edits use UTF-8 byte offsets. The caret is in the resulting document.
struct Edit {
    int a, b;
    std::string insert;
    int caret;
};
std::pair<int, int> sourceParagraph(const std::string &text, int offset);
std::optional<Edit> pageEnter(const std::string &text, int offset, bool shift);
std::optional<Edit> pageDelete(const std::string &text, int offset, int direction);
std::optional<Edit> pageReplace(const std::string &text, int a, int b, const std::string &insert);

std::string pageCopy(const std::string &text, int a, int b);
std::optional<Edit> pagePaste(const std::string &text, int a, int b, const std::string &clipboard);
std::optional<Edit> pageCut(const std::string &text, int a, int b);

std::string generatedLabel(const std::string &text, int offset);
std::optional<Edit> pageTyped(const std::string &text, int a, int b, const std::string &value);
Edit pageCommand(const std::string &text, int offset, const std::string &name, char kind, char then);
std::optional<Edit> pageEnvironment(const std::string &text, int a, int b, const std::string &name, char kind,
                                    const std::string &args);
bool canTypeCommand(const std::string &text, int offset);

bool canTypeDollar(const std::string &text, int a, int b);
