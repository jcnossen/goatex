#include "import.h"
#include "project.h"
#include "references.h"
#include <wx/wx.h>
#include <wx/file.h>
#include <wx/filename.h>
#include <wx/process.h>
#include <wx/notebook.h>
#include <wx/stc/stc.h>
#include "json.h"
#include <algorithm>
#include <fstream>
#include <memory>
#include <regex>
#include <sstream>

namespace {
using std::string;
using Sources = std::map<fs::path,string>;
using Json = json::Value;
using std::runtime_error;

wxString native(const string& value) { return wxString::FromUTF8(value); }
string text(const wxString& value) { return value.ToStdString(wxConvUTF8); }
string trimmed(const string& s) { return text(native(s).Trim().Trim(false)); }
string lower(const string& s) { return text(native(s).Lower()); }
string newLine(const string& value) { return value.find("\r\n") == value.npos ? "\n" : "\r\n"; }
string lineEndings(const string& value, const string& eol) {
    wxString result=native(value);
    result.Replace("\r\n","\n");
    if (eol=="\r\n") result.Replace("\n","\r\n");
    return text(result);
}

string literal(const string& value) {
    string result;
    for (char ch : value) {
        switch (ch) {
        case '\\': result+="\\textbackslash{}"; break;
        case '~': result+="\\textasciitilde{}"; break;
        case '^': result+="\\textasciicircum{}"; break;
        default:
            if (string("%&#_{}$").find(ch)!=string::npos) result+='\\';
            result+=ch;
        }
    }
    return result;
}

const std::regex keyPattern("[a-zA-Z0-9][a-zA-Z0-9_.:+/-]*");
const std::regex header(R"(@([A-Za-z]+)\s*([({])\s*([a-zA-Z0-9][a-zA-Z0-9_.:+/-]*)\s*,)");

struct Record {
    string key, raw, doi, formatted;
    bool automatic=false;

    void rename(const string& name) {
        std::smatch m;
        if (!std::regex_search(raw,m,header)) throw runtime_error("Check the BibTeX entry.");
        raw.replace(m.position(3),m.length(3),name);
        key=name;
    }
    void unique(const std::set<string>& used) {
        if (!used.count(lower(key))) return;
        if (!automatic) throw runtime_error("The citation key "+key+" is already in use.");
        for (unsigned i=1;;++i) {
            string suffix;
            for (auto n=i;n;n/=26) { --n; suffix=char('a'+n%26)+suffix; }
            if (!used.count(lower(key+suffix))) { rename(key+suffix); return; }
        }
    }
};

Record parseRecord(const string& raw,bool suggest=false) {
    Record record;
    record.raw=trimmed(raw);
    std::smatch m;
    if (!std::regex_search(record.raw,m,header) || m.position()!=0 ||
        std::regex_match(lower(m[1]),std::regex("comment|string|preamble")))
        throw runtime_error("Enter one BibTeX entry with a citation key.");
    record.key=m[3];
    char end=m[2]=="{" ? '}' : ')';
    int depth=0;
    bool quoted=false;
    size_t pos=m.length();
    for (;pos<record.raw.size();++pos) {
        char ch=record.raw[pos];
        if (ch=='\\') {++pos;continue;}
        if (!depth && ch=='"') quoted=!quoted;
        if (!depth && !quoted && ch==end) break;
        if (ch=='{') ++depth;
        if (ch=='}' && --depth<0) break;
    }
    auto fields=bibFields(record.raw.substr(m.length()));
    if (depth || quoted || pos+1!=record.raw.size() || fields.empty())
        throw runtime_error("Check the BibTeX fields and closing bracket. Add one entry at a time.");
    record.doi=lower(fields["doi"]);
    if (!fields["title"].empty()) {
        for (auto name : {"author","title","journal","publisher","howpublished","year"}) {
            if (!fields[name].empty()) record.formatted+=fields[name]+". ";
        }
        record.formatted=trimmed(record.formatted);
    }
    if (suggest) record.rename(authorYear(fields));
    return record;
}

Record manual(BibFields fields) {
    if (fields["title"].empty()) throw runtime_error("Enter a title.");
    auto key=fields["key"];
    if (key.empty()) key=authorYear(fields);
    if (!std::regex_match(key,keyPattern)) throw runtime_error("Use a citation key such as smith2024.");
    Record record{key,"@misc{"+key,{}, {},fields["key"].empty()};
    for (auto name : {"title","author","year","howpublished"}) {
        if (!fields[name].empty()) record.raw+=",\n  "+string(name)+" = {"+literal(fields[name])+"}";
    }
    record.raw+="\n}";
    for (auto name : {"author","title","howpublished","year"}) {
        if (!fields[name].empty()) record.formatted+=literal(fields[name])+". ";
    }
    record.formatted=trimmed(record.formatted);
    return record;
}

string appendRecord(const string& original, Record& record) {
    static const std::regex entries(R"((?:^|\n)[ \t]*@([A-Za-z]+)\s*[{(]\s*([^,\s]+)\s*,)");
    std::set<string> used;
    for (std::sregex_iterator it(original.begin(),original.end(),entries),end;it!=end;) {
        auto entry=*it++;
        auto key=entry[2].str();
        used.insert(lower(key));
        if (!std::regex_match(key,keyPattern)) continue;
        auto content=trimmed(original.substr(entry.position(),it==end ? string::npos : it->position()-entry.position()));
        auto current=record;
        current.rename(key);
        auto fields=bibFields(content.substr(content.find(',')+1));
        if ((!record.doi.empty() && record.doi==lower(fields["doi"])) ||
            ((record.automatic||key==record.key) && lineEndings(current.raw,"\n")==lineEndings(content,"\n"))) {
            record.rename(key);
            return original;
        }
    }
    record.unique(used);
    auto eol=newLine(original);
    string next=original;
    if (!next.empty() && next.back()!='\n') next+=eol;
    if (!trimmed(original).empty()) next+=eol;
    return next+lineEndings(record.raw,eol)+eol;
}

fs::path bibliographyPath(const Project& project,string name) {
    name=trimmed(name);
    auto path=fs::u8path(name);
    if (name.empty() || name.find_first_of("\\{}:#%")!=name.npos || path.has_root_path())
        throw runtime_error("Use a project-relative bibliography path.");
    if (label(path.extension()).Lower()!=".bib") path+=".bib";
    path=(project.entry.parent_path()/path).lexically_normal();
    auto target=project.folder/path;
    if (!within(project.folder,target)||fs::is_symlink(target)||!fs::is_directory(target.parent_path()))
        throw runtime_error("Select a bibliography in an existing project folder.");
    return path;
}

// Keep the open file's Scintilla edit in a single undo action. The frame's
// regular save path picks up the new baseline after the transaction.
void saveReference(Project& project,const fs::path& file,wxStyledTextCtrl& source,Sources& queued,
                   const string& original,int offset,Record record,bool cite) {
    if (text(source.GetText())!=original || bytes(project.folder/file)!=original)
        throw runtime_error("The document changed. Reopen Add reference to use the current text.");
    Sources before,after;
    fs::path created;
    string newData;
    auto next=original;
    if (label(file.extension()).Lower()==".bib") {
        next=appendRecord(original,record);
        offset=int(next.size());
    } else {
        auto main=project.entry;
        if (main.empty()) throw runtime_error("Open a LaTeX document or bibliography first.");
        auto root=main==file?original:bytes(project.folder/main);
        auto tex=visibleLatex(root);
        static const std::regex end(R"(\\end\s*\{document\})");
        static const std::regex inlineBib(R"(\\end\s*\{thebibliography\})");
        static const std::regex bib(R"(\\bibliography\s*\{([^}]+)\})");
        static const std::regex resource(R"(\\addbibresource\s*(?:\[[^\]]*\]\s*)?\{([^}]+)\})");
        static const std::regex item(R"(\\bibitem(?:\[[^\]]*\])?\s*\{([^}]+)\})");
        static const std::regex style(R"(\\bibliographystyle\s*\{)");
        static const std::regex beamer(R"(\\documentclass(?:\[[^\]]*\])?\s*\{beamer\})");
        std::smatch finish,inlineEnd,library,linked;
        if (!std::regex_search(tex,finish,end)) throw runtime_error("Open the main document to set up a bibliography.");
        bool inPlace=std::regex_search(tex,inlineEnd,inlineBib);
        bool hasBib=std::regex_search(tex,library,bib);
        bool biblatex=std::regex_search(tex,linked,resource);
        size_t pos=hasBib?library.position():finish.position();
        string block;
        if (inPlace && !hasBib && !biblatex) {
            if (record.formatted.empty()) throw runtime_error("Enter the title and author for this inline bibliography.");
            std::set<string> used;
            for (std::sregex_iterator it(tex.begin(),tex.end(),item),last;it!=last;++it)
                used.insert(lower((*it)[1]));
            record.unique(used);
            pos=inlineEnd.position();
            block="\\bibitem{"+record.key+"} "+record.formatted+"\n";
        } else {
            string name=biblatex?linked[1].str():hasBib?library[1].str():"references";
            auto path=bibliographyPath(project,name.substr(0,name.find(',')));
            if (fs::exists(project.folder/path)) {
                auto content=bytes(project.folder/path);
                auto changed=appendRecord(content,record);
                if (changed!=content) {before[path]=content;after[path]=changed;}
            } else {
                created=path;
                newData=appendRecord("",record);
            }
            if (!hasBib && !biblatex) {
                if (!std::regex_search(tex,style)) block+="\\bibliographystyle{plain}\n";
                block+="\\bibliography{references}\n";
                if (std::regex_search(tex,beamer))
                    block="\\begin{frame}[allowframebreaks]{References}\n"+block+"\\end{frame}\n";
            } else if (biblatex && tex.find("\\printbibliography")==string::npos) block+="\\printbibliography\n";
            string include="\\nocite{"+record.key+"}";
            if (!cite && tex.find(include)==string::npos) block=include+"\n"+block;
        }
        if (!block.empty()) {
            auto insertion=lineEndings("\n"+block,newLine(root));
            if (file==main) {
                next.insert(pos,insertion);
                if (size_t(offset)>pos) offset+=int(insertion.size());
            } else {
                before[main]=root;
                after[main]=root.insert(pos,insertion);
            }
        }
        if (cite) {
            auto command="\\cite{"+record.key+"}";
            next.insert(offset,command);
            offset+=int(command.size());
        }
    }
    if (next!=original) {before[file]=original;after[file]=next;}
    if (!created.empty()) {
        auto path=project.folder/created;
        wxFile output;
        wxLogNull quiet;
        if (!output.Create(label(path),false)) throw runtime_error("Could not create "+created.u8string());
        if (output.Write(newData.data(),newData.size())!=newData.size() || !output.Close()) {
            output.Close();
            fs::remove(path);
            throw runtime_error("Could not write "+created.u8string());
        }
    }
    try {
        saveSources(project,before,after,queued);
    } catch (...) {
        if (!created.empty() && bytes(project.folder/created)==newData) fs::remove(project.folder/created);
        throw;
    }
    if (!created.empty()) {
        queued[created]=newData;
        project.files.push_back(created);
        std::sort(project.files.begin(),project.files.end());
    }
    if (next!=original) {
        source.BeginUndoAction();
        source.SetTargetStart(0);source.SetTargetEnd(source.GetTextLength());
        source.ReplaceTarget(native(next));source.GotoPos(offset);
        source.EndUndoAction();
    }
}

string encode(const string& s) {
    constexpr char digits[]="0123456789ABCDEF";
    string result;
    for (unsigned char c:s) {
        if (std::isalnum(c)||c=='-'||c=='_'||c=='.'||c=='~') result+=c;
        else {result+='%';result+=digits[c>>4];result+=digits[c&15];}
    }
    return result;
}

// The response file avoids a full pipe blocking the UI. A request may finish
// independently after its dialog closes.
class Lookup : public wxProcess {
    fs::path path;
public:
    std::function<void(const string&)> done;
    Lookup():wxProcess(static_cast<wxEvtHandler*>(nullptr)) {
        path=pathOf(wxFileName::CreateTempFileName("goatex-ref-"));
        if (path.empty()) throw runtime_error("Could not create a temporary response file.");
    }
    ~Lookup() override {
        std::error_code ec;
        fs::remove(path,ec);
    }
    void begin(const string& url) {
#ifdef __WXMSW__
        wxString curl=wxString(wxGetenv("SystemRoot"))+"\\System32\\curl.exe";
#else
        wxString curl="curl";
#endif
        wxString args[]={curl,"--disable","--silent","--fail","--proto","=https","--max-time","15",
            "--max-filesize","2097152","--output",label(path),"--url",native(url)};
        std::vector<const wchar_t*> argv;
        for (auto& arg:args) argv.push_back(arg.wc_str());
        argv.push_back(nullptr);
        if (wxExecute(argv.data(),wxEXEC_ASYNC|wxEXEC_HIDE_CONSOLE,this)<=0)
            throw runtime_error("Install curl to look up papers, or paste a BibTeX entry.");
    }
    void OnTerminate(int,int status) override {
        std::unique_ptr<Lookup> self(this);
        if (!done) return;
        string data;
        if (!status) {
            std::ifstream file(path,std::ios::binary);
            data.assign(std::istreambuf_iterator<char>(file),{});
        }
        done(data);
    }
};

string scalarText(const Json& value) {
    if (value.isString()) return value.asString();
    if (value.isInt()) return std::to_string(value.asInt());
    if (value.isDouble()) return std::to_string(static_cast<long long>(value.asNumber()));
    return {};
}
string fieldText(const Json& item,const string& key) {
    const auto* v=item.find(key);
    return v?scalarText(*v):string{};
}
string firstItem(const Json& item,const string& path) {
    const auto* child=item.find(path);
    return child&&child->isArray()&&!child->asArray().empty()?scalarText(child->asArray().front()):"";
}

class ReferenceDialog : public wxDialog {
    wxNotebook* tabs;
    wxTextCtrl *query,*record;
    std::map<string,wxTextCtrl*> fields;
    wxButton *save,*find;
    wxCheckBox* cite;
    wxStaticText* status;
    wxListBox* results;
    std::vector<string> dois;
    string suggested;
    Lookup* request=nullptr;

    void cancelLookup() {
        if (request) {
            request->done={};
            request=nullptr;
        }
        find->Enable();
    }
    void showPage(){
        cancelLookup();
        status->SetLabel("");
        bool search=tabs->GetSelection()==0;
        save->Show(!search);
        if (search) {find->SetDefault();query->SetFocus();}
        else {save->SetDefault();(tabs->GetSelection()==1?record:fields.at("title"))->SetFocus();}
        Layout();
    }
    void showResults(const string& data) {
        Json response=json::parse(data);
        static const std::regex markup("<[^>]*>");
        const auto* message=response.find("message");
        const auto* items=message?message->find("items"):nullptr;
        if (!items||!items->isArray()) throw runtime_error("Unexpected Crossref response.");
        for (const auto& entry:items->asArray()) {
            auto doi=fieldText(entry,"DOI");
            string title=std::regex_replace(firstItem(entry,"title"),markup,"");
            if (doi.empty()||title.empty()) continue;
            string details;
            if (const auto* authors=entry.find("author");authors&&authors->isArray()) {
                for (const auto& person:authors->asArray()) {
                    string name=fieldText(person,"family");
                    if (name.empty()) name=fieldText(person,"name");
                    if (!name.empty()) details+=(details.empty()?"":", ")+name;
                    if (std::count(details.begin(),details.end(),',')>=2) break;
                }
            }
            if (const auto* issued=entry.find("issued")) {
                if (const auto* year=issued->find("date-parts");year&&year->isArray()&&!year->asArray().empty()) {
                    const auto& date=year->asArray().front();
                    if (date.isArray()&&!date.asArray().empty()) {
                        auto y=scalarText(date.asArray().front());
                        if (!y.empty()) details+=" "+y;
                    }
                }
            }
            if (!details.empty()) details+="  ·  ";
            results->Append(native(details+title+"  ·  "+doi));
            dois.push_back(doi);
        }
        status->SetLabel(dois.empty()?"No matches. Try a DOI or paste BibTeX.":"Choose a paper to review its BibTeX.");
    }
    void lookup(string term,bool doi){
        cancelLookup();dois.clear();results->Clear();
        if (term.empty()) {query->SetFocus();return;}
        string url="https://api.crossref.org/works";
        if (doi) url+="/"+encode(term)+"/transform/application/x-bibtex";
        else url+="?query.bibliographic="+encode(term)+"&rows=6&select=DOI,title,author,issued,container-title";
        try {
            auto operation=std::make_unique<Lookup>();
            operation->done=[this,doi](const string& data){
                request=nullptr;
                find->Enable();
                try {
                    if (data.empty()) throw runtime_error("Could not retrieve the record. Check the query or paste BibTeX.");
                    if (doi) {
                        auto paper=parseRecord(data,true);
                        suggested=paper.key;
                        record->ChangeValue(native(paper.raw));
                        tabs->SetSelection(1);
                    } else showResults(data);
                } catch (const std::exception& error) {
                    status->SetLabel(native(error.what()));
                }
            };
            operation->begin(url);
            request=operation.release();
            status->SetLabel(doi?"Getting BibTeX...":"Searching Crossref...");
            find->Disable();
        } catch (const std::exception& error) { status->SetLabel(native(error.what())); }
    }
    void search(){
        static const std::regex prefix(R"(^(?:https?://(?:dx\.)?doi\.org/|doi:\s*))",std::regex::icase);
        static const std::regex pattern(R"(^10\.\d{4,9}/\S+$)");
        auto term=trimmed(text(query->GetValue()));
        auto doi=std::regex_replace(term,prefix,"");
        if (std::regex_match(doi,pattern)) lookup(doi,true);
        else lookup(term,false);
    }

public:
    ReferenceDialog(wxWindow* parent,bool canCite,bool bibOnly,
                    std::function<void(Record,bool)> add)
      :wxDialog(parent,wxID_ANY,"Add reference",wxDefaultPosition,wxDefaultSize,wxDEFAULT_DIALOG_STYLE|wxRESIZE_BORDER){
        auto layout=new wxBoxSizer(wxVERTICAL);
        tabs=new wxNotebook(this,wxID_ANY);
        layout->Add(tabs,1,wxEXPAND|wxALL,14);
        auto page=[&](const wxString& name){
            auto panel=new wxPanel(tabs);
            panel->SetSizer(new wxBoxSizer(wxVERTICAL));
            tabs->AddPage(panel,name);
            return panel;
        };
        auto field=[&](wxPanel* panel,const wxString& name,long style=0){
            auto box=panel->GetSizer();
            box->Add(new wxStaticText(panel,wxID_ANY,name),0,wxTOP|wxLEFT|wxRIGHT,10);
            auto input=new wxTextCtrl(panel,wxID_ANY,"",wxDefaultPosition,FromDIP(wxSize(458,-1)),style);
            input->SetName(name);
            box->Add(input,(style&wxTE_MULTILINE)?1:0,wxEXPAND|wxLEFT|wxRIGHT|wxTOP,6);
            return input;
        };
        auto searchPage=page("Search online");
        query=field(searchPage,"Paper title, author, citation or DOI",wxTE_PROCESS_ENTER);
        find=new wxButton(searchPage,wxID_ANY,"Search Crossref");
        searchPage->GetSizer()->Add(find,0,wxALL,8);
        results=new wxListBox(searchPage,wxID_ANY,wxDefaultPosition,wxDefaultSize,0,nullptr,wxLB_HSCROLL);
        results->SetName("Crossref results");
        searchPage->GetSizer()->Add(results,1,wxEXPAND|wxALL,6);
        auto paste=page("Paste BibTeX");
        record=field(paste,"BibTeX entry",wxTE_MULTILINE);
        auto enter=page("Enter details");
        fields["title"]=field(enter,"Title");
        fields["author"]=field(enter,"Authors");
        fields["author"]->SetHint("Jane Smith and Sam Lee");
        fields["year"]=field(enter,"Year");
        fields["howpublished"]=field(enter,"Journal, publisher or URL");
        fields["key"]=field(enter,"Citation key (optional)");
        fields["key"]->SetHint("smith2024");
        enter->GetSizer()->AddSpacer(10);
        cite=new wxCheckBox(this,wxID_ANY,"Insert citation at cursor");
        cite->SetValue(canCite);
        layout->Add(cite,0,wxLEFT|wxRIGHT,14);
        cite->Show(canCite);
        if (!canCite&&!bibOnly)
            layout->Add(new wxStaticText(this,wxID_ANY,"The reference will appear in the bibliography."),0,wxLEFT|wxRIGHT,14);
        status=new wxStaticText(this,wxID_ANY,"",wxDefaultPosition,FromDIP(wxSize(470,38)),wxST_NO_AUTORESIZE);
        layout->Add(status,0,wxEXPAND|wxLEFT|wxRIGHT|wxTOP,14);
        auto buttons=new wxBoxSizer(wxHORIZONTAL);
        buttons->AddStretchSpacer();
        buttons->Add(new wxButton(this,wxID_CANCEL,"Cancel"),0,wxRIGHT,8);
        save=new wxButton(this,wxID_OK,"Add reference");
        buttons->Add(save);
        layout->Add(buttons,0,wxEXPAND|wxLEFT|wxRIGHT|wxBOTTOM,14);
        SetSizerAndFit(layout);
        CentreOnParent();
        tabs->Bind(wxEVT_NOTEBOOK_PAGE_CHANGED,[this](wxBookCtrlEvent& e){showPage();e.Skip();});
        find->Bind(wxEVT_BUTTON,[this](wxCommandEvent&){search();});
        query->Bind(wxEVT_TEXT_ENTER,[this](wxCommandEvent&){search();});
        query->Bind(wxEVT_TEXT,[this](wxCommandEvent&){
            cancelLookup();results->Clear();dois.clear();status->SetLabel("");
        });
        results->Bind(wxEVT_LISTBOX,[this](wxCommandEvent& event){
            auto index=size_t(event.GetSelection());
            if (index<dois.size()) lookup(dois[index],true);
        });
        save->Bind(wxEVT_BUTTON,[this,add](wxCommandEvent&){
            try {
                Record entry;
                if (tabs->GetSelection()==0) {search();return;}
                if (tabs->GetSelection()==1) {
                    entry=parseRecord(text(record->GetValue()));
                    entry.automatic=entry.key==suggested;
                } else {
                    BibFields values;
                    for (const auto& [key,input]:fields) values[key]=trimmed(text(input->GetValue()));
                    entry=manual(values);
                }
                add(entry,cite->GetValue());
                EndModal(wxID_OK);
            } catch (const std::exception& error) {
                status->SetLabel(native(error.what()));
                status->Wrap(status->GetClientSize().x);
            }
        });
        showPage();
    }
    ~ReferenceDialog() override {cancelLookup();}
};
} // namespace

bool addReference(wxWindow* parent,Project& project,const fs::path& file,
                  wxStyledTextCtrl& source,Sources& queued) {
    const auto original=text(source.GetText());
    const int offset=source.GetCurrentPos();
    bool bibOnly=label(file.extension()).Lower()==".bib";
    bool canCite=!bibOnly && isTex(file);
    if (file==project.entry) {
        auto visible=visibleLatex(original);
        static const std::regex begin(R"(\\begin\s*\{document\})"), end(R"(\\end\s*\{document\})");
        std::smatch a,b;
        canCite=std::regex_search(visible,a,begin)&&std::regex_search(visible,b,end)&&
                offset>=a.position()+a.length()&&offset<=b.position();
    }
    ReferenceDialog dialog(parent,canCite,bibOnly,[&](Record entry,bool cite){
        saveReference(project,file,source,queued,original,offset,std::move(entry),cite);
    });
    return dialog.ShowModal()==wxID_OK;
}
