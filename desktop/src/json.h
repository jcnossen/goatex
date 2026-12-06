#pragma once
#include <cmath>
#include <cstdint>
#include <iomanip>
#include <locale>
#include <map>
#include <sstream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <variant>
#include <vector>

namespace json {

struct Value;
using Array = std::vector<Value>;
using Object = std::map<std::string, Value>;

struct Value {
    using Storage = std::variant<std::nullptr_t, bool, int64_t, double, std::string, Array, Object>;
    Storage data;

    Value() : data(nullptr) {}
    Value(std::nullptr_t) : data(nullptr) {}
    Value(bool v) : data(v) {}
    Value(int v) : data(int64_t(v)) {}
    Value(int64_t v) : data(v) {}
    Value(double v) : data(v) {}
    Value(const char* v) : data(std::string(v)) {}
    Value(std::string v) : data(std::move(v)) {}
    Value(std::string_view v) : data(std::string(v)) {}
    Value(Array v) : data(std::move(v)) {}
    Value(Object v) : data(std::move(v)) {}

    bool isNull() const { return std::holds_alternative<std::nullptr_t>(data); }
    bool isBool() const { return std::holds_alternative<bool>(data); }
    bool isInt() const { return std::holds_alternative<int64_t>(data); }
    bool isDouble() const { return std::holds_alternative<double>(data); }
    bool isNumber() const { return isInt() || isDouble(); }
    bool isString() const { return std::holds_alternative<std::string>(data); }
    bool isArray() const { return std::holds_alternative<Array>(data); }
    bool isObject() const { return std::holds_alternative<Object>(data); }

    bool asBool() const { return std::get<bool>(data); }
    int64_t asInt() const { return std::get<int64_t>(data); }
    double asNumber() const { return isInt() ? double(std::get<int64_t>(data)) : std::get<double>(data); }
    const std::string& asString() const { return std::get<std::string>(data); }
    std::string& asString() { return std::get<std::string>(data); }
    const Array& asArray() const { return std::get<Array>(data); }
    Array& asArray() { return std::get<Array>(data); }
    const Object& asObject() const { return std::get<Object>(data); }
    Object& asObject() { return std::get<Object>(data); }

    const Value* find(const std::string& key) const {
        if (!isObject()) return nullptr;
        const auto& obj = std::get<Object>(data);
        auto it = obj.find(key);
        return it == obj.end() ? nullptr : &it->second;
    }
    const Value& at(const std::string& key) const { return asObject().at(key); }
    Value& at(const std::string& key) { return asObject().at(key); }

    bool operator==(const Value& other) const {
        if (data.index() == other.data.index()) return data == other.data;
        if (isNumber() && other.isNumber()) return asNumber() == other.asNumber();
        return false;
    }
    bool operator!=(const Value& other) const { return !(*this == other); }
};

namespace detail {

inline void appendUtf8(uint32_t cp, std::string& out) {
    if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) cp = 0xfffd;
    if (cp < 0x80) {
        out.push_back(char(cp));
    } else if (cp < 0x800) {
        out.push_back(char(0xc0 | (cp >> 6)));
        out.push_back(char(0x80 | (cp & 0x3f)));
    } else if (cp < 0x10000) {
        out.push_back(char(0xe0 | (cp >> 12)));
        out.push_back(char(0x80 | ((cp >> 6) & 0x3f)));
        out.push_back(char(0x80 | (cp & 0x3f)));
    } else {
        out.push_back(char(0xf0 | (cp >> 18)));
        out.push_back(char(0x80 | ((cp >> 12) & 0x3f)));
        out.push_back(char(0x80 | ((cp >> 6) & 0x3f)));
        out.push_back(char(0x80 | (cp & 0x3f)));
    }
}

struct Parser {
    std::string_view src;
    size_t pos = 0;
    int depth = 0;
    static constexpr int maxDepth = 256;

    [[noreturn]] void fail(const char* msg) const { throw std::runtime_error(msg); }

    void skipWs() {
        while (pos < src.size()) {
            char c = src[pos];
            if (c == ' ' || c == '\t' || c == '\r' || c == '\n') ++pos;
            else break;
        }
    }

    char peek() const { return pos < src.size() ? src[pos] : '\0'; }
    char take() {
        if (pos >= src.size()) fail("Unexpected end of JSON");
        return src[pos++];
    }

    uint16_t parseHex4() {
        if (pos + 4 > src.size()) fail("Invalid unicode escape in JSON");
        uint16_t v = 0;
        for (int i = 0; i < 4; ++i) {
            char c = src[pos++];
            v <<= 4;
            if (c >= '0' && c <= '9') v |= uint16_t(c - '0');
            else if (c >= 'a' && c <= 'f') v |= uint16_t(10 + c - 'a');
            else if (c >= 'A' && c <= 'F') v |= uint16_t(10 + c - 'A');
            else fail("Invalid hex digit in JSON unicode escape");
        }
        return v;
    }

    std::string parseString() {
        if (take() != '"') fail("Expected JSON string");
        std::string out;
        while (pos < src.size()) {
            unsigned char c = static_cast<unsigned char>(src[pos++]);
            if (c == '"') return out;
            if (c < 0x20) fail("Unescaped control character in JSON string");
            if (c != '\\') {
                out.push_back(char(c));
                continue;
            }
            if (pos >= src.size()) fail("Unterminated escape in JSON string");
            char e = src[pos++];
            switch (e) {
            case '"': out.push_back('"'); break;
            case '\\': out.push_back('\\'); break;
            case '/': out.push_back('/'); break;
            case 'b': out.push_back('\b'); break;
            case 'f': out.push_back('\f'); break;
            case 'n': out.push_back('\n'); break;
            case 'r': out.push_back('\r'); break;
            case 't': out.push_back('\t'); break;
            case 'u': {
                uint32_t cp = parseHex4();
                if (cp >= 0xd800 && cp <= 0xdbff) {
                    if (pos + 2 <= src.size() && src[pos] == '\\' && src[pos + 1] == 'u') {
                        size_t save = pos;
                        pos += 2;
                        uint16_t lo = parseHex4();
                        if (lo >= 0xdc00 && lo <= 0xdfff) {
                            cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
                        } else {
                            pos = save;
                            cp = 0xfffd;
                        }
                    } else {
                        cp = 0xfffd;
                    }
                } else if (cp >= 0xdc00 && cp <= 0xdfff) {
                    cp = 0xfffd;
                }
                appendUtf8(cp, out);
                break;
            }
            default: fail("Invalid escape sequence in JSON string");
            }
        }
        fail("Unterminated JSON string");
    }

    Value parseNumber() {
        size_t start = pos;
        if (peek() == '-') ++pos;
        if (pos >= src.size()) fail("Invalid JSON number");
        if (src[pos] == '0') {
            ++pos;
        } else if (src[pos] >= '1' && src[pos] <= '9') {
            while (pos < src.size() && src[pos] >= '0' && src[pos] <= '9') ++pos;
        } else {
            fail("Invalid JSON number");
        }
        bool isFloat = false;
        if (pos < src.size() && src[pos] == '.') {
            isFloat = true;
            ++pos;
            if (pos >= src.size() || src[pos] < '0' || src[pos] > '9') fail("Invalid JSON fraction");
            while (pos < src.size() && src[pos] >= '0' && src[pos] <= '9') ++pos;
        }
        if (pos < src.size() && (src[pos] == 'e' || src[pos] == 'E')) {
            isFloat = true;
            ++pos;
            if (pos < src.size() && (src[pos] == '+' || src[pos] == '-')) ++pos;
            if (pos >= src.size() || src[pos] < '0' || src[pos] > '9') fail("Invalid JSON exponent");
            while (pos < src.size() && src[pos] >= '0' && src[pos] <= '9') ++pos;
        }
        std::string token(src.substr(start, pos - start));
        if (!isFloat) {
            try {
                size_t used = 0;
                long long v = std::stoll(token, &used, 10);
                if (used == token.size()) return Value(int64_t(v));
            } catch (const std::out_of_range&) {
                // Fall through to double for integers outside int64_t range.
            }
        }
        std::istringstream in(token);
        in.imbue(std::locale::classic());
        double d = 0;
        in >> d;
        if (!in || !in.eof() || !std::isfinite(d)) fail("Invalid JSON number");
        return Value(d);
    }

    Value parseValue() {
        skipWs();
        if (pos >= src.size()) fail("Unexpected end of JSON");
        char c = src[pos];
        if (c == '"') return Value(parseString());
        if (c == '{') return parseObject();
        if (c == '[') return parseArray();
        if (c == 't') {
            if (src.substr(pos, 4) != "true") fail("Invalid JSON token");
            pos += 4;
            return Value(true);
        }
        if (c == 'f') {
            if (src.substr(pos, 5) != "false") fail("Invalid JSON token");
            pos += 5;
            return Value(false);
        }
        if (c == 'n') {
            if (src.substr(pos, 4) != "null") fail("Invalid JSON token");
            pos += 4;
            return Value(nullptr);
        }
        if (c == '-' || (c >= '0' && c <= '9')) return parseNumber();
        fail("Unexpected character in JSON");
    }

    Value parseArray() {
        if (++depth > maxDepth) fail("JSON nesting too deep");
        take(); // '['
        Array arr;
        skipWs();
        if (peek() == ']') {
            ++pos;
            --depth;
            return Value(std::move(arr));
        }
        for (;;) {
            arr.push_back(parseValue());
            skipWs();
            char c = take();
            if (c == ']') break;
            if (c != ',') fail("Expected ',' or ']' in JSON array");
        }
        --depth;
        return Value(std::move(arr));
    }

    Value parseObject() {
        if (++depth > maxDepth) fail("JSON nesting too deep");
        take(); // '{'
        Object obj;
        skipWs();
        if (peek() == '}') {
            ++pos;
            --depth;
            return Value(std::move(obj));
        }
        for (;;) {
            skipWs();
            std::string key = parseString();
            skipWs();
            if (take() != ':') fail("Expected ':' in JSON object");
            obj[std::move(key)] = parseValue();
            skipWs();
            char c = take();
            if (c == '}') break;
            if (c != ',') fail("Expected ',' or '}' in JSON object");
        }
        --depth;
        return Value(std::move(obj));
    }
};

inline void writeString(const std::string& s, std::string& out) {
    static constexpr char hex[] = "0123456789abcdef";
    out.push_back('"');
    for (unsigned char c : s) {
        switch (c) {
        case '"': out += "\\\""; break;
        case '\\': out += "\\\\"; break;
        case '\b': out += "\\b"; break;
        case '\f': out += "\\f"; break;
        case '\n': out += "\\n"; break;
        case '\r': out += "\\r"; break;
        case '\t': out += "\\t"; break;
        default:
            if (c < 0x20) {
                out += "\\u00";
                out.push_back(hex[c >> 4]);
                out.push_back(hex[c & 15]);
            } else {
                out.push_back(char(c));
            }
        }
    }
    out.push_back('"');
}

inline void writeValue(const Value& v, std::string& out) {
    if (v.isNull()) {
        out += "null";
    } else if (v.isBool()) {
        out += v.asBool() ? "true" : "false";
    } else if (v.isInt()) {
        out += std::to_string(v.asInt());
    } else if (v.isDouble()) {
        double d = v.asNumber();
        if (!std::isfinite(d)) {
            out += "null";
        } else {
            std::ostringstream ss;
            ss.imbue(std::locale::classic());
            ss << std::setprecision(17) << d;
            out += ss.str();
        }
    } else if (v.isString()) {
        writeString(v.asString(), out);
    } else if (v.isArray()) {
        out.push_back('[');
        const auto& arr = v.asArray();
        for (size_t i = 0; i < arr.size(); ++i) {
            if (i) out.push_back(',');
            writeValue(arr[i], out);
        }
        out.push_back(']');
    } else if (v.isObject()) {
        out.push_back('{');
        bool first = true;
        for (const auto& [k, val] : v.asObject()) {
            if (!first) out.push_back(',');
            first = false;
            writeString(k, out);
            out.push_back(':');
            writeValue(val, out);
        }
        out.push_back('}');
    }
}

} // namespace detail

inline Value parse(std::string_view input) {
    detail::Parser p{input};
    Value v = p.parseValue();
    p.skipWs();
    if (p.pos != p.src.size()) p.fail("Trailing characters after JSON value");
    return v;
}

inline std::string serialize(const Value& v) {
    std::string out;
    detail::writeValue(v, out);
    return out;
}

inline std::string serialize(const Object& obj) {
    return serialize(Value(obj));
}

} // namespace json
