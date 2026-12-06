// Test-only adapter. Input is a stream of reset / key / replace records.
// Hex encoding keeps source bytes, tabs, LF and CRLF intact on every platform.
#include "edit.h"
#include <algorithm>
#include <iostream>
#include <sstream>
#include <stdexcept>

namespace {
std::string fromHex(const std::string& value) {
    if (value == "-") return {};
    if (value.size() % 2) throw std::invalid_argument("odd hex payload");
    std::string out;
    for (size_t i = 0; i < value.size(); i += 2)
        out.push_back(static_cast<char>(std::stoi(value.substr(i, 2), nullptr, 16)));
    return out;
}

std::string toHex(const std::string& value) {
    if (value.empty()) return "-";
    constexpr char digits[] = "0123456789abcdef";
    std::string out;
    for (const unsigned char c : value) {
        out.push_back(digits[c >> 4]);
        out.push_back(digits[c & 15]);
    }
    return out;
}

void checkPosition(const std::string& text, int pos) {
    if (pos < 0 || static_cast<size_t>(pos) > text.size() ||
        (static_cast<size_t>(pos) < text.size() &&
         (static_cast<unsigned char>(text[pos]) & 0xc0) == 0x80))
        throw std::runtime_error("native edit position is outside a UTF-8 character boundary");
}
}

int main() {
    std::string text, line, clipboard;
    int caret = 0;
    bool invalid = false;
    while (std::getline(std::cin, line)) {
        std::istringstream input(line);
        std::string op, payload;
        input >> op;
        try {
            if (op == "reset") {
                if (!(input >> caret >> payload)) throw std::runtime_error("invalid reset");
                text = fromHex(payload);
                clipboard.clear();
                checkPosition(text, caret);
                invalid = false;
                continue;
            }
            if (invalid) throw std::runtime_error("previous native transaction failed");
            std::optional<Edit> result;
            if (op == "enter" || op == "shift-enter")
                result = pageEnter(text, caret, op == "shift-enter");
            else if (op == "backspace" || op == "delete")
                result = pageDelete(text, caret, op == "backspace" ? -1 : 1);
            else if (op == "command") {
                std::string name;
                int kind, following;
                if (!(input >> name >> kind >> following)) throw std::runtime_error("invalid command");
                result = pageCommand(text,caret,fromHex(name),static_cast<char>(kind),static_cast<char>(following));
            }
            else if (op == "replace" || op == "type" || op == "copy" || op == "cut" || op == "paste" || op == "paste-copy") {
                int anchor;
                if (!(input >> anchor)) throw std::runtime_error("missing selection anchor");
                checkPosition(text, anchor);
                const int a = std::min(anchor, caret), b = std::max(anchor, caret);
                if (op == "copy" || op == "cut") {
                    clipboard = pageCopy(text,a,b);
                    if (op == "cut") result = pageCut(text,a,b);
                }
                else {
                    if (op != "paste-copy" && !(input >> payload)) throw std::runtime_error("missing text payload");
                    if (op == "replace") result = pageReplace(text,a,b,fromHex(payload));
                    else if (op == "type") result = pageTyped(text,a,b,fromHex(payload));
                    else result = pagePaste(text,a,b,op == "paste-copy" ? clipboard : fromHex(payload));
                }
            } else throw std::runtime_error("invalid action: " + op);
            if (result) {
                checkPosition(text, result->a);
                checkPosition(text, result->b);
                if (result->b < result->a) throw std::runtime_error("reversed edit range");
                text.replace(result->a, result->b - result->a, result->insert);
                caret = result->caret;
                checkPosition(text, caret);
            }
            std::cout << (result ? "applied" : "protected") << ' ' << caret << ' ' << toHex(text);
            if (op == "copy" || op == "cut") std::cout << ' ' << toHex(clipboard);
            std::cout << '\n';
        } catch (const std::exception& e) {
            invalid = true;
            std::cout << "ERROR " << e.what() << '\n';
        }
    }
}
