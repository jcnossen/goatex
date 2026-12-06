#pragma once
#include <string>
#include <vector>
#include <utility>
#include <map>

// UTF-8 byte ranges, matching both Scintilla and the native engine.
// The editable body excludes a formula's delimiters; a generated field is edited whole.
struct Element {
    int start, body, endBody, end;
    bool closed=true;
};
using BodyBounds = std::pair<int,int>;
std::vector<Element> findElements(const std::string& text,BodyBounds* bounds=nullptr);
const Element* elementAt(const std::vector<Element>& elements, int offset);
std::map<int,int> encodedLetters(const std::string& text);
void normalizeLetter(const std::map<int,int>& letters,int& offset,int& length);
