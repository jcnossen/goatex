#include "figures.h"
#include "project.h"
#include "references.h"

#include <wx/button.h>
#include <wx/choice.h>
#include <wx/clipbrd.h>
#include <wx/dataobj.h>
#include <wx/dialog.h>
#include <wx/file.h>
#include <wx/mstream.h>
#include <wx/sizer.h>
#include <wx/stattext.h>
#include <wx/stc/stc.h>
#include <wx/textctrl.h>
#include <algorithm>
#include <cctype>
#include <random>
#include <regex>
#include <set>
#include <sstream>
#ifdef __WXMSW__
#include <windows.h>
#include <wincrypt.h>
#elif defined(__linux__)
#include <wx/dynlib.h>
#elif defined(__APPLE__)
#include <CommonCrypto/CommonDigest.h>
#endif

namespace {
using std::string;
using Sources = std::map<fs::path, string>;

string textOf(const wxString& value) { return value.ToStdString(wxConvUTF8); }
wxString native(const string& value) { return wxString::FromUTF8(value); }
string newline(const string& s) { return s.find("\r\n") == string::npos ? "\n" : "\r\n"; }
string trimmed(const string& value) {
    auto start = value.find_first_not_of(" \t\r\n");
    return start == string::npos ? "" : value.substr(start, value.find_last_not_of(" \t\r\n") - start + 1);
}

struct Field {
    size_t command, from, to;
    string value;
};
struct Figure {
    size_t start, end;
    string env;
    std::optional<Field> caption, key;
    bool complex = false;
};

size_t spaces(const string& s, size_t pos) {
    while (pos < s.size() && std::isspace(static_cast<unsigned char>(s[pos]))) ++pos;
    return pos;
}

size_t commandEnd(const string& s, size_t pos) {
    size_t end = pos + 1;
    while (end < s.size() && (std::isalpha(static_cast<unsigned char>(s[end])) || s[end] == '@')) ++end;
    if (end == pos + 1 && end < s.size()) ++end;
    return end;
}

// Keep every position in UTF-8 bytes so edits also work in BOM/CRLF chapters.
std::optional<Field> argument(const string& s, size_t command, size_t pos, char opening = '{') {
    pos = spaces(s, pos);
    if (pos == s.size() || s[pos] != opening) return {};
    const char closing = opening == '{' ? '}' : ']';
    int level = 1;
    for (size_t i = pos + 1; i < s.size(); ++i) {
        if (s[i] == '\\') { ++i; continue; }
        if (s[i] == opening) ++level;
        if (s[i] == closing && --level == 0)
            return Field{command, pos + 1, i, s.substr(pos + 1, i - pos - 1)};
    }
    return {};
}

bool hasComment(const string& s) {
    for (size_t i = 0; i < s.size(); ++i) {
        if (s[i] == '\\') ++i;
        else if (s[i] == '%') return true;
    }
    return false;
}

std::vector<Figure> parseFigures(const string& text) {
    auto s = visibleLatex(text);
    std::vector<Figure> result;
    std::optional<Figure> current;
    std::vector<string> nested;
    int depth = 0;
    for (size_t i = 0; i < s.size();) {
        if (s[i] != '\\') {
            if (current && nested.empty()) {
                if (s[i] == '{') ++depth;
                if (s[i] == '}') --depth;
            }
            ++i;
            continue;
        }
        size_t start = i;
        i = commandEnd(s, i);
        auto name = s.substr(start + 1, i - start - 1);
        if (name == "begin" || name == "end") {
            auto env = argument(s, start, i);
            if (!env) continue;
            i = env->to + 1;
            if (name == "begin") {
                if (current) nested.push_back(env->value);
                else if (env->value == "figure" || env->value == "figure*") {
                    current = Figure{start, 0, env->value, {}, {}};
                    depth = 0;
                }
            } else if (current && !nested.empty()) {
                if (nested.back() != env->value) current->complex = true;
                nested.pop_back();
            } else if (current && current->env == env->value) {
                current->end = start;
                if (depth) current->complex = true;
                result.push_back(*current);
                current.reset();
            }
            continue;
        }
        if (!current || (name != "caption" && name != "label")) continue;
        if (!nested.empty()) {
            if (std::find(nested.begin(), nested.end(), "subfigure") == nested.end()) current->complex = true;
            continue;
        }
        auto& field = name == "caption" ? current->caption : current->key;
        if (auto option = argument(s, start, i, '[')) i = option->to + 1;
        auto value = argument(s, start, i);
        if (depth || field || !value) {
            current->complex = true;
            continue;
        }
        value->value = text.substr(value->from, value->to - value->from);
        if (hasComment(value->value) || value->value.find("\\label") != string::npos ||
            value->value.find("\\end{figure") != string::npos) current->complex = true;
        field = *value;
        i = value->to + 1;
    }
    return result;
}

struct Replacement {
    size_t from, to;
    string value;
};

void replaceFields(string& text, std::vector<Replacement> changes, size_t& caret) {
    std::sort(changes.begin(), changes.end(), [](const Replacement& a, const Replacement& b) {
        return a.from > b.from;
    });
    for (const auto& edit : changes) {
        text.replace(edit.from, edit.to - edit.from, edit.value);
        if (caret >= edit.to) caret = caret - (edit.to - edit.from) + edit.value.size();
        else if (caret > edit.from) caret = edit.from + edit.value.size();
    }
}

// Only exact keys inside reference arguments are eligible. For example
// \cref{fig:x, fig:xy} changes the first key, preserving separators and spaces.
struct References {
    std::vector<Replacement> edits;
    int oldCount = 0, newCount = 0;
};

References references(const string& source, const string& oldKey, const string& newKey) {
    static const std::set<string> ref = {"ref", "eqref", "pageref", "nameref", "autoref", "hyperref",
        "cref", "Cref", "cpageref", "Cpageref", "crefrange", "Crefrange", "cpagerefrange", "Cpagerefrange"};
    References found;
    auto s = visibleLatex(source);
    for (size_t i = 0; (i = s.find('\\', i)) != string::npos;) {
        size_t start = i;
        i = commandEnd(s, i);
        auto name = s.substr(start + 1, i - start - 1);
        if (name == "string") {
            i = spaces(s, i);
            if (i < s.size()) i = s[i] == '\\' ? commandEnd(s, i) : i + 1;
            continue;
        }
        if (name == "detokenize" || name == "nolinkurl" || name == "url") {
            if (auto value = argument(s, start, i)) i = value->to + 1;
            continue;
        }
        if (name == "label") {
            if (auto value = argument(s, start, i)) {
                auto key = trimmed(value->value);
                if (key == oldKey) ++found.oldCount;
                if (key == newKey) ++found.newCount;
                i = value->to + 1;
            }
            continue;
        }
        if (oldKey.empty() || !ref.count(name)) continue;
        if (i < s.size() && s[i] == '*') ++i;
        bool list = name[0] == 'c' || name[0] == 'C';
        const int count = name.find("range") == string::npos ? 1 : 2;
        for (int n = 0; n < count; ++n) {
            auto field = argument(s, start, i, name == "hyperref" ? '[' : '{');
            if (!field || field->value.find_first_of("\\{}%") != string::npos) break;
            i = field->to + 1;
            size_t pos = field->from;
            while (pos < field->to) {
                size_t end = list ? std::min(s.find(',', pos), field->to) : field->to;
                if (trimmed(s.substr(pos, end - pos)) == oldKey) {
                    size_t offset = spaces(s, pos);
                    found.edits.push_back({offset, offset + oldKey.size(), newKey});
                }
                pos = end + 1;
            }
        }
    }
    return found;
}

Sources linkedText(Project& project, const fs::path& file, const string& source) {
    Sources result{{file, source}};
    auto read = [&](const fs::path& path) -> const string& {
        if (auto it = result.find(path); it != result.end()) return it->second;
        auto actual = project.folder / path;
        if (fs::is_symlink(actual) || !within(project.folder, actual))
            throw std::runtime_error("Invalid linked file: " + path.u8string());
        return result.emplace(path, bytes(actual)).first->second;
    };
    for (const auto& path : linkedSources(project.entry, file, project.files, read)) read(path);
    return result;
}

void revise(Sources& docs, const fs::path& file, const Figure& f, const string& caption,
            const string& key, size_t& caret) {
    if (key.empty() || key.find_first_of(" \t\n\r\\{}%#,") != string::npos)
        throw std::runtime_error("Use a label without spaces, backslashes, braces, %, # or commas.");
    auto wrapped = argument("{" + caption + "}", 0, 0);
    if (hasComment(caption) || !wrapped || wrapped->to != caption.size() + 1)
        throw std::runtime_error("Balance the caption braces and escape literal percent signs as \\%.");
    string oldKey = f.key ? trimmed(f.key->value) : "";
    auto& text = docs.at(file);
    const auto nl = newline(text);
    std::vector<Replacement> changes;
    string append;
    if (f.caption) changes.push_back({f.caption->from, f.caption->to, caption});
    else if (f.key) changes.push_back({f.key->command, f.key->command, "\\caption{" + caption + "}" + nl});
    else append = "\\caption{" + caption + "}" + nl;
    if (f.key) changes.push_back({f.key->from, f.key->to, key});
    else append += "\\label{" + key + "}" + nl;
    if (!append.empty()) changes.push_back({f.end, f.end, nl + append});
    if (oldKey != key) {
        auto counts = references(text, oldKey, key);
        if (!oldKey.empty() && counts.oldCount != 1)
            throw std::runtime_error("This label has multiple definitions. Resolve them in Split first.");
        if (counts.newCount) throw std::runtime_error("This label already exists in this file.");
    }
    replaceFields(text, std::move(changes), caret);
    if (oldKey == key) return;
    for (auto& [path, content] : docs) {
        auto refs = references(content, oldKey, key);
        if (path != file && (refs.newCount || (!oldKey.empty() && refs.oldCount)))
            throw std::runtime_error("A linked file already defines one of these labels: " + path.u8string());
        size_t ignored = 0;
        replaceFields(content, std::move(refs.edits), path == file ? caret : ignored);
    }
}
} // namespace

std::map<std::string, std::string> figureCaptions(const std::string& text) {
    std::map<string, string> values;
    for (const auto& figure : parseFigures(text)) {
        if (figure.key && figure.caption) values.emplace(trimmed(figure.key->value), figure.caption->value);
    }
    return values;
}

void FigureEditor::apply(Project& project, const Path& file, wxStyledTextCtrl& source, Sources& queued,
                         History change, int caret) {
    for (auto it = change.after.begin(); it != change.after.end();) {
        if (it->second != change.before.at(it->first)) { ++it; continue; }
        change.before.erase(it->first);
        it = change.after.erase(it);
    }
    if (change.after.empty()) return;
    const auto& content = change.after.at(file);
    if (textOf(source.GetText()) != change.before.at(file))
        throw std::runtime_error("The source changed. Reopen Edit figure to use the latest version.");
    saveSources(project, change.before, change.after, queued);
    source.BeginUndoAction();
    source.SetTargetStart(0);
    source.SetTargetEnd(source.GetTextLength());
    source.ReplaceTarget(native(content));
    source.GotoPos(caret);
    source.EndUndoAction();
    history.erase(std::remove_if(history.begin(), history.end(),
        [](const History& item) { return !item.applied; }), history.end());
    if (change.after.size() > 1) history.push_back(std::move(change));
}

bool FigureEditor::undo(Project& project, const Path& file, wxStyledTextCtrl& source, Sources& queued, bool redo) {
    if (history.empty() || !(redo ? source.CanRedo() : source.CanUndo())) return false;
    const auto current = textOf(source.GetText());
    for (auto it = history.rbegin(); it != history.rend(); ++it) {
        if (it->applied == redo) continue;
        const auto& from = redo ? it->before : it->after;
        const auto& to = redo ? it->after : it->before;
        if (from.find(file) == from.end() || from.at(file) != current) continue;
        if (redo) source.Redo(); else source.Undo();
        // A subsequent manual edit can produce the same text. Match both
        // sides of the actual Scintilla transition before touching other files.
        if (textOf(source.GetText()) != to.at(file)) return true;
        try {
            saveSources(project, from, to, queued);
        } catch (...) {
            if (redo) source.Undo(); else source.Redo();
            throw;
        }
        it->applied = redo;
        return true;
    }
    return false;
}

bool FigureEditor::edit(wxWindow* parent, Project& project, const Path& file, wxStyledTextCtrl& source,
                        Sources& queued) {
    const auto original = textOf(source.GetText());
    const auto figures = parseFigures(original);
    const size_t position = source.GetCurrentPos();
    wxDialog dialog(parent, wxID_ANY, "Edit figure", wxDefaultPosition, wxDefaultSize,
                    wxDEFAULT_DIALOG_STYLE | wxRESIZE_BORDER);
    auto* panel = new wxBoxSizer(wxVERTICAL);
    auto* layout = new wxBoxSizer(wxVERTICAL);
    panel->Add(layout, 1, wxEXPAND | wxALL, dialog.FromDIP(16));
    auto* choices = new wxChoice(&dialog, wxID_ANY);
    choices->SetName("Figure");
    int selected = 0;
    for (size_t i = 0; i < figures.size(); ++i) {
        const auto& f = figures[i];
        auto name = f.caption ? f.caption->value : f.key ? f.key->value : "Untitled figure";
        choices->Append(native(std::to_string(i + 1) + ". " + name).Left(76));
        if (f.start <= position) selected = int(i);
    }
    if (!figures.empty()) choices->SetSelection(selected);
    if (figures.size() > 1) layout->Add(choices, 0, wxEXPAND | wxBOTTOM, 12);
    else choices->Hide();
    auto field = [&](const wxString& name, bool multiline) {
        layout->Add(new wxStaticText(&dialog, wxID_ANY, name), 0, wxBOTTOM, 4);
        auto* input = new wxTextCtrl(&dialog, wxID_ANY, "", wxDefaultPosition,
            dialog.FromDIP(wxSize(410, multiline ? 80 : -1)), multiline ? wxTE_MULTILINE : 0);
        input->SetName(name);
        layout->Add(input, multiline ? 1 : 0, wxEXPAND | wxBOTTOM, 12);
        return input;
    };
    auto* caption = field("Caption", true);
    auto* key = field("Label", false);
    auto* status = new wxStaticText(&dialog, wxID_ANY, "", wxDefaultPosition, dialog.FromDIP(wxSize(410, 44)));
    layout->Add(status, 0, wxEXPAND | wxBOTTOM, 4);
    auto* buttons = new wxStdDialogButtonSizer;
    auto* save = new wxButton(&dialog, wxID_SAVE, "Save");
    auto* cancel = new wxButton(&dialog, wxID_CANCEL, "Cancel");
    buttons->AddButton(save);
    buttons->AddButton(cancel);
    buttons->Realize();
    layout->Add(buttons, 0, wxEXPAND);
    dialog.SetSizerAndFit(panel);
    dialog.SetAffirmativeId(wxID_SAVE);
    save->SetDefault();
    auto message = [&](const wxString& msg) {
        status->SetLabel(msg);
        status->Wrap(dialog.FromDIP(408));
        dialog.Layout();
    };
    auto display = [&] {
        auto* f = figures.empty() ? nullptr : &figures[choices->GetSelection()];
        caption->ChangeValue(f && f->caption ? native(f->caption->value) : wxString());
        key->ChangeValue(f && f->key ? native(f->key->value) : wxString());
        bool editable = f && !f->complex;
        caption->Enable(editable);
        key->Enable(editable);
        save->Enable(editable);
        if (!f) message("This file has no figures.");
        else if (f->complex) message("Edit this figure's nested or nonstandard caption and label in the Split source pane.");
        else message("");
    };
    choices->Bind(wxEVT_CHOICE, [&](wxCommandEvent&) { display(); });
    save->Bind(wxEVT_BUTTON, [&](wxCommandEvent&) {
        try {
            const auto& f = figures.at(choices->GetSelection());
            auto name = trimmed(textOf(key->GetValue()));
            auto value = caption->GetValue();
            value.Replace("\r\n", "\n");
            if (newline(original) == "\r\n") value.Replace("\n", "\r\n");
            History change;
            change.before = linkedText(project, file, original);
            change.after = change.before;
            size_t caret = position;
            revise(change.after, file, f, textOf(value), name, caret);
            apply(project, file, source, queued, std::move(change), int(caret));
            dialog.EndModal(wxID_SAVE);
        } catch (const std::exception& e) {
            message(native(e.what()));
        }
    });
    display();
    if (caption->IsEnabled()) caption->SetFocus();
    else if (choices->IsShown()) choices->SetFocus();
    else cancel->SetFocus();
    return dialog.ShowModal() == wxID_SAVE;
}

namespace {
string digest(const string& data) {
    unsigned char hash[32];
#ifdef __WXMSW__
    HCRYPTPROV provider = 0;
    HCRYPTHASH handle = 0;
    DWORD length = sizeof(hash);
    bool ok = CryptAcquireContextW(&provider, nullptr, nullptr, PROV_RSA_AES, CRYPT_VERIFYCONTEXT)
        && CryptCreateHash(provider, CALG_SHA_256, 0, 0, &handle)
        && CryptHashData(handle, reinterpret_cast<const BYTE*>(data.data()), DWORD(data.size()), 0)
        && CryptGetHashParam(handle, HP_HASHVAL, hash, &length, 0);
    if (handle) CryptDestroyHash(handle);
    if (provider) CryptReleaseContext(provider, 0);
    if (!ok) throw std::runtime_error("Cannot compute the pasted image checksum.");
#elif defined(__linux__)
    wxDynamicLibrary crypto("libcrypto.so.3", wxDL_VERBATIM | wxDL_QUIET);
    using Sha256 = unsigned char* (*)(const unsigned char*, size_t, unsigned char*);
    auto hashBytes = crypto.IsLoaded() ? reinterpret_cast<Sha256>(crypto.GetSymbol("SHA256")) : nullptr;
    if (!hashBytes || !hashBytes(reinterpret_cast<const unsigned char*>(data.data()), data.size(), hash))
        throw std::runtime_error("Image paste requires OpenSSL 3 (libcrypto.so.3).");
#else
    CC_SHA256(data.data(), CC_LONG(data.size()), hash);
#endif
    const char* digits = "0123456789abcdef";
    string result;
    for (auto byte : hash) {
        result += digits[byte >> 4];
        result += digits[byte & 15];
    }
    return result;
}

// Never truncate an existing image. Repeated pastes reuse the same file.
bool writeImage(const fs::path& root, const fs::path& relative, const string& png) {
    const auto path = root / relative;
    if (!within(root, path) || fs::is_symlink(path) || fs::is_symlink(path.parent_path()))
        throw std::runtime_error("Choose a regular figures folder inside the project.");
    fs::create_directories(path.parent_path());
    if (fs::exists(path)) {
        if (bytes(path) != png) throw std::runtime_error("A different image already has that name.");
        return false;
    }
    wxFile out;
    if (!out.Create(label(path), false)) throw std::runtime_error("Could not create the pasted image.");
    const auto count = out.Write(png.data(), png.size());
    if (!out.Close() || count != png.size()) {
        std::error_code error;
        fs::remove(path, error);
        throw std::runtime_error("Could not write the entire pasted image.");
    }
    return true;
}

size_t packagePosition(const string& source, bool main, size_t a, size_t b) {
    const auto s = visibleLatex(source);
    static const std::regex begin(R"(\\begin\s*\{document\})"), end(R"(\\end\s*\{document\})");
    static const std::regex graphics(R"(\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\]\s*)?\{([^}]+)\})");
    std::smatch body, finish;
    if (!std::regex_search(s, body, begin))
        throw std::runtime_error("Open the main LaTeX document before pasting a figure.");
    if (main && (a < size_t(body.position() + body.length()) ||
                 (std::regex_search(s, finish, end) && b > size_t(finish.position()))))
        throw std::runtime_error("Place the cursor in the document body to paste a figure.");
    auto prefix = body.prefix().str();
    for (std::sregex_iterator it(prefix.begin(), prefix.end(), graphics), last; it != last; ++it) {
        std::istringstream packages((*it)[1].str());
        string name;
        while (std::getline(packages, name, ',')) if (trimmed(name) == "graphicx") return string::npos;
    }
    return size_t(body.position());
}
} // namespace

bool FigureEditor::paste(Project& project, const Path& file, wxStyledTextCtrl& source, Sources& queued) {
    wxBitmapDataObject bitmap;
    {
        wxClipboardLocker lock;
        if (!lock || !wxTheClipboard->IsSupported(wxDF_BITMAP)) return false;
        if (!wxTheClipboard->GetData(bitmap) || !bitmap.GetBitmap().IsOk())
            throw std::runtime_error("The clipboard image could not be read.");
    }
    if (!isTex(file) || project.entry.empty())
        throw std::runtime_error("Paste the image in a LaTeX document.");
    History change;
    change.before[file] = textOf(source.GetText());
    if (file != project.entry) change.before[project.entry] = bytes(project.folder / project.entry);
    const size_t a = source.GetSelectionStart(), b = source.GetSelectionEnd();
    auto pkg = packagePosition(change.before.at(project.entry), file == project.entry, a, b);
    wxMemoryOutputStream out;
    if (!bitmap.GetBitmap().ConvertToImage().SaveFile(out, wxBITMAP_TYPE_PNG))
        throw std::runtime_error("Could not convert the pasted image to a PNG.");
    if (out.GetSize() > 10 * 1024 * 1024) throw std::runtime_error("Pasted images can be up to 10 MiB.");
    string png(out.GetSize(), '\0');
    out.CopyTo(png.data(), png.size());
    auto name = "figures/pasted-" + digest(png) + ".png";
    auto path = project.entry.parent_path() / name;
    auto nl = newline(change.before.at(file));
    std::random_device random;
    std::ostringstream key;
    key << "fig:pasted-" << std::hex << random() << random();
    auto figure = nl + nl + "\\begin{figure}[htbp]" + nl + "\\centering" + nl +
        "\\includegraphics[width=0.8\\linewidth]{" + name + "}" + nl + "\\caption{Caption}" + nl +
        "\\label{" + key.str() + "}" + nl + "\\end{figure}" + nl + nl;
    change.after = change.before;
    change.after.at(file).replace(a, b - a, figure);
    size_t caret = a + figure.size();
    if (pkg != string::npos) {
        auto& main = change.after.at(project.entry);
        string package = "\\usepackage{graphicx}" + newline(main);
        main.insert(pkg, package);
        if (file == project.entry) caret += package.size();
    }
    bool created = writeImage(project.folder, path, png);
    try {
        writeImage(project.mirror, path, png);
        apply(project, file, source, queued, std::move(change), int(caret));
    } catch (...) {
        if (created) {
            auto actual = project.folder / path;
            if (fs::is_regular_file(actual) && !fs::is_symlink(actual) && bytes(actual) == png) fs::remove(actual);
        }
        throw;
    }
    auto where = std::lower_bound(project.files.begin(), project.files.end(), path);
    if (where == project.files.end() || *where != path) project.files.insert(where, path);
    return true;
}
