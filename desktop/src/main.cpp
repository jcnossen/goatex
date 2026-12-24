#include "project.h"
#include "remote.h"
#include "elements.h"
#include "edit.h"
#include "figures.h"
#include "references.h"
#include "import.h"
#include <limits>
#include "widgets.h"
#include "theme.h"
#include "comment_card.h"
#include "navigation.h"
#include "mcp.h"
#include "launch.h"
#include "preamble.h"
#include "start_page.h"
#include <wx/hyperlink.h>
#include "resident.h"
#include <wx/config.h>
#include <wx/fileconf.h>
#include <wx/filedlg.h>
#include <wx/file.h>
#include <wx/process.h>
#include <wx/splitter.h>
#include <wx/iconbndl.h>
#include <wx/stdpaths.h>
#include <wx/stopwatch.h>
#include <wx/stc/stc.h>
#include <wx/clipbrd.h>
#include <wx/tokenzr.h>
#include <cstring>
#include <fstream>
#include <deque>
#include <set>
#include <cmath>
#include <regex>
#include <chrono>
#include <sstream>
#include <tuple>
#include <wx/mstream.h>

using namespace ui;
static wxString utf(const std::string& s){return wxString::FromUTF8(s);}
static std::string str(const wxString& s){return s.ToStdString(wxConvUTF8);}
// GOATEX_TRACE=<file>: a line per step (an edit to its page, the start to the first page),
// with milliseconds since the process started; the first line, "qpc <ms>", is that start on
// QueryPerformanceCounter's clock (for a launcher's own times).
static const auto processStart=std::chrono::steady_clock::now();
static void traceLine(const std::string& what){
    static FILE* out=[]{
        wxString v;FILE* f=wxGetEnv("GOATEX_TRACE",&v)&&!v.empty()?wxFopen(v,"w"):nullptr;
#ifdef __WXMSW__
        LARGE_INTEGER t,hz;QueryPerformanceCounter(&t);QueryPerformanceFrequency(&hz);
        auto since=std::chrono::duration<double,std::milli>(std::chrono::steady_clock::now()-processStart).count();
        if(f)fprintf(f,"qpc %.1f\n",t.QuadPart*1000.0/hz.QuadPart-since);
#endif
        return f;
    }();
    if(!out)return;
    auto ms=std::chrono::duration<double,std::milli>(std::chrono::steady_clock::now()-processStart).count();
    fprintf(out,"%.1f %s\n",ms,what.c_str());fflush(out);
}
// File names as people sort them: case aside, and "fig2" before "fig10".
struct NaturalLess {
    bool operator()(const std::string& a,const std::string& b) const {
        size_t i=0,j=0;
        while(i<a.size()&&j<b.size()){
            auto x=static_cast<unsigned char>(a[i]),y=static_cast<unsigned char>(b[j]);
            if(std::isdigit(x)&&std::isdigit(y)){
                size_t e=i,f=j;while(e<a.size()&&std::isdigit(static_cast<unsigned char>(a[e])))++e;
                while(f<b.size()&&std::isdigit(static_cast<unsigned char>(b[f])))++f;
                auto m=a.substr(i,e-i),n=b.substr(j,f-j);
                m.erase(0,std::min(m.find_first_not_of('0'),m.size()-1));n.erase(0,std::min(n.find_first_not_of('0'),n.size()-1));
                if(m.size()!=n.size())return m.size()<n.size();
                if(m!=n)return m<n;
                i=e;j=f;continue;
            }
            x=std::tolower(x);y=std::tolower(y);
            if(x!=y)return x<y;
            ++i;++j;
        }
        if(a.size()-i!=b.size()-j)return a.size()-i<b.size()-j;
        return a<b;
    }
};
enum { Compile=wxID_HIGHEST+1, Export, Preamble, SaveTimer, DiskTimer, CaretTimer, GitTimer, WatchTimer, CmdOpen, CmdSave, NextPage, PrevPage, CmdNew, CmdComment,
    ResidentExit, ResidentLine,
    CmdClone, CmdExport, CmdClose, CmdUpdates, CmdWebsite, CmdLatexView, CmdDocView, CmdSplitView, CmdShowComments, CmdShowGit, CmdShowChanges,
    CmdShowDeleted, CmdThemeSystem, CmdThemeLight, CmdThemeDark, CmdThemeNight, CmdSwitchOnDoubleClick, CmdSelectWord, CmdSelectParagraph,
    IdleTimer, CmdFind, CmdReplace, CmdFindNext, CmdFindPrevious, CmdRecent=wxID_HIGHEST+500 };
#ifndef GOATEX_VERSION
#define GOATEX_VERSION "dev"
#endif
struct Sheet { double x,y,scale,w,h,extra=0; };
struct CommandChoice {std::string name,description;char kind;};
static const CommandChoice commandCatalog[]={
#include "commands.inc"
};
class Frame:public wxFrame {
    fs::path bin=pathOf(wxStandardPaths::Get().GetExecutablePath()).parent_path();
    std::unique_ptr<Project> project;
    std::unique_ptr<Painter> painter;
    FigureEditor figures;
    // Scintilla owns the undo stack for each document. Keep one reference
    // while an edited source is off screen (e.g. following an \input).
    struct SavedDocument {void* doc;FigureEditor figures;};
    std::map<fs::path,SavedDocument> savedDocuments;
    void releaseDocuments(){
        for(auto& [path,saved]:savedDocuments)source->ReleaseDocument(saved.doc);
        savedDocuments.clear();
    }
    ReferencePicker refs;
    Comments comments;
    struct Erasure { fs::path file;std::string text;int start,length; };
    std::optional<Erasure> commentErase;
    CommentCard* commentCard{};
    Button* commentsButton{};
    bool commentsShown=true;
    // Comment markers and highlighted text last drawn on the pages, in unscrolled canvas pixels.
    struct Pin {wxRect rect;std::string id;};
    std::vector<Pin> pins,commentBoxes;
    wxTimer foldTimer{this};
    using Where=CommentCard::Where;
    wxString theme;
    std::vector<Page> pages;
    std::vector<std::string> pageKeys,pageLines;
    // An in-flight run may have replaced only the first few sheets. Each
    // page needs to know which queued source edits it already incorporates.
    std::vector<size_t> pageChanges;
    struct Prediction {size_t n;unsigned revision;Page page;wxRect2DDouble damage;};
    std::optional<Prediction> predicted;
    bool applyingPrediction=false;
    bool predicting(size_t n) const {return predicted&&predicted->revision==revision&&predicted->n==n;}
    const Page& displayPage(size_t n) const {return predicting(n)?predicted->page:pages[n];}
    size_t published=0;
    wxTimer pageTimer{this};
    std::vector<Sheet> sheets;
    fs::path file;
    // The files pane: documents, then the other files as a tree of folders, closed by default.
    struct FileRow {fs::path path;bool folder=false;};
    std::vector<FileRow> fileRows;
    std::set<std::string> openFolders;
    // A place on the pages shown a moment, where a double-click in the source landed.
    struct Flash {PageBox box;wxLongLong start;};
    std::optional<Flash> flash;
    wxTimer flashTimer{this};
    // Empty endpoints follow HEAD and the working copy respectively. Explicit
    // selections pin full commit IDs, independent of the order in the log.
    std::string baseline,baseRev,endRev;
    std::map<fs::path,std::string> queuedSources;
    // The edit the next preview pass answers first (the resident engine sends its paragraph's lines
    // as soon as TeX broke them, and keeps a checkpoint at the paragraph's start): its file, the
    // first byte changed, the paragraph's start (paraHint). file empty: none.
    struct ParaEdit{fs::path file;size_t at=0,hint=0;unsigned id=0;} paraEdit;
    bool flushQueued=false;
    // The resident engine's last preview pass, to start the next one as it (startPass)
    struct LastResident{fs::path entry;std::vector<wxString> args;wxExecuteEnv env;bool fastPass;};
    std::optional<LastResident> lastResident;
    // The preamble format a pass uses, for the preamble text it was found for (finding it stats
    // and reads several files: ~8 ms of every keystroke's pass). ok false: find it again.
    struct {fs::path entry;std::string text;fs::path format;bool ok=false;} formatMemo;
    std::map<fs::path,Marks> marks;
    std::set<fs::path> editedSources;
    std::map<std::pair<std::string,fs::path>,std::string> blobs;
    struct Comparison {
        std::string from,to;
        GitLines diff,projection;
    };
    std::map<fs::path,Comparison> comparisons;
    std::optional<Span> caret;
    int anchor=-1,saveRetries=0;
    // LaTeX: the source alone; Document: the pages alone; Split: both side by side.
public:
    enum class View {Latex,Document,Split};
private:
    View view=View::Document;
    bool gitShown=true,showMarks=true,showDeleted=false,dirty=false,loading=false,valid=false,closing=false;
    bool opening=true;
    bool pageFocus=false,drag=false,arranging=false,generated=false;
    double ratio=.5;
    double zoomPercent=100,gestureStart=100;
    double zoomRemainderX=0,zoomRemainderY=0;
    int wheelRemainderX=0,wheelRemainderY=0;
    wxTimer zoomTimer{this},navigationTimer{this};
    bool deferredFigures=false;
    wxChoice* zoomChoice;
    unsigned revision=0,runRevision=0;
    fs::path runEntry;
    // Keep clicks on the last visible frame valid while TeX works on newer text.
    struct SourceChange {fs::path file;int position,delta;};
    std::pair<fs::path,std::string> mirrorEntry; // the entry's text as this app last wrote it to the mirror
    std::vector<SourceChange> pendingChanges;
    size_t runChangeCount=0;
    std::unique_ptr<wxConfigBase> preferences = wxGetenv("GOATEX_REVIEW")
        ? std::unique_ptr<wxConfigBase>(new wxFileConfig("GOATeX review","",label(fs::temp_directory_path()/"review.ini")))
        : std::unique_ptr<wxConfigBase>(new wxConfig("GOATeX Desktop"));
    wxConfigBase& settings=*preferences;
    wxTimer saveTimer{this,SaveTimer},diskTimer{this,DiskTimer},caretTimer{this,CaretTimer},gitTimer{this,GitTimer},watch{this,WatchTimer};
    wxStopWatch typingBurst;
    wxTimer undoTimer{this},hintTimer{this};
    enum class Gesture {None,Typing,Deleting,Formula};
    Gesture gesture=Gesture::None;
    wxString generatedName;
    void endGesture(){
        if(gesture==Gesture::None)return;
        undoTimer.Stop();source->EndUndoAction();gesture=Gesture::None;
    }
    void groupGesture(Gesture kind){
        if(gesture!=kind){endGesture();source->BeginUndoAction();gesture=kind;}
        undoTimer.StartOnce(500);
    }
    void generatedFeedback(){
        static const std::map<wxString,wxString> hints={
            {"Generated abstract heading","Change \\abstractname in Split view."},
            {"Generated bibliography heading","Change the heading in the preamble."},
            {"Generated bibliography label","Edit the entry text beside the label."},
            {"Generated bibliography","Edit the source bibliography entry."},
            {"Generated contents","Edit the original heading or caption."},
            {"Generated footnote number","Edit the footnote text."},
            {"Generated page number","Change page numbering in Split view."},
            {"Generated caption label","Edit the caption beside the label."},
            {"Generated section number","Edit the heading beside the number."},
            {"Generated list marker","Edit the item beside the marker."},
            {"Generated equation number","Edit the equation beside the number."},
            {"Generated theorem label","Edit the theorem declaration in Split view."}
        };
        auto it=hints.find(generatedName);
        report(generatedName+". "+(it==hints.end()?wxString("Edit its source in Split view."):it->second));
        hintTimer.StartOnce(3200);
    }
    wxProcess* engine=nullptr;
    long pid=0;
    wxProcess* exporter=nullptr; long exportPid=0; fs::path exportPath;
    // The preamble format (preamble.h): the -ini run that dumps it, what it was
    // started for, and whether the running preview pass loads it.
    wxProcess* preambler=nullptr; long preamblePid=0;
    fs::path preambleEntry,preambleDir,preambleSlot,preambleProject; std::string preambleText,preambleStamp;
    bool fastPass=false;
    // GOATEX_TRACE=<file>: a line per step from an edit to the page, with milliseconds since start.
    void trace(const std::string& what){traceLine(what);}
    wxStopWatch passWatch; long passMs=0;
    struct TypesetPass {
        fs::path entry;
        std::string bibliography;
        unsigned reruns=0;
        bool runningBibtex=false;
    } previewPass,exportPass;
    wxPanel *root,*left,*right,*editorPane,*previewPane,*ribbon;
    // The start page (a new paper, the recent ones) in place of the ribbon and the workspace.
    StartScreen* startPage=nullptr;wxWindow* ribbonRule=nullptr;wxSizer* mainSizer=nullptr;bool starting=false;
    wxMenu *recentMenu=nullptr,*viewMenu=nullptr;
    wxTimer idleTimer{this,IdleTimer};std::function<void()> whenIdle;
    wxSplitterWindow* middle;
    wxScrolledWindow* canvas;
    wxStyledTextCtrl* source;
    wxPanel* inputClip;
    wxTextCtrl* ime;
    wxListBox* choices;
    std::vector<CommandChoice> suggestions;
    std::string keyCommand;
    std::set<std::string> packages;
    std::vector<CommandChoice> declaredEnvironments;
    bool picking=false;
    wxPoint pageInputPosition;
    std::vector<Element> elements;
    std::optional<Element> activeElement;
    std::optional<Edit> undoList;
    bool freshFormula=false,editingElement=false;
    // The formula (or command) under the pointer or the caret: highlighted on its page, its LaTeX
    // in a box under it (elementHint); a click (or Enter) edits it there (the page input, framed:
    // inputClip).
    wxPanel* elementHint;
    int elementPage=-1;double elementNearY=0;
    bool hovering=false;   // (the box shows because the pointer is on the formula)
    static constexpr int boxPad=8;
    struct Stop {int offset;size_t page;double x,y,height;int line=0;bool trailing=false;};
    std::optional<Stop> generatedPosition;
    std::optional<Stop> caretLocation;
    std::optional<double> preferredX;
    BodyBounds bodyBounds;
    std::vector<Stop> stops;
    bool stopsReady=false;
    CommitEntry* message;
    List *files,*history;
    wxStaticText *filename,*stat,*saveStat,*changeTitle,*changeFiles,*gitNote;
    Button *latexButton,*docButton,*splitButton,*marksButton,*gitButton,*commitButton,*branchButton,*push,*pull,*pdf,*baseButton,*figureButton;
    Button* referenceButton;
    Button *compareFrom,*compareTo,*resetComparison;
    wxStaticText *compareHint,*fromLabel,*toLabel;
    wxBoxSizer* body;
    wxWindow* rightRule;
    std::vector<wxString> names;
    bool showingDoc() const {return project&&!project->entry.empty()&&isTex(file);}
    bool pagesShown() const {return showingDoc()&&view!=View::Latex;}
    bool sourceShown() const {return !showingDoc()||view!=View::Document;}
    void report(const wxString& s){hintTimer.Stop();if(saveStat->GetLabel()==s)return;saveStat->SetLabel(s);saveStat->SetToolTip(s);ribbon->Layout();}
    template<class F> void safely(F f){try{f();}catch(const std::exception& e){report(utf(e.what()));}}
    wxPanel* column(wxWindow* parent,int width){
        auto p=panel(parent,paper);if(width)p->SetMinSize({width,-1});return p;
    }
    void setWindowIcons(){
        wxImage goat(label(bin/"goat.png"),wxBITMAP_TYPE_PNG);
        if(!goat.IsOk())return;
        wxIconBundle icons;
        for(int size:{16,24,32,48,64,128}){
            wxIcon icon;
            icon.CopyFromBitmap(wxBitmap(goat.Scale(size,size,wxIMAGE_QUALITY_HIGH)));
            icons.AddIcon(icon);
        }
        SetIcons(icons);
    }
    void toolbar(wxSizer* main){
        ribbon=panel(root,card);ribbon->SetMinSize({-1,70});auto row=new wxBoxSizer(wxHORIZONTAL);ribbon->SetSizer(row);row->AddSpacer(14);
        auto openFolder=new Button(ribbon,"Open folder...",98,[this]{safely([&]{open({});});},3);
        openFolder->SetToolTip("Open a project folder (Ctrl+O)");
        row->Add(openFolder,0,wxALIGN_CENTER_VERTICAL|wxRIGHT,6);
        auto projects=new wxBoxSizer(wxVERTICAL);
        auto clone=new Button(ribbon,"Open repository",122,[this]{safely([&]{clonePaper();});});
        clone->SetToolTip("Clone a Git repository into a new project folder");
        projects->Add(clone,0,wxBOTTOM,4);
        auto create=new Button(ribbon,"New paper",122,[this]{safely([&]{newPaper();});});
        create->SetToolTip("Create a paper from a template (Ctrl+N)");
        projects->Add(create);
        row->Add(projects,0,wxALIGN_CENTER_VERTICAL|wxRIGHT,6);
        latexButton=new Button(ribbon,"LaTeX",74,[this]{mode(View::Latex);},4);
        docButton=new Button(ribbon,"Document",87,[this]{mode(View::Document);},1);
        splitButton=new Button(ribbon,"Split",74,[this]{mode(View::Split);},2);
        latexButton->SetToolTip("LaTeX source only");
        docButton->SetToolTip("The document only: edit directly on the pages");
        splitButton->SetToolTip("LaTeX source next to the document");
        for(auto b:{latexButton,docButton,splitButton})row->Add(b,0,wxALIGN_CENTER_VERTICAL|wxRIGHT,6);
        figureButton=new Button(ribbon,"Edit figure",86,[this]{safely([&]{figureAction(false);});});
        row->Add(figureButton,0,wxALIGN_CENTER_VERTICAL|wxRIGHT,6);
        referenceButton=new Button(ribbon,"Add reference",110,[this]{safely([&]{importReference();});});
        row->Add(referenceButton,0,wxALIGN_CENTER_VERTICAL|wxRIGHT,6);
        zoomChoice=new wxChoice(ribbon,wxID_ANY,wxDefaultPosition,{96,-1});
        for(auto label:{"Fit width","125%","150%","175%","200%","225%","250%","275%","300%"})zoomChoice->Append(label);
        zoomChoice->SetSelection(0);
        zoomChoice->SetToolTip("Page zoom relative to fit width. Ctrl+wheel zooms around the pointer.");
        zoomChoice->Bind(wxEVT_CHOICE,[this](wxCommandEvent& e){
            auto size=canvas->GetClientSize();
            if(e.GetSelection()<9)zoomAt(100+25*e.GetSelection(),{size.x/2,size.y/2});
        });
        row->Add(zoomChoice,0,wxALIGN_CENTER_VERTICAL|wxRIGHT,6);
        auto sep=panel(ribbon,line);sep->SetMinSize({1,50});row->Add(sep,0,wxALIGN_CENTER_VERTICAL|wxLEFT|wxRIGHT,8);
        baseButton=new Button(ribbon,"",165,[this]{safely([&]{selectComparison({},{});});});
        baseButton->SetToolTip("Reset highlights to HEAD vs working copy");
        row->Add(baseButton,0,wxALIGN_CENTER_VERTICAL|wxRIGHT,8);baseButton->Hide();
        stat=text(ribbon,"",13,false,muted);row->Add(stat,0,wxALIGN_CENTER_VERTICAL|wxLEFT,4);
        saveStat=new wxStaticText(ribbon,wxID_ANY,"",wxDefaultPosition,wxDefaultSize,wxST_ELLIPSIZE_END|wxALIGN_RIGHT|wxST_NO_AUTORESIZE);
        saveStat->SetMinSize({0,22});saveStat->SetFont(font(13));saveStat->SetForegroundColour(muted);
        row->Add(saveStat,1,wxALIGN_CENTER_VERTICAL|wxRIGHT,8);
        marksButton=new Button(ribbon,"Changes",73,[this]{setChanges(!showMarks);});
        marksButton->SetToolTip("Toggle document highlights. Choose the comparison in the Git panel.");
        pdf=new Button(ribbon,"PDF",46,[this]{safely([&]{exportPdf();});});
        commentsButton=new Button(ribbon,"Comments",118,[this]{showComments(!commentsShown);});
        commentsButton->SetToolTip("Show comments. Ctrl+Alt+M adds a comment to the selection.");
        auto themes=new Button(ribbon,"Theme",62,[this]{chooseTheme();});
        themes->SetToolTip("Choose Auto, Light, Dark or Night (dark pages)");
        gitButton=new Button(ribbon,"Git",40,[this]{
            gitShown=!gitShown;settings.Write("git",gitShown);layout();
        });
        for(auto b:{commentsButton,marksButton,pdf,gitButton,themes})row->Add(b,0,wxALIGN_CENTER_VERTICAL|wxRIGHT,6);
        row->Add(agentButton(ribbon),0,wxALIGN_CENTER_VERTICAL|wxRIGHT,6);row->AddSpacer(8);
        main->Add(ribbon,0,wxEXPAND);
        ribbonRule=panel(root,line);ribbonRule->SetMinSize({-1,1});main->Add(ribbonRule,0,wxEXPAND);
    }
    void gitPane(){
        auto s=new wxBoxSizer(wxVERTICAL);right->SetSizer(s);s->AddSpacer(26);
        changeTitle=text(right,"CHANGES",12,true,muted);s->Add(changeTitle,0,wxLEFT|wxRIGHT|wxBOTTOM,12);
        changeFiles=text(right,"",13,false,muted);s->Add(changeFiles,0,wxEXPAND|wxLEFT|wxRIGHT,12);
        auto entry=new EntryBox(right);message=entry->input;
        s->Add(entry,0,wxEXPAND|wxLEFT|wxRIGHT,12);s->AddSpacer(8);
        auto buttons=new wxBoxSizer(wxHORIZONTAL);
        commitButton=new Button(right,"Commit",69,[this]{safely([&]{commit();});},0,true);
        push=new Button(right,"Push",48,[this]{safely([&]{syncRepo(true);});});
        pull=new Button(right,"Pull",44,[this]{safely([&]{syncRepo(false);});});
        commitButton->SetToolTip("Commit the project's changes to the local branch");
        push->SetToolTip("Send local commits to the remote branch using your Git credentials");
        pull->SetToolTip("Bring in new commits when the branch can be fast-forwarded");
        for(auto b:{commitButton,push,pull})buttons->Add(b,0,wxRIGHT,6);
        s->Add(buttons,0,wxLEFT,12);gitNote=text(right,"",12,false,muted);s->Add(gitNote,0,wxEXPAND|wxLEFT|wxRIGHT,12);gitNote->Hide();
        s->AddSpacer(12);auto title=new wxBoxSizer(wxHORIZONTAL); title->Add(text(right,"COMMITS",12,true,muted),0,wxALIGN_CENTER_VERTICAL|wxRIGHT,6);
        branchButton=new Button(right,"main",78,[this]{safely([&]{branches();});});title->Add(branchButton);
        title->AddStretchSpacer();
        resetComparison=new Button(right,"Reset",55,[this]{safely([&]{selectComparison({},{});});});
        resetComparison->SetToolTip("Compare HEAD with the working copy");
        title->Add(resetComparison);
        s->Add(title,0,wxEXPAND|wxLEFT|wxRIGHT,12);s->AddSpacer(8);
        auto endpoints=new wxBoxSizer(wxHORIZONTAL);
        compareFrom=new Button(right,"HEAD",94,[this]{safely([&]{chooseRevision(false);});});
        compareTo=new Button(right,"Working copy",119,[this]{safely([&]{chooseRevision(true);});});
        auto endpoint=[&](Button* button,bool end){
            auto column=new wxBoxSizer(wxVERTICAL);
            auto label=text(right,end?"To":"From",12,true,List::endpointColor(end));
            column->Add(label,0,wxBOTTOM,3);
            column->Add(button,0,wxEXPAND);
            endpoints->Add(column,end?0:1);
            return label;
        };
        fromLabel=endpoint(compareFrom,false);
        endpoints->Add(text(right,utf("→"),15,true,muted),0,wxALIGN_BOTTOM|wxLEFT|wxRIGHT|wxBOTTOM,6);
        toLabel=endpoint(compareTo,true);
        s->Add(endpoints,0,wxEXPAND|wxLEFT|wxRIGHT,12);
        compareHint=text(right,"",12,false,muted);
        s->Add(compareHint,0,wxALL,10);
        history=new List(right,true,[this](int n,bool range){safely([&]{pickCommit(n,range);});});
        history->moveEndpoint=[this](int n,bool end){safely([&]{
            if(!project||size_t(n)>=project->history.graph.size())return;
            auto hash=project->history.graph[n].hash;
            selectComparison(end?baseRev:hash,end?hash:endRev);
        });};
        history->Bind(wxEVT_CONTEXT_MENU,[this](wxContextMenuEvent& e){safely([&]{commitMenu(e);});});
        s->Add(history,1,wxEXPAND|wxLEFT|wxRIGHT,12);
    }
    void applyTheme(bool force=false){
        bool next=theme=="Night"||theme=="Dark"||(theme=="System"&&systemDark());
        if(!force&&next==ui::dark)return;
        themeWindow(this,next);
        fromLabel->SetForegroundColour(List::endpointColor(false));
        toLabel->SetForegroundColour(List::endpointColor(true));
        styleSource();
        if(commentCard){commentCard->refresh();markSource();}
        Refresh();
    }
    void chooseTheme(){
        wxMenu menu;
        // "System" is the stored name of Auto.
        const wxString modes[]={"System","Light","Dark","Night"},names[]={"Auto (as the system)","Light","Dark","Night (dark pages)"};
        for(int i=0;i<4;++i)menu.AppendRadioItem(2000+i,names[i])->Check(theme==modes[i]);
        int id=GetPopupMenuSelectionFromUser(menu);
        if(id<2000||id>=2004)return;
        setTheme(modes[id-2000]);
    }
    void styleSource(){
        auto f=font(13,false,true);
        source->StyleSetFont(wxSTC_STYLE_DEFAULT,f);source->StyleSetForeground(wxSTC_STYLE_DEFAULT,ink);
        source->StyleSetBackground(wxSTC_STYLE_DEFAULT,paper);source->StyleSetSizeFractional(wxSTC_STYLE_DEFAULT,960);source->StyleClearAll();
        source->SetCodePage(wxSTC_CP_UTF8);source->SetLexer(wxSTC_LEX_LATEX);
        source->CmdKeyAssign('Z',wxSTC_KEYMOD_CTRL|wxSTC_KEYMOD_SHIFT,wxSTC_CMD_REDO);
        source->SetCaretForeground(ink);
        source->StyleSetForeground(wxSTC_L_COMMAND,wxColour(ui::dark?"#71dfb4":"#008555"));source->StyleSetForeground(wxSTC_L_TAG,wxColour(ui::dark?"#a3bcff":"#3347a5"));
        source->StyleSetForeground(wxSTC_L_COMMENT,muted);source->StyleSetForeground(wxSTC_L_MATH,wxColour(ui::dark?"#f8c180":"#88541b"));
        source->SetMarginType(0,wxSTC_MARGIN_NUMBER);source->SetMarginWidth(0,32);
        source->StyleSetForeground(wxSTC_STYLE_LINENUMBER,muted);source->StyleSetBackground(wxSTC_STYLE_LINENUMBER,wxColour(ui::dark?"#181b20":"#f5f5f5"));
        source->SetMarginWidth(1,0);source->SetMarginLeft(5);
        source->SetCaretLineVisible(true);source->SetCaretLineVisibleAlways(true);source->SetCaretLineBackground(wxColour(ui::dark?"#26292e":"#f3f3f4"));
        source->SetSelBackground(true,wxColour(ui::dark?"#34508c":"#bcd3fb"));
        // The bracket matching the one at the caret.
        source->StyleSetBackground(wxSTC_STYLE_BRACELIGHT,wxColour(ui::dark?"#36503a":"#cfe3c8"));
        source->StyleSetForeground(wxSTC_STYLE_BRACELIGHT,ink);
        source->StyleSetForeground(wxSTC_STYLE_BRACEBAD,wxColour(ui::dark?"#ff6b5b":"#c62828"));source->SetExtraAscent(3);source->SetExtraDescent(3);
        source->SetWrapMode(wxSTC_WRAP_WORD);source->SetTabWidth(4);source->SetUseTabs(false);
        // Comments: a shade over their text, a speech bubble in margin 1 at their first line.
        source->IndicatorSetStyle(FindShade,wxSTC_INDIC_STRAIGHTBOX);
        source->IndicatorSetForeground(FindShade,wxColour("#ffad21"));
        source->IndicatorSetAlpha(FindShade,95);source->IndicatorSetOutlineAlpha(FindShade,70);source->IndicatorSetUnder(FindShade,true);
        for(int i:{CommentShade,ActiveShade}){
            source->IndicatorSetStyle(i,wxSTC_INDIC_STRAIGHTBOX);source->IndicatorSetForeground(i,wxColour(255,i==ActiveShade?193:204,i==ActiveShade?7:0));
            source->IndicatorSetAlpha(i,i==ActiveShade?120:(ui::dark?60:75));source->IndicatorSetOutlineAlpha(i,0);source->IndicatorSetUnder(i,true);
        }
        source->SetMarginType(1,wxSTC_MARGIN_SYMBOL);source->SetMarginMask(1,0x7);source->SetMarginMask(0,0);
        source->SetMarginSensitive(1,true);source->SetMarginCursor(1,wxSTC_CURSORARROW);
        source->SetMarginBackground(1,wxColour(ui::dark?"#181b20":"#f5f5f5"));
        for(int m=0;m<3;++m){
            wxBitmap bitmap(14,14,32);bitmap.UseAlpha();
            {
                wxMemoryDC dc(bitmap);dc.SetBackground(*wxTRANSPARENT_BRUSH);dc.Clear();
                std::unique_ptr<wxGraphicsContext> gc(wxGraphicsContext::Create(dc));
                if(gc){
                    gc->SetPen(wxPen(m==2?wxColour(170,170,170):wxColour("#b07800")));
                    gc->SetBrush(wxBrush(m==1?wxColour("#ffcb2b"):m==2?wxColour(225,225,225):wxColour("#fff0a8")));
                    auto bubble=gc->CreatePath();
                    bubble.AddRoundedRectangle(1.5,1.5,11,8,2);
                    bubble.MoveToPoint(4,9.5);bubble.AddLineToPoint(4,12.5);bubble.AddLineToPoint(7,9.5);
                    gc->DrawPath(bubble);
                }
            }
            auto image=bitmap.ConvertToImage();
            std::vector<unsigned char> rgba(14*14*4);
            for(int y=0;y<14;++y)for(int x=0;x<14;++x){
                auto* px=&rgba[(y*14+x)*4];
                px[0]=image.GetRed(x,y);px[1]=image.GetGreen(x,y);px[2]=image.GetBlue(x,y);px[3]=image.HasAlpha()?image.GetAlpha(x,y):255;
            }
            source->RGBAImageSetWidth(14);source->RGBAImageSetHeight(14);
            source->MarkerDefineRGBAImage(m,rgba.data());
        }
    }
    void workspace(wxSizer* main){
        body=new wxBoxSizer(wxHORIZONTAL);main->Add(body,1,wxEXPAND);
        left=column(root,229);auto l=new wxBoxSizer(wxVERTICAL);left->SetSizer(l);
        files=new List(left,false,[this](int n,bool){safely([&]{
            auto row=fileRows.at(n);
            if(row.folder)toggleFolder(row.path);else selectFile(row.path,true);
        });});
        l->Add(files,1,wxEXPAND|wxALL,8);body->Add(left,0,wxEXPAND);rule(root,body,true);
        middle=new wxSplitterWindow(root,wxID_ANY,wxDefaultPosition,wxDefaultSize,wxSP_LIVE_UPDATE|wxSP_THIN_SASH|wxBORDER_NONE);
        middle->SetMinimumPaneSize(64);middle->SetSashGravity(.5);middle->SetBackgroundColour(line);
        body->Add(middle,1,wxEXPAND);
        editorPane=column(middle,0);auto ed=new wxBoxSizer(wxVERTICAL);editorPane->SetSizer(ed);
        auto bar=panel(editorPane,paper);bar->SetMinSize({-1,36});auto bs=new wxBoxSizer(wxHORIZONTAL);bar->SetSizer(bs);
        filename=text(bar,"",13,true);bs->Add(filename,0,wxALIGN_CENTER_VERTICAL|wxLEFT,12);ed->Add(bar,0,wxEXPAND);rule(editorPane,ed);
        source=new wxStyledTextCtrl(editorPane,wxID_ANY,wxDefaultPosition,wxDefaultSize,wxBORDER_NONE);
        source->SetName("LaTeX source");ed->Add(source,1,wxEXPAND);styleSource();
        previewPane=column(middle,0);auto pv=new wxBoxSizer(wxVERTICAL);previewPane->SetSizer(pv);
        canvas=new wxScrolledWindow(previewPane,wxID_ANY,wxDefaultPosition,wxDefaultSize,wxVSCROLL|wxHSCROLL|wxBORDER_NONE);
        canvas->SetName("Typeset pages");canvas->SetBackgroundStyle(wxBG_STYLE_PAINT);canvas->SetScrollRate(1,1);
        canvas->SetCursor(pageCursor());
        canvas->ShowScrollbars(wxSHOW_SB_DEFAULT,wxSHOW_SB_DEFAULT);pv->Add(canvas,1,wxEXPAND);
        // Win32 multiline edits reject input if their client area cannot fit a line.
        // Clip the native control at the page caret while keeping its editing area usable.
        inputClip=new wxPanel(canvas,wxID_ANY,{0,0},{1,1},wxBORDER_NONE);
        inputClip->SetBackgroundStyle(wxBG_STYLE_PAINT);
        inputClip->Bind(wxEVT_PAINT,[this](wxPaintEvent&){paintInputFrame();});
        long inputStyle=wxBORDER_NONE|wxTE_MULTILINE|wxTE_PROCESS_ENTER|wxTE_PROCESS_TAB;
#ifndef __WXMSW__
        inputStyle|=wxTE_NO_VSCROLL;
#endif
        ime=new wxTextCtrl(inputClip,wxID_ANY,"",{0,0},{180,48},inputStyle);
#ifdef __WXMSW__
        // A non-scrolling Windows EDIT rejects the character that would
        // wrap before EVT_TEXT can grow the box. Keep automatic scrolling.
        ::ShowScrollBar((HWND)ime->GetHandle(),SB_VERT,FALSE);
#endif
        ime->SetName("Page text input");inputClip->Hide();
        choices=new wxListBox(inputClip,wxID_ANY);choices->SetName("LaTeX command choices");choices->Hide();
        choices->Bind(wxEVT_LISTBOX,[this](wxCommandEvent&){if(refs.reopened)chooseReopened();else if(picking)takeCommand(true);});
        elementHint=new wxPanel(canvas,wxID_ANY,{0,0},{1,1},wxBORDER_NONE);
        elementHint->SetName("Formula LaTeX");elementHint->SetBackgroundStyle(wxBG_STYLE_PAINT);
        elementHint->SetCursor(wxCursor(wxCURSOR_HAND));elementHint->Hide();
        elementHint->Bind(wxEVT_PAINT,[this](wxPaintEvent&){paintHint();});
        ime->SetFont(font(14,false,true));
        middle->SplitVertically(editorPane,previewPane);
        // CHANGED also fires during wx's initial layout, when the source pane
        // is still at its minimum. Persist only a user-driven sash movement.
        middle->Bind(wxEVT_SPLITTER_SASH_POS_CHANGING,[this](wxSplitterEvent& e){
            if(!arranging&&middle->IsSplit()&&middle->GetClientSize().x>0){
                ratio=std::clamp(double(e.GetSashPosition())/middle->GetClientSize().x,.15,.85);
                e.SetSashPosition(int(ratio*middle->GetClientSize().x));
                settings.Write("ratio",ratio);
            }e.Skip();
        });
        middle->Bind(wxEVT_SPLITTER_DOUBLECLICKED,[this](wxSplitterEvent& e){e.Veto();ratio=.5;settings.Write("ratio",ratio);sizeMiddle();});
        middle->Bind(wxEVT_SIZE,[this](wxSizeEvent& e){e.Skip();CallAfter([this]{sizeMiddle();});});
        rightRule=panel(root,line);rightRule->SetMinSize({1,-1});body->Add(rightRule,0,wxEXPAND);
        right=column(root,269);body->Add(right,0,wxEXPAND);gitPane();
        commentCard=new CommentCard(canvas,comments,settings,
            [this]{saveComments();},
            [this]{CallAfter([this]{markComments();});},
            [this](const std::string& id){safely([&]{jumpComment(id);});});
    }
    // A dark I-beam outlined in white: the system's text pointer can be white (Windows' white
    // pointer style) and then is lost on the white page.
    static wxCursor pageCursor(){
        wxImage image(32,32);image.InitAlpha();
        for(int y=0;y<32;++y)for(int x=0;x<32;++x){image.SetRGB(x,y,0,0,0);image.SetAlpha(x,y,0);}
        auto put=[&](int x,int y,unsigned char v){image.SetRGB(x,y,v,v,v);image.SetAlpha(x,y,255);};
        std::vector<std::pair<int,int>> beam;
        for(int y=8;y<=24;++y)beam.push_back({16,y});
        for(int x=12;x<=20;++x)if(x!=16){beam.push_back({x,7});beam.push_back({x,25});}
        beam.push_back({15,8});beam.push_back({17,8});beam.push_back({15,24});beam.push_back({17,24});
        for(auto [x,y]:beam)for(int dy=-1;dy<=1;++dy)for(int dx=-1;dx<=1;++dx)put(x+dx,y+dy,255);
        for(auto [x,y]:beam)put(x,y,20);
        image.SetOption(wxIMAGE_OPTION_CUR_HOTSPOT_X,16);image.SetOption(wxIMAGE_OPTION_CUR_HOTSPOT_Y,16);
        wxCursor cursor(image);
        return cursor.IsOk()?cursor:wxCursor(wxCURSOR_IBEAM);
    }
    void sizeMiddle(){
        if(!middle->IsSplit()||arranging)return;
        int x=int(ratio*middle->GetClientSize().x);
        if(std::abs(x-middle->GetSashPosition())>1){arranging=true;middle->SetSashPosition(x);arranging=false;}
    }
    void mode(View value){
        hideElement();
        if(value!=View::Split)flash.reset();
        bool toSource=view==View::Document&&value==View::Latex;
        view=value;layout();
        if(view!=View::Document&&(toSource||!pageFocus)&&source->IsShownOnScreen())source->SetFocus();
    }
    void layout(){
        // pv: a document to typeset; s: the source shown; pg: the pages shown.
        bool pv=opening||showingDoc(),s=!pv||view!=View::Document,pg=pv&&view!=View::Latex;
        arranging=true;
        if(middle->IsSplit()&&(!s||!pg))middle->Unsplit(s?previewPane:editorPane);
        if(s&&pg&&!middle->IsSplit()){
            if(middle->GetWindow1()==previewPane)middle->ReplaceWindow(previewPane,editorPane);
            editorPane->Show();previewPane->Show();middle->SplitVertically(editorPane,previewPane,int(middle->GetClientSize().x*ratio));
        }else if(!middle->IsSplit()){
            auto wanted=s?editorPane:previewPane;
            if(middle->GetWindow1()!=wanted)middle->ReplaceWindow(middle->GetWindow1(),wanted);
            editorPane->Show(s);previewPane->Show(pg);
        }
        arranging=false;
        bool hasGit=project&&project->history.repository, openGit=hasGit&&gitShown;
        commentsButton->Enable(project!=nullptr);commentsButton->on(commentsShown);
        body->Show(right,openGit);body->Show(rightRule,openGit);gitButton->Show(hasGit);marksButton->Show(hasGit&&pg);
        // A text-only file shows as its source: LaTeX on, the other views off.
        latexButton->Enable(pv);docButton->Enable(pv);splitButton->Enable(pv);
        latexButton->on(!pg);docButton->on(pg&&!s);splitButton->on(pg&&s);
        figureButton->Show(pv);
        zoomChoice->Show(pg);
        referenceButton->Show(pv||label(file.extension()).Lower()==".bib");
        showComparisonStatus();
        marksButton->on(showMarks);pdf->Show(pv);pdf->Enable(pv&&!exporter);ribbon->Layout();root->Layout();sizeMiddle();arrangePages();
        updateMenus();
        if(commentCard)CallAfter([this]{placeCard();});
    }
    wxString foldersKey() const {
        // One entry per project folder. Config keys cannot hold the path itself.
        uint64_t h=1469598103934665603ull;
        for(unsigned char c:project->folder.generic_u8string()){h^=c;h*=1099511628211ull;}
        return wxString::Format("folders/%016llx",(unsigned long long)h);
    }
    void loadFolders(){
        openFolders.clear();
        wxStringTokenizer names(settings.Read(foldersKey(),""),"\t");
        while(names.HasMoreTokens())openFolders.insert(str(names.GetNextToken()));
    }
    void toggleFolder(const fs::path& folder){
        auto key=folder.generic_u8string();
        if(!openFolders.erase(key))openFolders.insert(key);
        wxString value;for(auto& f:openFolders)value+=(value.empty()?"":"\t")+utf(f);
        if(value.empty())settings.DeleteEntry(foldersKey());else settings.Write(foldersKey(),value);
        settings.Flush();
        drawFiles();
    }
    void drawFiles(){
        std::vector<Row> rows;fileRows.clear();int sel=-1;
        auto heading=[&](const char* h){rows.push_back({h,"",true});fileRows.push_back({});};
        heading("DOCUMENTS");
        for(auto& f:project->documents){
            if(f==file)sel=int(rows.size());
            rows.push_back({label(f),"",false,true,!isText(f)});fileRows.push_back({f});
        }
        heading("FILES");
        struct Folder {std::map<std::string,Folder,NaturalLess> folders;std::vector<fs::path> files;int count=0;};
        Folder tree;
        for(auto& f:project->files){
            if(*f.begin()==".goatex"||std::find(project->documents.begin(),project->documents.end(),f)!=project->documents.end())continue;
            auto* node=&tree;
            for(auto part=f.begin();std::next(part)!=f.end();++part){node=&node->folders[part->u8string()];++node->count;}
            node->files.push_back(f);
        }
        auto add=[&](auto& self,const Folder& node,const fs::path& prefix,int depth)->void{
            for(auto& [name,child]:node.folders){
                auto path=prefix/fs::u8path(name);
                bool open=openFolders.count(path.generic_u8string());
                bool current=!file.empty()&&file.generic_u8string().rfind(path.generic_u8string()+"/",0)==0;
                rows.push_back({utf(name),wxString::Format("%d",child.count),false,false,false,false,depth,true,open,current});
                fileRows.push_back({path,true});
                if(open)self(self,child,path,depth+1);
            }
            auto names=node.files;
            std::sort(names.begin(),names.end(),[](auto& a,auto& b){return NaturalLess{}(a.filename().u8string(),b.filename().u8string());});
            for(auto& f:names){
                if(f==file)sel=int(rows.size());
                rows.push_back({label(f.filename()),"",false,false,!isText(f),false,depth});fileRows.push_back({f});
            }
        };
        add(add,tree,{},0);
        files->update(std::move(rows),sel);
    }
    void drawHistory(){
        auto& h=project->history;branchButton->SetLabel(utf(h.loaded?h.branch:"...")+"  v");branchButton->Refresh();
        changeTitle->SetLabel(h.changes.empty()?"CHANGES":wxString::Format("CHANGES (%zu)",h.changes.size()));
        wxString paths;int count=0;for(auto& c:h.changes){if(count++==7){paths+="...";break;}paths+=utf(c.code)+"   "+label(c.file)+"\n";}
        if(paths.empty())paths="No uncommitted changes.";else paths.Trim();
        changeFiles->SetLabel(paths);changeFiles->SetFont(font(13,false,!h.changes.empty()));
        commitButton->Enable(!h.changes.empty());push->Enable(h.remote);pull->Enable(h.remote);
        showComparisonStatus();
        std::vector<Row> rows;
        const auto checkedOut=head();
        const auto start=baseRev.empty()?checkedOut:baseRev;
        const auto finish=endRev.empty()?checkedOut:endRev;
        // Git emits children before their parents. Propagate both endpoints
        // backwards so unrelated branches and shared ancestors stay unmarked.
        std::map<std::string,int> ancestry;
        ancestry[start]|=1;ancestry[finish]|=2;
        auto visible=[&](const std::string& id){
            return std::any_of(h.graph.begin(),h.graph.end(),[&](const Commit& c){return c.hash==id;});
        };
        bool range=visible(start)&&visible(finish);
        GitGraph graph;
        int from=-1,to=-1;
        for(const auto& c:h.graph){
            int sides=ancestry[c.hash];
            for(const auto& parent:c.parents)ancestry[parent]|=sides;
            if(c.hash==start)from=int(rows.size());
            if(c.hash==endRev)to=int(rows.size());
            bool marked=c.hash==start||c.hash==endRev||(range&&(sides==1||sides==2));
            auto info=(c.hash==checkedOut?"HEAD · ":"")+c.shortId+" · "+c.author+" · "+c.age;
            rows.push_back({utf(c.subject),utf(info),false,marked,false,c.local});
            rows.back().graph=graph.add(c.hash,c.parents);
            rows.back().branches=utf(c.branches);
        }
        history->lanes=graph.width();
        if(rows.empty())rows.push_back({"No commits yet.","",false,false,true});
        history->from=from;history->to=to;
        history->update(std::move(rows),to>=0?to:from);right->Layout();root->Layout();
    }
    const std::string& oldFile(const std::string& rev,const fs::path& f){
        auto key=std::make_pair(rev,f);auto it=blobs.find(key);if(it!=blobs.end())return it->second;
        if(rev.empty())return blobs[key];
        auto res=git(project->folder,{"show",utf(rev+":./"+f.generic_u8string())});
        return blobs[key]=res.code?"":res.output;
    }
    void setChanges(bool enabled){
        showMarks=enabled;settings.Write("changes",enabled);settings.Flush();
        marksButton->on(enabled);showComparisonStatus();right->Layout();updateMenus();arrangePages();
    }
    bool customComparison() const {return !baseRev.empty()||!endRev.empty();}
    void showComparisonStatus(){
        const bool banner=customComparison()&&!gitShown&&showingDoc();
        stat->Show(!banner&&showingDoc());baseButton->Show(banner);
        if(!project||!project->history.repository)return;
        const bool available=!project->history.commits.empty();
        auto from=baseRev.empty()?(available?"HEAD":"Empty tree"):baseRev.substr(0,7);
        auto to=endRev.empty()?"Working copy":endRev.substr(0,7);
        compareFrom->SetLabel(utf(from+"  ▾"));compareTo->SetLabel(utf(to+"  ▾"));
        compareFrom->SetToolTip(utf(baseRev.empty()?"Start at the checked-out commit":"Start at "+baseRev));
        compareTo->SetToolTip(utf(endRev.empty()?"Include staged and unstaged edits":"End at "+endRev));
        compareFrom->Enable(available);compareTo->Enable(available);
        compareFrom->on(!baseRev.empty());compareTo->on(!endRev.empty());
        resetComparison->Enable(customComparison());
        compareHint->SetLabel(!showMarks?"Highlights off":!available?"No commits to compare":
                              "Drag From or To. Shift-click sets To.");
        if(banner){baseButton->SetLabel(utf(from+" → "+to+"  ×"));baseButton->on(true);}
    }
    void chooseRevision(bool end){
        if(!project)return;
        // A popup runs a nested event loop. Keep the IDs that were shown
        // even if the Git watcher refreshes the log before the user chooses.
        const auto commits=project->history.graph;
        const auto& current=end?endRev:baseRev;
        wxMenu menu;
        constexpr int first=4000;
        menu.AppendCheckItem(first,end?"Working copy":"HEAD (checked-out commit)")->Check(current.empty());
        menu.AppendSeparator();
        for(size_t n=0;n<commits.size();++n){
            const auto& c=commits[n];
            wxString title=utf(c.subject);
            if(!c.branches.empty())title="["+utf(c.branches)+"] "+title;
            if(title.size()>64)title=title.Left(63)+utf("…");
            title.Replace("&","&&");title.Replace("\t"," ");
            menu.AppendCheckItem(first+1+int(n),utf(c.shortId)+"   "+title)->Check(c.hash==current);
        }
        auto button=end?compareTo:compareFrom;
        int choice=button->GetPopupMenuSelectionFromUser(menu,{0,button->GetSize().y});
        if(choice<first||choice>first+int(commits.size()))return;
        auto rev=choice==first?std::string{}:commits[choice-first-1].hash;
        selectComparison(end?baseRev:rev,end?rev:endRev);
    }
    void compare(bool currentOnly=false){
        if(!currentOnly)marks.clear();
        const auto from=baseRev.empty()?head():baseRev;
        if(project->history.repository&&project->history.loaded){
            std::set<fs::path> paths{file};
            if(!currentOnly){
                paths.insert(editedSources.begin(),editedSources.end());
                for(auto& change:project->history.changes)paths.insert(change.file);
                if(customComparison())for(auto& page:pages)for(auto& item:page.items)
                    if(!item.source.file.empty())paths.insert(item.source.file.lexically_normal());
            }
            for(auto& path:paths){
                if(!isTex(path)||std::find(project->files.begin(),project->files.end(),path)==project->files.end())continue;
                auto work=textOf(path);
                const auto& before=oldFile(from,path);
                const auto& after=endRev.empty()?work:oldFile(endRev,path);
                auto [it,inserted]=comparisons.try_emplace(path);
                auto& c=it->second;
                bool changed=inserted||c.from!=from||c.to!=endRev;
                // Refresh Git's patch on a new selection or after autosave.
                // Publishing a preview must only remap the cached comparison.
                bool pending=(path==file&&dirty)||(disk.due&&disk.file==path);
                bool saved=!currentOnly&&!pending;
                // A user may select a new range between a key and its disk write.
                const auto& snapshot=changed&&pending?bytes(project->folder/path):work;
                if(changed||(saved&&endRev.empty()&&c.diff.target!=work))
                    c.diff.read(project->folder,path,from,endRev,before,endRev.empty()?snapshot:after);
                if(!endRev.empty()&&(changed||(saved&&c.projection.target!=work)))
                    c.projection.read(project->folder,path,endRev,{},after,snapshot);
                c.from=from;c.to=endRev;
                marks[path]=compareText(before,after,work,c.diff,c.projection);
            }
            placeDeletions();
        }
        ribbon->Layout();canvas->Refresh();
    }
    // Keep both a live comparison and an A -> B comparison aligned with the
    // editable document while TeX catches up. Never invoke Git on a keystroke.
    void updateLiveMarks(const std::string& work){
        auto it=comparisons.find(file);
        if(it==comparisons.end())return;
        const auto& c=it->second;
        const auto& before=blobs.at({c.from,file});
        const auto& after=c.to.empty()?work:blobs.at({c.to,file});
        marks[file]=compareText(before,after,work,c.diff,c.projection);
    }
    void selectComparison(std::string from,std::string to){
        baseRev=std::move(from);endRev=std::move(to);
        showMarks=true;marksButton->on(true);updateMenus();drawHistory();compare();
    }
    void pickCommit(int n,bool end){
        if(!project||size_t(n)>=project->history.graph.size())return;
        auto h=project->history.graph[n].hash;
        if(end)selectComparison(baseRev,h==endRev?"":h);
        else selectComparison(h==baseRev&&endRev.empty()?"":h,{});
    }
    void commitMenu(wxContextMenuEvent& e){
        const bool keyboard=e.GetPosition()==wxDefaultPosition;
        auto pt=keyboard?wxDefaultPosition:history->ScreenToClient(e.GetPosition());
        int n=keyboard?history->selected:history->VirtualHitTest(pt.y);
        if(!project||size_t(n)>=project->history.graph.size())return;
        if(keyboard)pt=history->GetItemRect(n).GetBottomLeft();
        // The log can refresh while the native menu is open.
        const auto hash=project->history.graph[n].hash;
        enum {FromHere=3300,UntilHere};
        wxMenu menu;
        menu.Append(FromHere,"Display changes &from here");
        menu.Append(UntilHere,"Display changes &until here");
        switch(history->GetPopupMenuSelectionFromUser(menu,pt)){
        case FromHere:selectComparison(hash,endRev);break;
        case UntilHere:selectComparison(baseRev,hash);break;
        }
    }
    std::string head() const {
        return project->history.commits.empty()?std::string{}:project->history.commits.front().hash;
    }
    void refreshGit(){
        if(!project)return;
        // Keep the current menu and comparison usable until Git has finished.
        History next;next.read(project->folder);
        if(!next.repository)return;
        project->history=std::move(next);
        comments.setHead(head());blobs.clear();comparisons.clear();drawHistory();compare();updateMenus();
    }
    void updateComments(){
        int count=comments.openCount();
        commentsButton->SetLabel(count?wxString::Format("Comments (%d)",count):wxString("Comments"));
        commentsButton->Refresh();markComments();
    }
    void saveComments(){
        if(comments.dirty()&&comments.save())gitTimer.StartOnce(250);
        updateComments();
    }
    void mapComments(const fs::path& path,const std::string& text,int at,int removed,int inserted){
        if(comments.hasFile(path))comments.edit(path,text,at,removed,inserted);
        commentCard->mapDraft(path,text,at,removed,inserted);
    }
    void finishCommentErase(){
        if(!commentErase)return;
        auto change=std::move(*commentErase);commentErase.reset();
        mapComments(change.file,change.text,change.start,change.length,0);
    }
    void commentChange(int at,int delta){
        // ReplaceTarget reports a deletion and insertion synchronously.
        // Map them together, as one CodeMirror ChangeSet would, so replacing
        // every character of a quote doesn't collapse it to a point.
        int removed=0;
        if(delta>0&&commentErase&&commentErase->file==file&&commentErase->start==at){
            removed=commentErase->length;commentErase.reset();
        }else finishCommentErase();
        if(delta<0){
            commentErase=Erasure{file,str(source->GetText()),at,-delta};
            CallAfter([this]{safely([&]{finishCommentErase();});});
        }else mapComments(file,str(source->GetText()),at,removed,delta);
    }
    // The Comments button shows or hides every comment: highlights, markers and cards.
    void showComments(bool visible){
        if(!project)return;
        commentsShown=visible;settings.Write("comments",visible);
        if(!visible)commentCard->fold();
        layout();markComments();
    }
    void markComments(){canvas->Refresh(false);markSource();placeCard();}
    // The open file's comments in the source: a shade over the text, a marker in the margin.
    enum {CommentShade=8,ActiveShade=9};
    void markSource(){
        int length=source->GetTextLength();
        for(int i:{CommentShade,ActiveShade}){source->SetIndicatorCurrent(i);source->IndicatorClearRange(0,length);}
        for(int m=0;m<3;++m)source->MarkerDeleteAll(m);
        bool any=false;
        if(commentsShown&&project&&!file.empty()){
            auto shade=[&](int a,int b,bool active){
                a=std::clamp(a,0,length);b=std::clamp(b,a,length);
                source->SetIndicatorCurrent(active?ActiveShade:CommentShade);
                source->IndicatorFillRange(a,std::max(b-a,a<length?1:0));
            };
            for(const auto& t:comments.threads()){
                if(t.file!=file)continue;
                bool active=t.id==commentCard->activeId();
                if(!t.resolved||active)shade(t.from,t.to,active);
                source->MarkerAdd(source->LineFromPosition(std::clamp(t.from,0,length)),active?1:t.resolved?2:0);
                any=true;
            }
            if(commentCard->composing()&&commentCard->draft()->file==file)shade(commentCard->draft()->from,commentCard->draft()->to,true);
        }
        source->SetMarginWidth(1,any?18:0);
    }
    // The comment shown at a source position or on a source line.
    std::string commentAtSource(int pos){
        for(const auto& t:comments.threads()){
            if(t.file!=file||(t.resolved&&t.id!=commentCard->activeId()))continue;
            if(t.to>t.from?(pos>=t.from&&pos<t.to):pos==t.from)return t.id;
        }
        return {};
    }
    std::string commentOnLine(int line){
        for(const auto& t:comments.threads())
            if(t.file==file&&source->LineFromPosition(std::clamp(t.from,0,source->GetTextLength()))==line)return t.id;
        return {};
    }
    std::string commentAtCanvas(const wxPoint& pt){
        auto at=canvas->CalcUnscrolledPosition(pt);
        for(const auto& p:pins)if(p.rect.Contains(at))return p.id;
        for(const auto& b:commentBoxes)if(b.rect.Contains(at))return b.id;
        return {};
    }
    // The mouse over a comment shows its card at once; it folds a moment after the mouse leaves,
    // unless the mouse went into the card, it was clicked, or something is typed in it.
    void hoverComment(const std::string& id,Where where){
        if(!commentsShown||commentCard->composing())return;
        if(!id.empty()){
            foldTimer.Stop();
            if(id==commentCard->activeId()&&where==commentCard->where())return;
            if(commentCard->open()&&commentCard->busy())return;
            commentCard->showThread(id,where,true);markComments();
        }else if(commentCard->open()&&commentCard->peeking()&&!foldTimer.IsRunning())foldTimer.StartOnce(450);
    }
    void foldLater(){
        if(!commentCard->open()||!commentCard->peeking())return;
        if(commentCard->hovered()||commentCard->busy()){foldTimer.StartOnce(300);return;}
        commentCard->fold();
    }
    // A marker clicked: its card stays open; clicked again, it folds.
    void openThread(const std::string& id,Where where){
        foldTimer.Stop();
        if(commentCard->activeId()==id&&commentCard->where()==where){
            if(commentCard->peeking())commentCard->keep();else commentCard->fold();
            return;
        }
        commentCard->showThread(id,where,false);markComments();
    }
    struct CommentMark {std::string id;std::vector<PageBox> lines;bool active=false,resolved=false,draft=false;int count=0;};
    struct PagePin {std::string id;double x,y,w;bool active,resolved,draft;int count;};
    // Page n's comments: each line of commented text, and the markers beside them (sheet pixels).
    std::vector<PagePin> pageComments(size_t n,double k,double width,std::vector<CommentMark>* lines=nullptr){
        std::vector<CommentMark> marks;
        const auto& page=displayPage(n);
        auto add=[&](const std::string& id,int a,int b,bool active,bool resolved,bool draft,int count){
            CommentMark m{id,{},active,resolved,draft,count};
            std::map<int,PageBox> rows;
            for(const auto& i:page.items){
                if(i.source.file!=file||!i.character())continue;
                auto span=predicting(n)?i.source:liveSpan(i.source,pageChanges[n]);
                int s=span.offset,e=s+std::max(1,span.length);
                if(b>a?(e<=a||s>=b):(s>a||e<a))continue;
                auto font=page.fonts.find(i.font);if(font==page.fonts.end())continue;
                double size=font->second.size;
                PageBox r{n,i.x,i.y-size*.82,i.x+painter->advance(page,i),i.y+size*.22};
                auto [it,fresh]=rows.emplace(int(std::round(i.y)),r);
                if(!fresh){
                    auto& l=it->second;l.x0=std::min(l.x0,r.x0);l.x1=std::max(l.x1,r.x1);
                    l.y0=std::min(l.y0,r.y0);l.y1=std::max(l.y1,r.y1);
                }
            }
            for(auto& [y,box]:rows)m.lines.push_back(box);
            if(!m.lines.empty())marks.push_back(std::move(m));
        };
        if(commentsShown&&!file.empty()){
            for(const auto& t:comments.threads())
                if(t.file==file)add(t.id,t.from,t.to,t.id==commentCard->activeId(),t.resolved,false,1+int(t.replies.size()));
            if(commentCard->composing()&&commentCard->draft()->file==file)add({},commentCard->draft()->from,commentCard->draft()->to,true,false,true,0);
        }
        if(marks.empty())return {};
        double right=0;
        for(const auto& i:page.items)if(i.kind=='c'||i.kind=='C')right=std::max(right,i.x+painter->advance(page,i));
        double left=std::min(width-26,std::max(4.,right*k+8));
        std::vector<PagePin> placed;
        for(const auto& m:marks)placed.push_back({m.id,left,m.lines.front().y0*k,m.count>1?32.:22.,m.active,m.resolved,m.draft,m.count});
        std::stable_sort(placed.begin(),placed.end(),[](auto& a,auto& b){return a.y<b.y;});
        double last=-99;
        for(auto& p:placed){p.y=std::max({2.,p.y-2,last+22});last=p.y;}
        if(lines)*lines=std::move(marks);
        return placed;
    }
    // The open card beside its marker: on the pages, or at its line in the source.
    void placeCard(){
        if(!commentCard||!commentCard->open())return;
        std::string id=commentCard->composing()?std::string():commentCard->activeId();
        if(commentCard->where()==Where::Page){
            if(!pagesShown()||sheets.empty()){
                if(commentCard->composing()&&sourceShown()){commentCard->showNew(*commentCard->draft(),Where::Source);placeCard();}
                else commentCard->fold();
                return;
            }
            for(size_t n=0;n<sheets.size()&&n<pages.size();++n){
                const auto& sheet=sheets[n];
                for(const auto& p:pageComments(n,sheet.scale,sheet.w)){
                    if(p.id!=id||p.draft!=commentCard->composing())continue;
                    int w=std::min(300,int(sheet.w)-12);
                    int x=std::clamp(int(p.x+22-w),6,std::max(6,int(sheet.w)-w-6)),y=int(p.y+22);
                    commentCard->place(canvas,canvas->CalcScrolledPosition(wxPoint(int(sheet.x)+x,int(sheet.y)+y)),w);
                    return;
                }
            }
            // Not on any page (the preamble, say): a new comment's card goes to the source.
            if(commentCard->composing()&&sourceShown()){commentCard->showNew(*commentCard->draft(),Where::Source);placeCard();}
            else if(commentCard->composing())commentCard->place(canvas,{12,12},std::min(300,canvas->GetClientSize().x-24));
            else commentCard->fold();
            return;
        }
        if(!sourceShown()){commentCard->fold();return;}
        const auto* t=comments.find(id);
        int from=commentCard->composing()?commentCard->draft()->from:t?t->from:0;
        from=std::clamp(from,0,source->GetTextLength());
        int line=source->LineFromPosition(from);
        auto at=source->PointFromPosition(source->PositionFromLine(line));
        // A child of the source control: its painting leaves the card alone.
        int w=std::min(320,std::max(160,source->GetClientSize().x-48));
        int x=source->GetClientSize().x-w-6;
        int y=std::clamp(at.y+source->TextHeight(line)+2,0,std::max(0,source->GetClientSize().y-60));
        commentCard->place(source,{x,y},w);
    }
    void startComment(){
        if(!project||file.empty()||!isText(file)||!flush())return;
        auto anchor=captureComment(file,str(source->GetText()),source->GetSelectionStart(),source->GetSelectionEnd());
        if(!commentsShown){commentsShown=true;settings.Write("comments",true);layout();}
        foldTimer.Stop();
        auto where=!pagesShown()?Where::Source:!sourceShown()?Where::Page:pageFocus?Where::Page:Where::Source;
        commentCard->showNew(std::move(anchor),where);
        markComments();
    }
    // The commented text selected: on the page in the Document view, else in the source.
    void jumpComment(const std::string& id){
        auto t=comments.find(id);
        if(!t||!project)return;
        auto path=t->file;
        if(std::find(project->files.begin(),project->files.end(),path)==project->files.end()||
           !isText(path)||path==".goatex/comments.json"){
            report("The commented file is unavailable.");return;
        }
        if(file!=path)selectFile(path,true);
        t=comments.find(id);
        if(!t||file!=path)return;
        int a=std::clamp(t->from,0,source->GetTextLength());
        int b=std::clamp(t->to,a,source->GetTextLength());
        endGesture();hideElement();generated=false;generatedPosition.reset();preferredX.reset();
        bool onPage=false;
        if(view==View::Document&&showingDoc()&&valid){
            selectOnPage(a,b);
            prepareStops();
            auto it=std::lower_bound(stops.begin(),stops.end(),a,[](const Stop& s,int n){return s.offset<n;});
            if(it!=stops.end()&&it->offset<=b){revealStop(*it);onPage=true;}
        }
        if(onPage){pageFocus=true;caret=Span{file,a,b-a};inputClip->Show();ime->SetFocus();}
        else showSource(file,a,b);
        canvas->Refresh(false);
    }
    void note(const wxString& msg){gitNote->SetLabel(msg);gitNote->Wrap(245);gitNote->Show(!msg.empty());right->Layout();}
    void commit(){
        if(!project||!flush())return;
        auto msg=message->content();if(msg.Strip().empty()){message->SetFocus();note("Enter a commit message.");return;}
        auto add=git(project->folder,{"add","-A","--","."});
        auto result=add.code?add:git(project->folder,{"commit","-m",msg,"--","."});
        if(result.code)note(utf(result.error));
        else{note(project->history.remote?"Committed locally. Push to publish.":"Committed.");message->reset();}
        refreshGit();
    }
    void syncRepo(bool send){
        if(!project||!flush())return;
        if(!send&&(engine||exporter)){note("Wait for typesetting to finish before pulling.");return;}
        auto r=syncRepository(this,project->folder,send);
        if(!r.code&&!send){auto dir=project->folder;open(dir);}
        note(r.code?utf(r.error):send?"Pushed.":"Pulled.");refreshGit();
    }
    void branches(){
        if(!project||!flush()||engine)return;
        wxMenu menu;std::string row;std::istringstream lines(git(project->folder,{"branch","--format=%(refname:short)"}).output);
        std::vector<wxString> branches;while(std::getline(lines,row)){branches.push_back(utf(row));menu.Append(1000+branches.size(),utf(row));}
        menu.AppendSeparator();menu.Append(990,"New branch...");
        int choice=GetPopupMenuSelectionFromUser(menu);
        if(choice==wxID_NONE)return;
        std::vector<wxString> args={"switch"};
        if(choice==990){auto name=wxGetTextFromUser("Branch name","New branch","",this);if(name.empty())return;args.push_back("-c");args.push_back(name);}
        else{args.push_back("--");args.push_back(branches.at(choice-1001));}
        auto r=git(project->folder,args);
        if(r.code)note(utf(r.error));else {auto dir=project->folder;open(dir);}
    }
    void selectFile(const fs::path& f,bool activate){
        endGesture();
        if(f.empty()||!isText(f)||!flush())return;
        hideElement();stopsReady=false;
        bool doc=activate&&std::find(project->documents.begin(),project->documents.end(),f)!=project->documents.end()&&project->entry!=f;
        if(doc){
            project->entry=f;pages.clear();sheets.clear();valid=false;++revision;
            // Relative image names can resolve differently in another entry.
            painter=std::make_unique<Painter>();canvas->Scroll(0,0);
        }
        if(file!=f){
            closeFind(false);
            generatedPosition.reset();
            preferredX.reset();
            auto raw=bytes(project->folder/f);auto value=wxString::FromUTF8(raw.data(),raw.size());
            if(!raw.empty()&&value.empty()){report("This file is not UTF-8 text.");return;}
            loading=true;
            if(!file.empty()&&(source->CanUndo()||source->CanRedo())){
                auto doc=source->GetDocPointer();
                source->AddRefDocument(doc);
                savedDocuments.emplace(file,SavedDocument{doc,std::move(figures)});
            }
            auto saved=savedDocuments.find(f);
            const bool restored=saved!=savedDocuments.end();
            if(restored){
                source->SetDocPointer(saved->second.doc);
                source->ReleaseDocument(saved->second.doc);
                figures=std::move(saved->second.figures);
                savedDocuments.erase(saved);
            }else if(!file.empty())source->SetDocPointer(nullptr);
            file=f;baseline=raw;source->SetReadOnly(false);
            if(!restored||source->GetText()!=value){
                figures.clear();source->SetText(value);source->EmptyUndoBuffer();
            }
            source->SetSavePoint();styleSource();
            source->SetEOLMode(raw.find("\r\n")!=raw.npos?wxSTC_EOL_CRLF:wxSTC_EOL_LF);source->GotoPos(0);loading=false;dirty=false;
            caret.reset();pageFocus=false;inputClip->Hide();filename->SetLabel(label(f));filename->GetParent()->Layout();
        }
        if(commentCard->open()){
            auto* t=comments.find(commentCard->activeId());
            if((t&&t->file!=file)||(commentCard->composing()&&commentCard->draft()->file!=file))commentCard->fold();
        }
        markComments();
        drawFiles();layout();compare();if(activate&&(!doc||view!=View::Document))source->SetFocus();
        if(doc)compile();
    }
    // where the paragraph around byte x starts (after the blank line before it), and the checkpoint
    // for it: before the blank lines in front of it (texworker.js paraStart, paraHint)
    static size_t paraStart(const std::string& b,size_t x){
        for(size_t i=std::min(x,b.size());i-->1;){
            if(b[i]!='\n')continue;
            size_t j=i;
            while(j>0&&(b[j-1]==' '||b[j-1]=='\t'||b[j-1]=='\r'))--j;
            if(j>0&&b[j-1]=='\n')return i+1;
        }
        return 0;
    }
    static size_t paraHint(const std::string& b,size_t k){
        for(;;){
            if(k==0)return 0;
            size_t a=k-1;while(a>0&&b[a-1]!='\n')--a;
            bool blank=true;
            for(size_t q=a;q<k;++q)if(b[q]!=' '&&b[q]!='\t'&&b[q]!='\r'&&b[q]!='\n'){blank=false;break;}
            if(!blank)return k;
            k=a;
        }
    }
    // A keystroke's text goes to TeX at once; to the file itself a moment later (writing it holds
    // the UI thread ~6 ms, while TeX's page comes): disk.due until then. Every other flush() writes it.
    struct {bool due=false;fs::path file;std::string original,content;int retries=0;} disk;
    bool writeDisk(){
        if(!disk.due||!project)return true;
        diskTimer.Stop();
        try{
            project->save(disk.file,disk.original,disk.content);trace("saved");
            disk.due=false;disk.retries=0;
            return true;
        }catch(const SaveAccessError& e){
            if(disk.retries<4){diskTimer.StartOnce(100<<disk.retries++);report("Waiting to save "+label(disk.file));}
            else report(utf(e.what()));
            return false;
        }catch(const std::exception& e){report(utf(e.what()));return false;}
    }
    bool flush(bool later=false){
        saveTimer.Stop();if(!project)return true;
        try{
            finishCommentErase();
            if(!dirty){if(comments.dirty())saveComments();return writeDisk();}
            trace("save");auto content=str(source->GetText());
            // TeX first (it reads the mirror), then the file itself
            queuedSources[file]=content;
            editedSources.insert(file);
            // A progressive pass can put the edited paragraph on screen well
            // before the last page arrives. Mark it from the in-memory text
            // against the cached checkout, without waiting for disk or Git.
            if(showMarks)updateLiveMarks(content);
            if(!project->entry.empty()){
                size_t at=0;const size_t n=std::min(baseline.size(),content.size());
                while(at<n&&baseline[at]==content[at])++at;
                paraEdit={file,at,paraHint(content,paraStart(content,at)),revision};
                compile();
            }
            if(disk.due&&disk.file!=file&&!writeDisk())return false;
            if(!disk.due){disk.original=baseline;disk.file=file;disk.retries=0;}
            disk.content=content;disk.due=true;
            if(later)diskTimer.StartOnce(150);
            else if(!writeDisk())return false;
            // A Scintilla save point after every autosave splits native typing
            // into one undo step per character. baseline tracks disk state.
            baseline=std::move(content);saveRetries=0;dirty=false;report("saved");
            gitTimer.StartOnce(700);
            if(comments.dirty()){saveComments();commentCard->refresh();}
            return true;
        }catch(const std::exception& e){report(utf(e.what()));return false;}
    }
    void external(){
        if(!project||file.empty()||dirty||disk.due||engine||exporter)return;
        auto& history=project->history;
        bool moved=history.loaded&&history.repository&&history.lastHead!=history.headStamp();
        if(!IsActive()&&!moved)return;
        if(comments.refresh()){updateComments();commentCard->refresh();}
        // An external checkout or editor can change a chapter while another
        // source has focus. Read changed files only, and never write them back.
        for(auto& [path,stamp]:project->texTimes){
            std::error_code ec;
            auto diskPath=project->folder/path;
            auto time=fs::last_write_time(diskPath,ec);
            if(ec||time==stamp||queuedSources.count(path))continue;
            if(path!=file&&fs::is_regular_file(diskPath)&&!fs::is_symlink(diskPath)&&within(project->folder,diskPath)){
                auto actual=bytes(diskPath);
                if(actual!=bytes(project->mirror/path))queuedSources[path]=std::move(actual);
            }
            stamp=time;
        }
        if(fs::is_regular_file(project->folder/file)){
            auto actual=bytes(project->folder/file);
            if(actual!=baseline){
                endGesture();hideElement();stopsReady=false;
                auto pos=source->GetCurrentPos();loading=true;source->SetText(utf(actual));
                source->EmptyUndoBuffer();source->GotoPos(std::min(pos,source->GetTextLength()));loading=false;
                if(findBar.bar->IsShown())scanFind(source->GetCurrentPos(),false);
                figures.clear();baseline=actual;queuedSources[file]=actual;
                if(comments.reanchor(file,actual)){updateComments();commentCard->refresh();}
            }
        }
        if(!queuedSources.empty()&&!project->entry.empty()){
            ++revision;valid=false;report("updated from disk");compile();gitTimer.StartOnce(350);
        }
        if(moved)refreshGit();
    }
    void clonePaper(){
        endGesture();
        if(!flush())return;
        if(engine||exporter){report("Wait for typesetting to finish.");return;}
        auto base=pathOf(wxStandardPaths::Get().GetDocumentsDir());
        if(project&&project->folder.parent_path()!=bin/"examples")base=project->folder.parent_path();
        auto folder=openRepository(this,base);
        if(folder.empty())return;
        gitShown=true;
        open(folder);
    }
    void newPaper(){
        endGesture();
        if(!flush())return;
        if(engine||exporter){report("Wait for typesetting to finish.");return;}
        showStart(true);
    }
    // Where a new paper goes by default: beside the open one, else in Documents.
    // A shell started in a paper should open that paper. Avoid
    // recursively indexing a home or install folder on a GUI launch.
    static fs::path texFolderHere(){
        std::error_code ec;
        auto cwd=fs::current_path(ec);
        if(ec)return {};
        fs::directory_iterator it(cwd,ec),end;
        for(;!ec&&it!=end;it.increment(ec)){
            if(!isTex(it->path()))continue;
            std::error_code entryError;
            if(it->is_regular_file(entryError)&&!it->is_symlink(entryError))return cwd;
        }
        return {};
    }
    fs::path paperParent(){
        if(project&&project->folder.parent_path()!=bin/"examples")return project->folder.parent_path();
        return pathOf(wxStandardPaths::Get().GetDocumentsDir());
    }
    void showStart(bool on,bool offerBack=true){
        if(on){endGesture();hideElement();closeFind(false);}
        starting=on;
        mainSizer->Show(ribbon,!on);mainSizer->Show(ribbonRule,!on);mainSizer->Show(body,!on);mainSizer->Show(startPage,on);
        if(on){
            startPage->show(recentFolders(),paperParent(),project&&offerBack?label(project->folder.filename()):wxString(),"Version " GOATEX_VERSION);
            SetTitle("GOATeX");
        }else if(project)SetTitle("GOATeX - "+label(project->folder.filename()));
        root->Layout();
        if(on)startPage->focusName();
        updateMenus();
    }
    // The papers opened last, newest first (settings "recent": one folder a line).
    std::vector<fs::path> recentFolders(){
        std::vector<fs::path> list;
        auto add=[&](const fs::path& f){
            std::error_code ec;
            if(f.empty()||!fs::is_directory(f,ec)||f.parent_path()==bin/"examples")return;
            for(auto& g:list)if(g.lexically_normal()==f.lexically_normal())return;
            if(list.size()<8)list.push_back(f);
        };
        for(auto& line:wxSplit(settings.Read("recent",wxString()),'\n','\0'))add(pathOf(line));
        add(pathOf(settings.Read("lastFolder",wxString())));
        return list;
    }
    void rememberFolder(const fs::path& folder){
        if(folder.parent_path()==bin/"examples")return;
        wxString value=label(folder);
        for(auto& f:recentFolders())if(f.lexically_normal()!=folder.lexically_normal())value+="\n"+label(f);
        settings.Write("recent",value);settings.Flush();
        fillRecentMenu();
    }
    void fillRecentMenu(){
        if(!recentMenu)return;
        while(recentMenu->GetMenuItemCount())recentMenu->Destroy(recentMenu->FindItemByPosition(0));
        auto list=recentFolders();
        for(size_t i=0;i<list.size();++i){
            auto text=label(list[i].filename())+"\t"+label(fs::path(list[i]).make_preferred().parent_path());
            recentMenu->Append(CmdRecent+int(i),wxString::Format("&%zu  ",i+1)+label(list[i].filename()))->SetHelp(text);
        }
        if(list.empty())recentMenu->Append(CmdRecent+99,"No recent papers")->Enable(false);
    }
    void setTheme(const wxString& name){theme=name;settings.Write("theme",theme);settings.Flush();applyTheme(true);updateMenus();}
    void menus(){
        auto bar=new wxMenuBar;
        auto file=new wxMenu;
        file->Append(CmdNew,"&New paper...\tCtrl+N","Start a paper from a template");
        file->Append(CmdOpen,"&Open folder...\tCtrl+O","Open a paper's folder");
        file->Append(CmdClone,"Open &repository...","Clone a Git repository into a new folder and open it");
        recentMenu=new wxMenu;file->AppendSubMenu(recentMenu,"Open r&ecent");fillRecentMenu();
        file->AppendSeparator();
        file->Append(CmdSave,"&Save\tCtrl+S");
        file->Append(CmdExport,"&Export PDF...","Typeset the paper to a PDF file");
        file->AppendSeparator();
        file->Append(CmdClose,"&Close paper","Back to the start page");
        file->Append(wxID_EXIT,"E&xit");
        bar->Append(file,"&File");
        auto edit=new wxMenu;
        edit->Append(CmdFind,"&Find...\tCtrl+F");
        edit->Append(CmdReplace,"&Replace...\tCtrl+H");
        edit->AppendSeparator();
        edit->Append(CmdFindNext,"Find &next\tF3");
        edit->Append(CmdFindPrevious,"Find &previous\tShift+F3");
        bar->Append(edit,"&Edit");
        Bind(wxEVT_MENU,[this](wxCommandEvent&){openFind(false);},CmdFind);
        Bind(wxEVT_MENU,[this](wxCommandEvent&){openFind(true);},CmdReplace);
        Bind(wxEVT_MENU,[this](wxCommandEvent&){stepFind(1);},CmdFindNext);
        Bind(wxEVT_MENU,[this](wxCommandEvent&){stepFind(-1);},CmdFindPrevious);
        viewMenu=new wxMenu;
        viewMenu->AppendRadioItem(CmdLatexView,"&LaTeX source");
        viewMenu->AppendRadioItem(CmdDocView,"&Document");
        viewMenu->AppendRadioItem(CmdSplitView,"&Split: source and pages");
        viewMenu->AppendSeparator();
        viewMenu->AppendCheckItem(CmdShowComments,"&Comments");
        viewMenu->AppendCheckItem(CmdShowChanges,"Highlight &changes");
        viewMenu->AppendCheckItem(CmdShowDeleted,"Show &deleted text");
        viewMenu->AppendCheckItem(CmdShowGit,"&Git panel");
        viewMenu->AppendSeparator();
        auto themes=new wxMenu;
        themes->AppendRadioItem(CmdThemeSystem,"&System");themes->AppendRadioItem(CmdThemeLight,"&Light");themes->AppendRadioItem(CmdThemeDark,"&Dark");
        themes->AppendRadioItem(CmdThemeNight,"&Night (dark pages)");
        viewMenu->AppendSubMenu(themes,"&Theme");
        bar->Append(viewMenu,"&View");
        auto preferencesMenu=new wxMenu;
        // Migrate the former LaTeX-only preference without changing its behaviour.
        auto legacy=settings.Read("latexDoubleClick","document");
        bool switches=settings.ReadBool("doubleClickSwitchesView",legacy!="word"&&legacy!="paragraph");
        preferencesMenu->AppendCheckItem(CmdSwitchOnDoubleClick,"&Double-click switches view")->Check(switches);
        auto doubleClick=new wxMenu;
        doubleClick->AppendRadioItem(CmdSelectWord,"Select &word");
        doubleClick->AppendRadioItem(CmdSelectParagraph,"Select &paragraph");
        doubleClick->Check(settings.Read("doubleClickSelection",legacy)=="paragraph"?CmdSelectParagraph:CmdSelectWord,true);
        auto selectionMenu=preferencesMenu->AppendSubMenu(doubleClick,"Double-click &selection");
        selectionMenu->Enable(!switches);
        bar->Append(preferencesMenu,"&Settings");
        auto help=new wxMenu;
        help->Append(CmdUpdates,"Check for &updates...","Open the page with GOATeX's releases");
        help->Append(CmdWebsite,"GOATeX on &GitHub");
        help->AppendSeparator();
        help->Append(wxID_ABOUT,"&About GOATeX");
        bar->Append(help,"&Help");
        SetMenuBar(bar);
        Bind(wxEVT_MENU,[this](wxCommandEvent&){safely([&]{clonePaper();});},CmdClone);
        Bind(wxEVT_MENU,[this](wxCommandEvent&){safely([&]{exportPdf();});},CmdExport);
        Bind(wxEVT_MENU,[this](wxCommandEvent&){safely([&]{if(flush())showStart(true,false);});},CmdClose);
        Bind(wxEVT_MENU,[this](wxCommandEvent&){Close();},wxID_EXIT);
        Bind(wxEVT_MENU,[this](wxCommandEvent&){mode(View::Latex);},CmdLatexView);
        Bind(wxEVT_MENU,[this](wxCommandEvent&){mode(View::Document);},CmdDocView);
        Bind(wxEVT_MENU,[this](wxCommandEvent&){mode(View::Split);},CmdSplitView);
        Bind(wxEVT_MENU,[this](wxCommandEvent&){if(project)showComments(!commentsShown);updateMenus();},CmdShowComments);
        Bind(wxEVT_MENU,[this](wxCommandEvent&){setChanges(!showMarks);},CmdShowChanges);
        Bind(wxEVT_MENU,[this](wxCommandEvent&){
            showDeleted=!(showDeleted&&showMarks);settings.Write("showDeleted",showDeleted);
            placeDeletions();setChanges(showDeleted||showMarks);
        },CmdShowDeleted);
        Bind(wxEVT_MENU,[this](wxCommandEvent&){gitShown=commentsShown||!gitShown;commentsShown=false;settings.Write("git",gitShown);layout();},CmdShowGit);
        Bind(wxEVT_MENU,[this](wxCommandEvent&){setTheme("System");},CmdThemeSystem);
        Bind(wxEVT_MENU,[this](wxCommandEvent&){setTheme("Light");},CmdThemeLight);
        Bind(wxEVT_MENU,[this](wxCommandEvent&){setTheme("Dark");},CmdThemeDark);
        Bind(wxEVT_MENU,[this](wxCommandEvent&){setTheme("Night");},CmdThemeNight);
        Bind(wxEVT_MENU,[this,selectionMenu](wxCommandEvent& e){
            selectionMenu->Enable(!e.IsChecked());
            settings.Write("doubleClickSwitchesView",e.IsChecked());
            settings.Flush();
        },CmdSwitchOnDoubleClick);
        Bind(wxEVT_MENU,[this](wxCommandEvent& e){
            settings.Write("doubleClickSelection",e.GetId()==CmdSelectParagraph?"paragraph":"word");
            settings.Flush();
        },CmdSelectWord,CmdSelectParagraph);
        Bind(wxEVT_MENU,[this](wxCommandEvent&){wxLaunchDefaultBrowser("https://github.com/jcnossen/goatex/releases");},CmdUpdates);
        Bind(wxEVT_MENU,[this](wxCommandEvent&){wxLaunchDefaultBrowser("https://github.com/jcnossen/goatex");},CmdWebsite);
        Bind(wxEVT_MENU,[this](wxCommandEvent&){about();},wxID_ABOUT);
        Bind(wxEVT_MENU,[this](wxCommandEvent& e){
            auto list=recentFolders();size_t i=size_t(e.GetId()-CmdRecent);
            if(i<list.size()){auto f=list[i];safely([&]{openWhenIdle(f);});}
        },CmdRecent,CmdRecent+20);
        updateMenus();
    }
    void updateMenus(){
        auto bar=GetMenuBar();if(!bar||!viewMenu)return;
        bool pv=!starting&&showingDoc(),open=!starting&&project,hasGit=open&&project->history.repository;
        bar->Enable(CmdSave,open);bar->Enable(CmdExport,pv&&!exporter);bar->Enable(CmdClose,open);
        for(int id:{CmdFind,CmdReplace,CmdFindNext,CmdFindPrevious})bar->Enable(id,open&&!file.empty());
        bar->Enable(CmdLatexView,open);bar->Enable(CmdDocView,pv);bar->Enable(CmdSplitView,pv);
        bar->Check(view==View::Split?CmdSplitView:view==View::Latex?CmdLatexView:CmdDocView,true);
        bar->Enable(CmdShowComments,open);bar->Check(CmdShowComments,commentsShown);
        bar->Enable(CmdShowChanges,hasGit&&pv);bar->Check(CmdShowChanges,showMarks);
        bar->Enable(CmdShowDeleted,hasGit&&pv);bar->Check(CmdShowDeleted,showDeleted&&showMarks);
        bar->Enable(CmdShowGit,hasGit);bar->Check(CmdShowGit,gitShown&&!commentsShown);
        bar->Check(theme=="Night"?CmdThemeNight:theme=="Dark"?CmdThemeDark:theme=="Light"?CmdThemeLight:CmdThemeSystem,true);
    }
    void about(){
        wxDialog dialog(this,wxID_ANY,"About GOATeX");
        dialog.SetBackgroundColour(card);
        auto s=new wxBoxSizer(wxVERTICAL);s->AddSpacer(24);
        wxImage goat(label(bin/"goat.png"),wxBITMAP_TYPE_PNG);
        if(goat.IsOk()){
            double k=dialog.GetContentScaleFactor();goat.Rescale(int(72*k),int(72*k),wxIMAGE_QUALITY_HIGH);
            s->Add(new wxStaticBitmap(&dialog,wxID_ANY,wxBitmap(goat,-1,k)),0,wxALIGN_CENTER_HORIZONTAL);
            s->AddSpacer(10);
        }
        auto centred=[&](wxWindow* w,int below){s->Add(w,0,wxALIGN_CENTER_HORIZONTAL|wxLEFT|wxRIGHT,36);s->AddSpacer(below);};
        centred(text(&dialog,"GOATeX",24,true),2);
        centred(text(&dialog,"Version " GOATEX_VERSION ", built " __DATE__,13,false,muted),14);
        centred(text(&dialog,"A LaTeX editor that typesets as you type.",13),14);
        centred(text(&dialog,wxString::FromUTF8("pdfTeX (TeX Live 2026)  \xC2\xB7  PDFium  \xC2\xB7  ")+wxString(wxVERSION_STRING),12,false,muted),10);
        auto link=new wxHyperlinkCtrl(&dialog,wxID_ANY,"github.com/jcnossen/goatex","https://github.com/jcnossen/goatex");
        link->SetFont(font(13));link->SetBackgroundColour(card);
        link->SetNormalColour(accent);link->SetVisitedColour(accent);link->SetHoverColour(accent);
        centred(link,18);
        auto buttons=new wxBoxSizer(wxHORIZONTAL);
        auto licenses=new Button(&dialog,"Licenses",90,[this]{wxLaunchDefaultApplication(label(bin/"licenses"));});
        auto done=new Button(&dialog,"Close",90,[&dialog]{dialog.EndModal(wxID_OK);},0,true);
        buttons->Add(licenses,0,wxRIGHT,8);buttons->Add(done);
        s->Add(buttons,0,wxALIGN_CENTER_HORIZONTAL|wxBOTTOM,22);
        dialog.SetSizerAndFit(s);dialog.CentreOnParent();
        dialog.Bind(wxEVT_CHAR_HOOK,[&dialog](wxKeyEvent& e){if(e.GetKeyCode()==WXK_ESCAPE||e.GetKeyCode()==WXK_RETURN)dialog.EndModal(wxID_OK);else e.Skip();});
        ui::titleBar(&dialog);
        dialog.ShowModal();
    }
    // Open a folder once no pass is running (open() refuses during one): from the start page or
    // the recent menu, where the old paper's pass may still be finishing.
    void openWhenIdle(const fs::path& folder){
        if(!engine&&!exporter){open(folder);return;}
        whenIdle=[this,folder]{open(folder);};
        if(engine&&pid)wxProcess::Kill(pid,wxSIGKILL);
        idleTimer.Start(50);
    }
    void open(fs::path dir){
        endGesture();
        if(engine||exporter){report("Wait for typesetting to finish.");return;}
        if(!flush()||engine)return;
        if(dir.empty()){wxDirDialog dialog(this,"Open a project folder");if(dialog.ShowModal()!=wxID_OK)return;dir=pathOf(dialog.GetPath());}
        trace("open");auto next=std::make_unique<Project>(dir);trace("project read");
        closeFind(false);stopPreamble();stopResident();mirrorEntry={};
        opening=false;
        previewPass={};exportPass={};
        pendingChanges.clear();predicted.reset();
        releaseDocuments();figures.clear();editedSources.clear();deletions.clear();
        project=std::move(next);file.clear();pages.clear();sheets.clear();marks.clear();blobs.clear();comparisons.clear();queuedSources.clear();formatMemo.ok=false;caret.reset();painter=std::make_unique<Painter>();
        baseRev.clear();endRev.clear();dirty=false;valid=false;pageFocus=false;++revision;message->reset();note("");report("");
        commentCard->fold();
        loadFolders();trace("folders");
        safely([&]{comments.open(project->folder,head());});
        updateComments();trace("comments");
        settings.Write("lastFolder",label(project->folder));
        auto name=label(project->folder.filename());SetTitle("GOATeX - "+name);
        fs::path first=project->entry;
        if(first.empty())for(auto& f:project->files)if(isText(f)){first=f;break;}
        hideElement();stopsReady=false;
        if(!first.empty()){selectFile(first,false);trace("file shown");}
        else{loading=true;source->ClearAll();source->SetReadOnly(true);loading=false;filename->SetLabel("");}
        if(starting)showStart(false);
        rememberFolder(project->folder);
        drawFiles();drawHistory();trace("history");compare();layout();trace("compared");
        if(!project->entry.empty())compile();else stat->SetLabel("");
        // Git's history once the first pages are up (finishedPass), or in a few seconds at most.
        if(project->history.repository){if(project->entry.empty())refreshGit();else gitTimer.StartOnce(8000);}
    }
    fs::path executable(const char* name){auto p=bin/name;
#ifdef __WXMSW__
        p+=".exe";
#endif
        return p;
    }
#ifdef __WXMSW__
    static constexpr const char* pathSeparator=";";
#else
    static constexpr const char* pathSeparator=":";
#endif
    void texEnvironment(wxEnvVariableHashMap& vars){
        vars["TEXFORMATS"]=label(bin/"runtime");vars["TEXMFCNF"]=label(bin/"runtime");
        if(!vars.count("GOATEX_TEXMF"))vars["GOATEX_TEXMF"]=label(bin/"runtime"/"texmf");
        vars["shell_escape"]="f";vars["openout_any"]="p";
    }
    // dir: the project's (what was rejected here); cache, shipped: the shared slots.
    struct PreambleOf{fs::path dir,root,cache,shipped;std::string name,text,stamp;bool usable=false;};
    // The main file's preamble, if a format can stand in for it (preamble.h).
    PreambleOf preambleOf(const fs::path& entry){
        PreambleOf pre;
        // GOATEX_PREAMBLE=0: every pass typesets the preamble (for comparisons).
        static const bool off=[]{wxString v;return wxGetEnv("GOATEX_PREAMBLE",&v)&&v=="0";}();
        if(off)return pre;
        pre.dir=project->state/"preamble";pre.root=project->mirror/entry.parent_path();pre.name=entry.filename().u8string();
        if(!preamble::plainName(pre.name)||!fs::is_regular_file(project->mirror/entry))return pre;
        auto text=bytes(project->mirror/entry);
        auto start=preamble::documentStart(text);
        if(!start)return pre;
        pre.text=text.substr(0,*start);
        pre.stamp=preamble::stamp(executable("goatex-engine"),bin/"runtime"/"pdflatex.fmt",entry);
        const auto slot=preamble::slot(pre.text,pre.stamp);
        pre.cache=preamble::cacheRoot()/slot;pre.shipped=bin/"preamble"/slot;
        pre.usable=true;
        return pre;
    }
    // The folder with a format that holds for this preamble here: the user's cache, else the
    // one shipped for a starter. Empty if none, or if the preamble was rejected in this project.
    fs::path preambleFormat(const PreambleOf& pre){
        if(!pre.usable||preamble::rejected(pre.dir,pre.text,pre.stamp))return {};
        const auto format=fs::path(pre.name).stem().u8string()+".fmt";
        for(const auto& dir:{pre.cache,pre.shipped})
            if(fs::is_regular_file(dir/format)&&preamble::ready(dir,pre.root,pre.text,pre.stamp))return dir;
        return {};
    }
    // After a full preview pass: dump the preamble as a format in the background,
    // unless it is already there or did not work before.
    void buildPreamble(){
        // (a pass this short gains nothing: loading the larger format costs about as much)
        if(preambler||fastPass||passMs<400||closing||!project||project->entry.empty())return;
        const auto entry=project->entry;
        auto pre=preambleOf(entry);
        if(!pre.usable||preamble::rejected(pre.dir,pre.text,pre.stamp)||!preambleFormat(pre).empty())return;
        // Built in a folder of its own, then moved to its slot (preambleBuilt): another
        // window may be building or loading the same preamble's.
        static int builds=0;
        auto dir=preamble::cacheRoot()/("build-"+std::to_string(wxGetProcessId())+"-"+std::to_string(++builds));
        std::error_code ec;fs::remove_all(dir,ec);fs::create_directories(dir,ec);
        if(ec)return;
        wxExecuteEnv env;wxGetEnvMap(&env.env);auto& vars=env.env;
        env.cwd=label(pre.root);
        texEnvironment(vars);
        // Positions on, as in a preview pass, so the format keeps the preamble's.
        vars["GTX_SERVE"]=label(dir);vars["GTX_DL"]="1";
        std::vector<wxString> args={label(executable("goatex-engine"))};
        for(auto& arg:preamble::dumpArguments(pre.name,dir))args.push_back(arg);
        std::vector<const wchar_t*> argv;for(auto& arg:args)argv.push_back(arg.wc_str());argv.push_back(nullptr);
        auto proc=std::make_unique<wxProcess>(this,Preamble);
        long child=wxExecute(argv.data(),wxEXEC_ASYNC|wxEXEC_HIDE_CONSOLE,proc.get(),&env);
        if(child<=0){fs::remove_all(dir,ec);return;}
        preambler=proc.release();preamblePid=child;
        preambleEntry=entry;preambleDir=dir;preambleSlot=pre.cache;preambleProject=project->state;
        preambleText=pre.text;preambleStamp=pre.stamp;
    }
    void preambleBuilt(wxProcessEvent& e){
        delete preambler;preambler=nullptr;preamblePid=0;formatMemo.ok=false;
        if(closing){if(!engine&&!exporter)Destroy();return;}
        std::error_code ec;
        if(!project||preambleProject!=project->state||project->entry!=preambleEntry){fs::remove_all(preambleDir,ec);return;}
        auto pre=preambleOf(preambleEntry);
        // The preamble changed while it was dumped: the next full pass tries again.
        if(!pre.usable||pre.text!=preambleText||pre.stamp!=preambleStamp){fs::remove_all(preambleDir,ec);return;}
        const auto stem=preambleEntry.stem().u8string();
        if(e.GetExitCode()!=0||!fs::is_regular_file(preambleDir/(stem+".fmt"))||
           !preamble::record(preambleDir,pre.root,bin/"runtime",stem,preambleEntry,pre.text,pre.stamp)){
            fs::remove_all(preambleDir,ec);preamble::reject(pre.dir,pre.text,pre.stamp);return;
        }
        preamble::install(preambleDir,preambleSlot);
    }
    // A pass that loaded the preamble format failed because of it, not because of the document.
    bool fastPassBroke(){
        auto log=project->state/(runEntry.stem().u8string()+".log");
        if(!fs::is_regular_file(log))return true;
        auto text=bytes(log);
        return text.find("format="+runEntry.stem().u8string())==std::string::npos||text.find("gtx@")!=std::string::npos;
    }
    void stopPreamble(){
        if(!preamblePid)return;
        wxProcess::Kill(preamblePid,wxSIGKILL);
        // The project's folder goes next: wait for the process to let go of it.
        for(int i=0;i<100&&wxProcess::Exists(preamblePid);++i)wxMilliSleep(20);
    }
    void startPass(bool output){
        if(!output){residentFiles.ok=false;residentRecheck=0;passResident=false;}
        auto& pass=output?exportPass:previewPass;
        // (the resident engine's next run for the same document and preamble: as its last one; the
        // executable, environment and format looked up again cost ~4 ms of each keystroke)
        const bool preview=!output&&!pass.runningBibtex&&!preambler;
        if(preview&&residentUsable()&&resident&&resident->running&&formatMemo.ok&&lastResident&&lastResident->entry==pass.entry){
            // (the entry's text as last written to the mirror: reading it back costs ~3 ms)
            const auto text=mirrorEntry.first==pass.entry?mirrorEntry.second:bytes(project->mirror/pass.entry);
            const auto start=preamble::documentStart(text);
            if(start&&text.compare(0,*start,formatMemo.text)==0&&formatMemo.entry==pass.entry){
                auto env=lastResident->env;
                fastPass=lastResident->fastPass;
                if(startResident(lastResident->args,env,project->state))return;
            }
        }
        lastResident.reset();
        auto exe=executable(pass.runningBibtex?"goatex-bibtex":output?"goatex-pdf":"goatex-engine");
        if(!fs::is_regular_file(exe))throw std::runtime_error("Missing native executable: "+exe.u8string());
        auto state=output?project->temp/"export":project->state;fs::create_directories(state);
        auto mirror=output?project->temp/"export-project":project->mirror;
        const auto root=mirror/pass.entry.parent_path();
        wxExecuteEnv env;wxGetEnvMap(&env.env);auto& vars=env.env;
        env.cwd=label(pass.runningBibtex?state:root);
        fastPass=false;fs::path format;
        if(!output&&!pass.runningBibtex&&!preambler){
            const auto text=bytes(project->mirror/pass.entry);const auto start=preamble::documentStart(text);
            const auto head=start?text.substr(0,*start):std::string{};
            if(formatMemo.ok&&start&&formatMemo.entry==pass.entry&&formatMemo.text==head)format=formatMemo.format;
            else{format=preambleFormat(preambleOf(pass.entry));formatMemo={pass.entry,head,format,start.has_value()};}
            fastPass=!format.empty();
            static std::set<fs::path> touched;
            if(fastPass&&touched.insert(format).second)preamble::touch(format);
        }
        if(!output&&!pass.runningBibtex){vars["GTX_SERVE"]=label(state);vars["GTX_DL"]="1";}
        texEnvironment(vars);
        if(fastPass)vars["TEXFORMATS"]=label(format)+pathSeparator+label(bin/"runtime");
        std::vector<wxString> args={label(exe)};
        if(pass.runningBibtex){
            const auto separator=pathSeparator;
            // REVTeX writes its citation-control database beside the .aux.
            vars["BIBINPUTS"]=label(state)+separator+label(root);
            vars["BSTINPUTS"]=label(root)+separator+label(bin/"runtime"/"texmf"/"bibtex"/"bst")+"//";
            args.push_back(label(pass.entry.stem()));
        }else{
            args.insert(args.end(),{"-progname=pdflatex",fastPass?"-fmt="+label(pass.entry.stem()):wxString("-fmt=pdflatex"),"-no-shell-escape","-interaction=batchmode","-halt-on-error","-no-parse-first-line","-output-directory="+label(state),label(pass.entry.filename())});
        }
        if(!output&&!pass.runningBibtex&&residentUsable()&&startResident(args,env,state)){
            if(preview)lastResident=LastResident{pass.entry,args,env,fastPass};
            return;
        }
        std::vector<const wchar_t*> argv;for(auto& arg:args)argv.push_back(arg.wc_str());argv.push_back(nullptr);
        if(!output&&!pass.runningBibtex){
            stopResident();   // (it holds the manifest open)
            published=0;
            // A new TeX pass does not open its manifest until first shipout.
            // Never expose a previous pass under the new revision.
            fs::remove(state/"pages");
        }
        auto proc=std::make_unique<wxProcess>(this,output?Export:Compile);
        trace("spawn "+exe.filename().u8string()+(fastPass?" (preamble format)":""));
        long child=wxExecute(argv.data(),wxEXEC_ASYNC|wxEXEC_HIDE_CONSOLE,proc.get(),&env);
        trace("spawned");
        if(child<=0)throw std::runtime_error("Could not start "+exe.filename().u8string());
        (output?exportPid:pid)=child;
        (output?exporter:engine)=proc.release();
        if(!output&&!pass.runningBibtex){pageTimer.Start(40);passWatch.Start();}
    }
    bool needsPass(bool output){
        auto& pass=output?exportPass:previewPass;
        const auto state=output?project->temp/"export":project->state;
        auto base=state/pass.entry.stem();
        if(pass.runningBibtex){
            pass.runningBibtex=false;
            ++pass.reruns;
            return true;
        }
        if(pass.reruns>=3)return false;
        // (a resident pass's files as they were read when it ended, off the UI thread)
        const bool sent=!output&&residentFiles.ok;
        std::istringstream aux(sent?residentFiles.aux:bytes(fs::path(base).concat(".aux")));
        std::string bibliography,line;
        while(std::getline(aux,line)){
            if(line.rfind("\\citation{",0)==0||line.rfind("\\bibdata{",0)==0||line.rfind("\\bibstyle{",0)==0)
                bibliography+=line+"\n";
        }
        if(pass.reruns==0&&bibliography.find("\\bibdata{")!=std::string::npos&&
           bibliography.find("\\citation{")!=std::string::npos){
            auto mirror=output?project->temp/"export-project":project->mirror;
            for(const auto& path:project->files)if(path.extension()==".bib"||path.extension()==".bst"){
                if(fs::is_regular_file(mirror/path))bibliography+=path.u8string()+"\n"+bytes(mirror/path);
            }
            if(pass.bibliography!=bibliography||!fs::is_regular_file(fs::path(base).concat(".bbl"))){
                pass.bibliography=std::move(bibliography);
                pass.runningBibtex=true;
                return true;
            }
        }
        auto log=sent?residentFiles.log:bytes(fs::path(base).concat(".log"));
        // (the resident engine also says when a file it read before, a .toc, changed)
        if(log.find("Rerun to get cross-references right")==std::string::npos&&
           log.find("Rerun to get citations correct")==std::string::npos&&
           log.find("No file "+pass.entry.stem().u8string()+".toc")==std::string::npos&&
           !(!output&&residentRerun))return false;
        ++pass.reruns;
        return true;
    }
    void compile(){
        if(engine&&residentPass&&!residentStop&&revision!=runRevision&&!previewPass.runningBibtex){
            residentStop=resident->send("stop");trace("resident stop");
        }
        if(!project||project->entry.empty()||engine)return;
        for(const auto& [path,content]:queuedSources){
            put(project->mirror/path,content);
            if(path==project->entry)mirrorEntry={path,content};
            if(path!=file&&comments.hasFile(path))comments.sync(path,content);
        }
        queuedSources.clear();
        runRevision=revision;runEntry=project->entry;runChangeCount=pendingChanges.size();valid=false;
        if(previewPass.entry!=runEntry)previewPass={};
        previewPass.entry=runEntry;previewPass.reruns=0;previewPass.runningBibtex=false;
        startPass(false);
        if(pages.empty()){stat->SetLabel("compiling...");ribbon->Layout();canvas->Refresh(false);}
    }
    void mapPrintedAccents(std::vector<Page>& result){
        // TeX can emit an accent and its base as two overprinted glyphs
        // without source deltas. Recover them only next to a known source
        // span and only if the encoded letter matches the printed base.
        std::map<fs::path,std::pair<std::string,std::map<int,int>>> cache;
        for(auto& page:result)for(size_t i=0;i+1<page.items.size();++i){
            auto& mark=page.items[i];auto& base=page.items[i+1];
            if(!mark.source.file.empty()||!base.source.file.empty()||
               mark.kind!='c'||base.kind!='c'||base.code<0||base.code>127||
               !std::isalpha(static_cast<unsigned char>(base.code)))continue;
            const double size=page.fonts.at(base.font).size;
            if(std::abs(mark.x-base.x)>size*.5||std::abs(mark.y-base.y)>size*.8)continue;
            for(bool left:{true,false}){
                if(left?i==0:i+2>=page.items.size())continue;
                const auto& neighbor=page.items[left?i-1:i+2];
                const auto& span=neighbor.source;
                if(span.file.empty()||!isTex(span.file)||std::abs(neighbor.y-base.y)>size*.4||
                   std::abs(neighbor.x-base.x)>size*1.8)continue;
                auto [it,fresh]=cache.try_emplace(span.file);
                auto& [text,encoded]=it->second;
                if(fresh&&std::find(project->files.begin(),project->files.end(),span.file)!=project->files.end()){
                    text=bytes(project->mirror/span.file);encoded=encodedLetters(text);
                }
                int edge=left?span.offset+span.length:span.offset;
                if(edge<0||edge>int(text.size()))continue;
                if(left){while(edge<int(text.size())&&text[edge]==' ')++edge;}
                else while(edge>0&&text[edge-1]==' ')--edge;
                auto found=encoded.lower_bound(edge);
                if(!left){if(found==encoded.begin())continue;--found;}
                if(found==encoded.end()||(left?found->first:found->second)!=edge)continue;
                int last=found->second-1;
                while(last>found->first&&(text[last]=='}'||text[last]==' '))--last;
                if(text[last]!=base.code)continue;
                mark.source=base.source={span.file,found->first,found->second-found->first};
                break;
            }
        }
    }
    // desktop-map.h flushes a line only after closing that sheet's immutable
    // display list. Keep later sheets visible until their replacements arrive.
    void publishPages(bool final){
        if(revision!=runRevision&&!pages.empty())return;
        // (the resident engine's pages as it sent them, else the manifest and display list files)
        const bool memory=passResident&&residentManifest.ok;
        std::ifstream manifest;if(!memory)manifest.open(project->state/"pages");
        std::vector<Page> result;
        std::vector<std::string> keys,texts;
        std::vector<char> kept;
        size_t lines=0;
        std::string s;
        auto next=[&]{
            if(memory){if(lines>=residentManifest.lines.size())return false;s=residentManifest.lines[lines];return true;}
            if(!std::getline(manifest,s))return false;
            return final||!manifest.eof(); // writer has not flushed the newline
        };
        while(next()){
            if(lines++<published)continue;
            // A line as the shown page's there (the same display list and source bases,
            // as the resident engine's kept pages): that page stays.
            const size_t at=published+result.size();
            const bool same=at<pages.size()&&at<pageLines.size()&&pageLines[at]==s;
            const auto sent=same||!memory?residentManifest.lists.end():residentManifest.lists.find(s.substr(0,16));
            result.push_back(same?Page{}:sent!=residentManifest.lists.end()?Page::parse(s,sent->second):Page::load(project->state,s));
            kept.push_back(same);
            // The rest of the manifest line holds source offsets, not ink.
            keys.push_back(s.substr(0,16));texts.push_back(s);
        }
        if(result.empty())return;
        const auto loaded=std::count(kept.begin(),kept.end(),0);
        if(loaded)trace("read "+std::to_string(loaded)+" page(s)"+(final?" at exit":""));
        if(!runEntry.parent_path().empty()){
            for(size_t i=0;i<result.size();++i)if(!kept[i])for(auto& item:result[i].items){
                if(!item.source.file.empty())item.source.file=(runEntry.parent_path()/item.source.file).lexically_normal();
                if(!item.image.empty())item.image=(runEntry.parent_path()/item.image).lexically_normal();
            }
        }
        mapPrintedAccents(result);
        size_t count=published+result.size();
        bool geometry=count>pages.size(),onScreen=false;
        const int viewTop=canvas->GetViewStart().y,viewBottom=viewTop+canvas->GetClientSize().y;
        if(count>pages.size()){
            pages.resize(count);pageKeys.resize(count);pageChanges.resize(count);
        }
        pageLines.resize(pages.size());
        for(size_t i=0;i<result.size();++i,++published){
            if(published>=sheets.size()||(!kept[i]&&(pages[published].width!=result[i].width||
               pages[published].height!=result[i].height)))geometry=true;
            else if((!kept[i]||currentPredictionForPass(published))&&sheets[published].y<viewBottom&&
                    sheets[published].y+sheets[published].h>viewTop)onScreen=true;
            if(currentPredictionForPass(published))predicted.reset();
            if(!kept[i])pages[published]=std::move(result[i]);
            pageKeys[published]=std::move(keys[i]);pageLines[published]=std::move(texts[i]);
            pageChanges[published]=runChangeCount;
        }
        if(loaded||geometry)stopsReady=false;
        // (on screen now: the rest of the pass -- its other pages, its end -- comes after)
        if(!final&&(geometry||onScreen)){
            if(geometry)arrangePages();else canvas->Refresh(false);
            if(loaded&&residentPass)canvas->Update();
        }
        // (the formula's card or editor follows the formula as the new page shows it)
        if(activeElement&&elementInk()){
            if(elementHint->IsShown())elementHint->Move(elementBoxAt(elementHint->GetSize(),elementHint->GetPosition()));
            else if(editingElement&&!refs.search->IsShown())inputClip->Move(elementBoxAt(inputClip->GetSize(),inputClip->GetPosition()));
        }
    }
    void finished(wxProcessEvent& e){
        delete engine;engine=nullptr;pid=0;
        finishedPass(e.GetExitCode());
    }
    // (code -1: the resident engine stopped the pass for a newer edit)
    void finishedPass(int code){
        pageTimer.Stop();passMs=passWatch.Time();trace("exit "+std::to_string(code));
        if(pages.empty())canvas->Refresh(false);
        if(closing){if(!exporter&&!preambler)Destroy();return;}
        const bool current=revision==runRevision;
        if(runEntry!=project->entry){if(!dirty)compile();return;}
        if(previewPass.runningBibtex){
            if(code!=0){
                previewPass.bibliography.clear();previewPass.runningBibtex=false;
                if(current)report("BibTeX failed. Check bibliography keys and files.");
                else if(!dirty)compile();
                return;
            }
            if(!current){if(!dirty)compile();return;}
        }
        if(code==-1){if(!dirty)compile();return;}
        if(fastPass&&code!=0&&fastPassBroke()){
            // Never again for this preamble: typeset it in full.
            auto pre=preambleOf(runEntry);if(pre.usable)preamble::reject(pre.dir,pre.text,pre.stamp);formatMemo.ok=false;
            if(current)startPass(false);else if(!dirty)compile();
            return;
        }
        // A superseded pass must not repaint deleted text or retire the edits
        // that still map our visible pages to the current source.
        if(!current&&(code!=0||!pages.empty())){if(!dirty)compile();return;}
        if(code!=0){stat->SetLabel("preview failed");std::ifstream log(project->state/(project->entry.stem().u8string()+".log"));
            std::string msg;while(std::getline(log,msg))if(!msg.empty()&&msg[0]=='!'){report(utf(msg));break;}ribbon->Layout();return;}
        publishPages(true);
        // (a resident pass: its files' text comes a moment after its end -- read off this thread --
        // and the check for a rerun then, unless the engine says it is one)
        if(current&&passResident&&!residentFiles.ok&&!residentRerun&&!previewPass.runningBibtex)residentRecheck=residentDone;
        else if(current&&needsPass(false)){trace("rerun");arrangePages();startPass(false);return;}
        if(!published){
            if(!current&&!dirty)compile();
            else if(current)report("Waiting for a complete page");
            return;
        }
        pendingChanges.erase(pendingChanges.begin(),pendingChanges.begin()+runChangeCount);
        pages.resize(published);pageKeys.resize(published);pageLines.resize(published);pageChanges.assign(published,0);
        valid=current;stopsReady=false;
        // Edits after this frame started are still needed to rebase clicks.
        if(!current){arrangePages();if(!dirty)compile();return;}
        stat->SetLabel(wxString::Format("%zu page%s",pages.size(),pages.size()==1?"":"s"));ribbon->Layout();arrangePages();compare(true);
        trace("up to date");
        // Git's history once the pages are up (its calls hold the UI thread: not while they come)
        if(project->history.repository&&!project->history.loaded)
            CallAfter([this]{safely([&]{if(project&&project->history.repository&&!project->history.loaded){refreshGit();trace("git read");}});});
        safely([&]{buildPreamble();});
    }
    void exportPdf(){
        if(!showingDoc()||exporter||!flush())return;
        wxFileDialog dlg(this,"Save PDF",label(project->folder),label(project->entry.stem())+".pdf","PDF files (*.pdf)|*.pdf",wxFD_SAVE|wxFD_OVERWRITE_PROMPT);
        if(dlg.ShowModal()!=wxID_OK)return;exportPath=pathOf(dlg.GetPath());
        // A preview run can still own the previous mirror while the next source
        // revision is queued. Export one immutable snapshot of the saved files.
        auto snapshot=project->temp/"export-project";
        fs::copy(project->mirror,snapshot,fs::copy_options::recursive|fs::copy_options::overwrite_existing);
        for(const auto& [relative,content]:queuedSources)put(snapshot/relative,content);
        exportPass={};exportPass.entry=project->entry;
        startPass(true);pdf->Disable();report("exporting PDF...");
    }
    void exported(wxProcessEvent& e){
        delete exporter;exporter=nullptr;exportPid=0;if(closing){if(!engine&&!preambler)Destroy();return;}pdf->Enable(showingDoc());
        if(e.GetExitCode())throw std::runtime_error("PDF export failed.");
        if(needsPass(true)){startPass(true);pdf->Disable();return;}
        auto path=project->temp/"export"/(exportPass.entry.stem().u8string()+".pdf");auto data=bytes(path);
        wxTempFile out(label(exportPath));if(data.rfind("%PDF-",0)||!out.IsOpened()||!out.Write(data.data(),data.size())||!out.Commit())throw std::runtime_error("Could not save the PDF.");
        report("PDF saved");
    }
    void updateZoomChoice(){
        const int percent=wxRound(zoomPercent);
        if(percent%25==0){
            zoomChoice->SetSelection((percent-100)/25);
            if(zoomChoice->GetCount()>9)zoomChoice->Delete(9);
        }else{
            auto label=wxString::Format("%d%%",percent);
            if(zoomChoice->GetCount()==9)zoomChoice->Append(label);
            else if(zoomChoice->GetString(9)!=label)zoomChoice->SetString(9,label);
            zoomChoice->SetSelection(9);
        }
    }
    void zoomAt(double value,wxPoint point,bool gesture=false){
        value=std::clamp(value,100.,300.);
        if(std::abs(zoomPercent-value)<1e-6)return;
        if(!gesture||!zoomTimer.IsRunning())zoomRemainderX=zoomRemainderY=0;
        if(gesture)zoomTimer.StartOnce(150);
        else zoomTimer.Stop();
        const auto doc=canvas->CalcUnscrolledPosition(point);
        size_t index=0;
        while(index+1<sheets.size()&&doc.y>=sheets[index+1].y)++index;
        const Sheet old=sheets.empty()?Sheet{}:sheets[index];
        zoomPercent=value;
        if(!gesture)updateZoomChoice();
        if(!old.scale){arrangePages();return;}
        auto extent=layoutSheets();
        const auto& sheet=sheets[index];
        double factor=sheet.scale/old.scale;
        // Preserve the fraction lost to integral scroll positions over many small deltas.
        double x=sheet.x+(doc.x+zoomRemainderX-old.x)*factor-point.x;
        double y=sheet.y+(doc.y+zoomRemainderY-old.y)*factor-point.y;
        // Change extent and origin together. Scrolling the old pixels first
        // would force intermediate paints at the wrong origin on Windows.
        canvas->SetScrollbars(1,1,extent.x,extent.y,std::max(0,wxRound(x)),std::max(0,wxRound(y)),true);
        auto scroll=canvas->GetViewStart();
        zoomRemainderX=std::abs(x-scroll.x)<=.5?x-scroll.x:0;
        zoomRemainderY=std::abs(y-scroll.y)<=.5?y-scroll.y:0;
        canvas->Refresh(false);
    }
    void arrangePages(){
        if(!canvas)return;
        canvas->SetVirtualSize(layoutSheets());canvas->Refresh(false);
    }
    wxSize layoutSheets(){
        sheets.clear();double y=20;int width=std::max(80,canvas->GetClientSize().x);
        double w=std::max(40,width-44)*zoomPercent/100.;
        for(auto& p:pages){
            double k=w/p.width,h=p.height*k;
            sheets.push_back({22,std::round(y),k,w,h});
            if(showMarks&&showDeleted&&deletions.count(sheets.size()-1))
                layoutDeletions(deletions.at(sheets.size()-1),p,sheets.back());
            y+=h+sheets.back().extra+18;
        }
        return {int(std::ceil(w))+44,std::max(1,int(y+2))};
    }
    // Before the first page: where it will be, a blank sheet that says what is going on.
    void paintWaiting(wxDC& dc){
        const auto client=canvas->GetClientSize();
        const bool busy=opening||engine;
        wxString what=!busy?wxString("No preview available"):opening?wxString("Opening the paper"):
            "Typesetting "+utf(runEntry.filename().u8string());
        if(!busy){dc.SetFont(font(16));dc.SetTextForeground(muted);dc.DrawLabel(what,wxRect(client),wxALIGN_CENTER);return;}
        const int w=std::min(std::max(80,client.x-44),canvas->FromDIP(760)),h=int(w*1.294);
        const wxRect sheet((client.x-w)/2,20,w,h);
        dc.SetPen(wxPen(line));dc.SetBrush(wxBrush(card));dc.DrawRectangle(sheet);
        // (faint lines where the text will be)
        dc.SetPen(*wxTRANSPARENT_PEN);dc.SetBrush(wxBrush(line));
        const int margin=w/8,row=std::max(6,w/48);
        int y=sheet.y+h/6+3*row;
        for(int i=0;i<14&&y+row<sheet.GetBottom()-margin;++i,y+=2*row){
            int len=(i%5==4)?(w-2*margin)*3/5:w-2*margin;
            dc.DrawRoundedRectangle(sheet.x+margin,y,len,row/2,row/4.);
        }
        dc.SetFont(font(16,true));dc.SetTextForeground(muted);
        dc.DrawLabel(what+wxString::FromUTF8("\u2026"),wxRect(sheet.x,sheet.y+h/12,w,2*row+20),wxALIGN_CENTER);
    }
    // Keep an input frame local to the changed lines. In particular, avoid a
    // buffered copy of the entire viewport on each WM_CHAR. A scroll, expose
    // or other pending invalidation still takes the ordinary paint path.
    bool echoing=false;
    wxRect echoRect() const {
        const auto& box=sheets[predicted->n];
        auto rect=Painter::bandRect(predicted->page,predicted->damage,box.scale);
        rect.Offset(int(box.x),int(box.y));
        rect.Offset(-canvas->GetViewStart());
        return rect;
    }
    bool paintEcho(){
        const auto rect=echoRect();
        if(!rect.Contains(canvas->GetUpdateRegion().GetBox()))return false;
        const auto n=predicted->n;
        const auto scale=sheets[n].scale;
        auto band=painter->predictionBitmap(predicted->page,predicted->damage,scale);
        if(!band.IsOk())return false;
        wxMemoryDC mem(band);
        std::unique_ptr<wxGraphicsContext> gc(wxGraphicsContext::Create(mem));
        if(!gc)return false;
        auto origin=Painter::bandRect(predicted->page,predicted->damage,scale);
        gc->Translate(-origin.x,-origin.y);
        gc->Scale(scale,scale);
        drawMarks(*gc,n,scale);
        gc.reset();
        wxPaintDC dc(canvas);
        dc.Blit(rect.x,rect.y,rect.width,rect.height,&mem,0,0);
        return true;
    }
    void paint(wxPaintEvent&){
        caretTimer.Stop();
        if(echoing&&predicted&&predicting(predicted->n)&&paintEcho())return;
        pins.clear();commentBoxes.clear();
        wxAutoBufferedPaintDC dc(canvas);dc.SetBackground(wxBrush(desk));dc.Clear();
        if(pages.empty()){
            paintWaiting(dc);
            static bool once=false;if(!once){once=true;trace("painted, no pages yet");}
            return;
        }
        canvas->PrepareDC(dc);
        wxStopWatch painting;
        if(!painter)return;
        painter->setNight(theme=="Night");
        int top=canvas->GetViewStart().y,bottom=top+canvas->GetClientSize().y;
        auto shown=[&](const Sheet& box){return !(box.y+box.h+box.extra<top||box.y>bottom);};
        // The shadows (rings round each sheet, as the three stacked page-sized fills they were:
        // those blended a page of pixels each, ~3 ms a sheet with GDI+), then the sheets
        if(std::unique_ptr<wxGraphicsContext> gc{wxGraphicsContext::Create(dc)}){
            gc->SetPen(*wxTRANSPARENT_PEN);
            for(const auto& box:sheets){
                if(!shown(box))continue;
                for(int d=3;d>=1;--d){
                    gc->SetBrush(wxBrush(wxColour(0,0,0,7*(4-d))));
                    const double x0=box.x-d,y0=box.y-d+1,x1=box.x+box.w+d,y1=box.y+box.h+d+1;
                    const double ix0=box.x-d+1,iy0=box.y-d+2,ix1=box.x+box.w+d-1,iy1=box.y+box.h+d;
                    gc->DrawRectangle(x0,y0,x1-x0,iy0-y0);gc->DrawRectangle(x0,iy1,x1-x0,y1-iy1);
                    gc->DrawRectangle(x0,iy0,ix0-x0,iy1-iy0);gc->DrawRectangle(ix1,iy0,x1-ix1,iy1-iy0);
                }
            }
        }
        // (a sheet's raster blitted by the DC where it is at device pixels -- GDI's BitBlt; GDI+ takes
        // ~6 ms a sheet --, else drawn by the graphics context)
        const double density=canvas->GetContentScaleFactor();
        std::vector<char> blitted(sheets.size(),0);
        // Like the web preview, reuse the last page during a pinch. A new scale
        // only needs a sharp raster once the stream of wheel/gesture events stops.
        bool echoed=false;
        const bool zooming=zoomTimer.IsRunning();
        // A first PDF figure raster can take longer than dozens of repeats.
        // Keep the text, caret and cached images visible as the keys scroll.
        // The temporary drawing must never enter the finished sheet cache.
        std::map<size_t,std::vector<size_t>> partial;
        if(navigationTimer.IsRunning())for(size_t n=0;n<sheets.size();++n){
            if(!shown(sheets[n])||painter->cachedSheet(pageKeys[n]))continue;
            auto& items=pages[n].items;
            auto ready=[&](const Item& i){
                return i.kind!='I'||painter->imageCached(project->mirror/i.image,i.imagePage);
            };
            if(std::all_of(items.begin(),items.end(),ready))continue;
            auto& visible=partial[n];
            for(size_t j=0;j<items.size();++j)if(ready(items[j]))visible.push_back(j);
            deferredFigures=true;
        }
        if(density==1||zooming)for(size_t n=0;n<sheets.size();++n){
            const auto& box=sheets[n];
            if(!shown(box)||partial.count(n)||box.x!=std::round(box.x)||box.y!=std::round(box.y))continue;
            if(zooming){
                auto* image=painter->cachedSheet(pageKeys[n]);
                if(!image)image=painter->sheet(pages[n],project->mirror,pageKeys[n],box.scale*100/zoomPercent,n);
                if(image){
                    wxMemoryDC src;
                    src.SelectObjectAsSource(*image);
                    blitted[n]=dc.StretchBlit(int(box.x),int(box.y),wxRound(box.w),wxRound(box.h),
                                              &src,0,0,image->GetWidth(),image->GetHeight());
                }
            }
            if(!blitted[n]&&density==1)if(auto* image=painter->sheet(pages[n],project->mirror,pageKeys[n],box.scale,n)){
                dc.DrawBitmap(*image,int(box.x),int(box.y));blitted[n]=1;
                if(predicting(n)){
                    auto band=painter->predictionBitmap(predicted->page,predicted->damage,box.scale);
                    if(band.IsOk()){
                        auto b=Painter::bandRect(predicted->page,predicted->damage,box.scale);
                        dc.DrawBitmap(band,int(box.x)+b.x,int(box.y)+b.y);echoed=true;
                    }
                }
            }
        }
        std::unique_ptr<wxGraphicsContext> gc(wxGraphicsContext::Create(dc));if(!gc)return;
        for(size_t n=0;n<sheets.size();++n){
            auto& box=sheets[n];if(!shown(box))continue;
            if(!blitted[n]){gc->SetPen(*wxTRANSPARENT_PEN);gc->SetBrush(wxBrush(Painter::paperColor(theme=="Night")));gc->DrawRectangle(box.x,box.y,box.w,box.h);}
            gc->PushState();gc->Translate(box.x,box.y);
            if(!blitted[n]&&!partial.count(n))painter->drawSheet(*gc,pages[n],project->mirror,pageKeys[n],box.scale,density,n);
            gc->Scale(box.scale,box.scale);
            if(auto it=partial.find(n);it!=partial.end())painter->draw(*gc,pages[n],project->mirror,&it->second);
            if(!echoed&&predicting(n))painter->drawPrediction(*gc,predicted->page,project->mirror,predicted->damage);
            drawComments(*gc,n,box);
            drawMarks(*gc,n,box.scale);
            if(int(n)==elementPage)if(auto ink=elementInk()){
                double d=3/box.scale;
                gc->SetPen(wxPen(accent,1.4/box.scale));gc->SetBrush(wxBrush(wxColour(accent.Red(),accent.Green(),accent.Blue(),22)));
                gc->DrawRoundedRectangle(ink->m_x-d,ink->m_y-d,ink->m_width+2*d,ink->m_height+2*d,4/box.scale);
            }
            drawFlash(*gc,n,box.scale);
            if(pageFocus && stopsReady && !editingElement && source->GetSelectionStart()==source->GetSelectionEnd()){
                const auto* stop=generatedPosition?&*generatedPosition:stopAt(source->GetCurrentPos());
                if(stop&&stop->page==n)drawCaret(*gc,stop->x,stop->y,stop->height,box.scale);
            }
            gc->PopState();
        }
        gc.reset();trace("painted in "+std::to_string(painting.Time())+" ms");
    }
    // Highlights over commented text, and a marker beside each comment's first line.
    void drawComments(wxGraphicsContext& gc,size_t n,const Sheet& sheet){
        if(!commentsShown)return;
        double k=sheet.scale;
        std::vector<CommentMark> marks;
        auto placed=pageComments(n,k,sheet.w,&marks);
        if(placed.empty())return;
        gc.SetPen(*wxTRANSPARENT_PEN);
        for(const auto& m:marks){
            if(m.resolved&&!m.active)continue;   // resolved: only its faint marker
            gc.SetBrush(wxBrush(m.resolved?wxColour(128,128,128,41):m.active?wxColour(255,193,7,117):wxColour(255,204,0,71)));
            for(const auto& l:m.lines){
                double x=l.x0-1/k,w=std::max(4/k,l.x1-l.x0+2/k);
                gc.DrawRectangle(x,l.y0,w,l.y1-l.y0);
                if(!m.draft)commentBoxes.push_back({wxRect(int(sheet.x+x*k),int(sheet.y+l.y0*k),int(w*k)+1,int((l.y1-l.y0)*k)+1),m.id});
            }
        }
        gc.PushState();gc.Scale(1/k,1/k);
        gc.SetFont(font(11,true),wxColour(ui::dark?"#3d2a00":"#6b4700"));
        for(const auto& p:placed){
            if(p.draft)continue;
            wxColour fill=p.active?wxColour("#ffcb2b"):p.resolved?wxColour(235,235,235,170):wxColour("#fff6cc");
            gc.SetPen(wxPen(p.resolved?wxColour(190,190,190,170):wxColour("#d49600")));
            gc.SetBrush(wxBrush(fill));
            gc.DrawRoundedRectangle(p.x,p.y,p.w,18,5);
            // A speech bubble, and the number of messages when there are replies.
            auto bubble=gc.CreatePath();
            double bx=p.x+6,by=p.y+4;
            bubble.AddRoundedRectangle(bx,by,10,7.5,1.5);
            bubble.MoveToPoint(bx+2.5,by+7.5);bubble.AddLineToPoint(bx+2.5,by+10.5);bubble.AddLineToPoint(bx+5.5,by+7.5);
            gc.SetPen(*wxTRANSPARENT_PEN);
            gc.SetBrush(wxBrush(p.resolved?wxColour(150,150,150):wxColour("#8a5c00")));
            gc.FillPath(bubble);
            if(p.count>1){
                auto number=wxString::Format("%d",p.count);
                double width,height;gc.GetTextExtent(number,&width,&height);
                gc.DrawText(number,p.x+20,p.y+9-height/2);
            }
            pins.push_back({wxRect(int(sheet.x+p.x),int(sheet.y+p.y),int(p.w),18),p.id});
        }
        gc.PopState();
        if(commentCard->open()&&commentCard->where()==Where::Page)CallAfter([this]{placeCard();});
    }
    void drawCaret(wxGraphicsContext& gc,double x,double baseline,double height,double k){
        const double width=1.3/k;
        gc.SetPen(*wxTRANSPARENT_PEN);gc.SetBrush(theme=="Night"?*wxWHITE_BRUSH:*wxBLACK_BRUSH);
        gc.DrawRectangle(x-width/2,baseline-height*.8,width,height);
    }
    struct DeletedNote {
        std::optional<double> markerX;
        double y,size;
        wxString text;
        std::vector<std::pair<wxPoint,wxString>> lines;
    };
    std::map<size_t,std::vector<DeletedNote>> deletions;
    void placeDeletions(){
        bool hadNotes=!deletions.empty();deletions.clear();
        if(showDeleted)for(auto& [path,diff]:marks){
            if(diff.deleted.empty())continue;
            // A deletion can be next to whitespace, hidden markup or EOF.
            // Find its next printed letter across pages, falling back to the last.
            std::map<int,std::pair<size_t,const Item*>> glyphs;
            for(size_t n=0;n<pages.size();++n)for(auto& item:pages[n].items)
                if(item.character()&&item.source.file==path)
                    glyphs.emplace(item.source.offset,std::make_pair(n,&item));
            for(auto& d:diff.deleted){
                if(glyphs.empty()){
                    if(path==project->entry&&!pages.empty())deletions[0].push_back({{},0,0,utf(d.text)});
                    continue;
                }
                auto it=glyphs.lower_bound(d.offset);
                bool tail=it==glyphs.end();
                if(!tail&&it!=glyphs.begin()&&it->first>d.offset){
                    const auto& previous=std::prev(it)->second.second->source;
                    tail=previous.offset+std::max(1,previous.length)==d.offset;
                }
                if(tail)--it;
                auto [n,i]=it->second;
                auto& page=pages[n];auto f=page.fonts.find(i->font);if(f==page.fonts.end())continue;
                // A replacement already has a green highlight. Only a pure
                // deletion needs a position marker beside the printed text.
                std::optional<double> markerX;
                if(!diff.addition(d.offset)&&(tail||!diff.addition(i->source.offset)))
                    markerX=i->x+(tail?painter->advance(page,*i):0);
                deletions[n].push_back({markerX,i->y,f->second.size,utf(d.text)});
            }
        }
        if(hadNotes||!deletions.empty())arrangePages();
    }
    // Keep the PDF and all printed glyph positions intact. Long deletions
    // continue under the sheet when there is no more space in its margin.
    void layoutDeletions(std::vector<DeletedNote>& notes,const Page& page,Sheet& box){
        double margin=box.w*.25;
        for(auto& i:page.items)if(i.kind=='c'||i.kind=='C'||i.kind=='R'||!i.image.empty())
            margin=std::min(margin,i.x*box.scale);
        std::stable_sort(notes.begin(),notes.end(),[](auto& a,auto& b){return a.y<b.y;});
        wxClientDC dc(canvas);dc.SetFont(font(12));
        int step=dc.GetCharHeight()+3,next=6;
        for(auto& note:notes){
            note.lines.clear();
            int y=std::max(next,int((note.y-note.size*.8)*box.scale));
            wxString text=note.text;
            text.Replace("\r"," ");text.Replace("\n"," ");text.Replace("\t"," ");
            wxArrayInt widths;dc.GetPartialTextExtents(text,widths);
            for(size_t start=0;start<widths.size();){
                bool below=margin<54||y+step>box.h-6;
                if(below)y=std::max(y,int(box.h)+8);
                int room=int(below?box.w:margin)-18;
                int limit=room+(start?widths[start-1]:0);
                size_t end=start+1;
                while(end<widths.size()&&widths[end]<=limit)++end;
                if(end<widths.size()){
                    size_t space=end;
                    while(space>start&&text[space]!=' ')--space;
                    if(space>start)end=space;
                }
                note.lines.push_back({{8,y},text.Mid(start,end-start)});
                y+=step;start=end;
                while(start<widths.size()&&text[start]==' ')++start;
            }
            next=y+4;
        }
        box.extra=std::max(0.,next-box.h);
    }
    void drawDeletions(wxGraphicsContext& gc,size_t n,double k){
        auto found=deletions.find(n);if(found==deletions.end())return;
        gc.PushState();gc.Scale(1/k,1/k);
        const bool night=theme=="Night";
        gc.SetFont(font(12),wxColour(night?"#ffc3c1":"#873938"));gc.SetPen(*wxTRANSPARENT_PEN);
        for(auto& note:found->second){
            if(note.markerX){
                gc.SetBrush(wxBrush(wxColour("#c46059")));
                gc.DrawRectangle(*note.markerX*k-1,(note.y-note.size*.8)*k,2,note.size*k);
            }
            for(auto& [pt,line]:note.lines){
                double w,h;gc.GetTextExtent(line,&w,&h);
                gc.SetBrush(wxBrush(wxColour(night?"#502e35":"#fce5e4")));
                gc.DrawRoundedRectangle(pt.x-2,pt.y,w+4,h,2);
                gc.DrawText(line,pt.x,pt.y);
                gc.SetBrush(wxBrush(wxColour(night?"#ff9895":"#aa4641")));
                gc.DrawRectangle(pt.x,pt.y+std::round(h*.56),w,1);
            }
        }
        gc.PopState();
    }
    void drawMarks(wxGraphicsContext& gc,size_t n,double k){
        const auto& page=displayPage(n);
        bool hasCaret=caret&&pageFocus;int pos=source->GetCurrentPos(),a=source->GetSelectionStart(),b=source->GetSelectionEnd();
        bool searching=findBar.index>=0;
        if((!hasCaret||(a==b&&stopsReady))&&(!showMarks||marks.empty())&&!searching)return;
        const bool locate=hasCaret&&!stopsReady&&!editingElement&&a==b;
        std::optional<Stop> cursor;
        gc.SetPen(*wxTRANSPARENT_PEN);
        double left=0,right=0,base=0,height=0;
        auto fill=[&]{
            if(right>left){
                gc.SetBrush(wxBrush(wxColour(57,191,102,47)));
                gc.DrawRectangle(left,base-height*.85,right-left,height*1.08);
            }
            left=right=0;
        };
        auto m=marks.end();
        const auto active=showMarks?marks.find(file):marks.end();
        for(size_t index=0;index<page.items.size();++index){
            const auto& i=page.items[index];
            if(i.source.file.empty()||!i.character())continue;
            auto f=page.fonts.find(i.font);if(f==page.fonts.end())continue;
            double size=f->second.size;int off=predicting(n)||pageChanges[n]==pendingChanges.size()?
                i.source.offset:liveSpan(i.source,pageChanges[n]).offset;
            const bool local=i.source.file.native()==file.native();
            if(local)m=active;
            else if(showMarks&&(m==marks.end()||m->first.native()!=i.source.file.native()))m=marks.find(i.source.file);
            if(showMarks&&m!=marks.end()&&m->second.addition(off)){
                if(i.y!=base||size!=height||i.x<left||i.x>right+size*.7)fill();
                if(right==left){left=i.x;base=i.y;height=size;}
                right=std::max(right,i.x+painter->advance(page,i));
            }else fill();
            if(searching&&local){
                auto& hits=findBar.hits;
                auto hit=std::lower_bound(hits.begin(),hits.end(),off,[](const auto& range,int p){return range.second<=p;});
                if(hit!=hits.end()&&hit->first<off+std::max(1,i.source.length)){
                    auto [l,r]=painter->caretEdges(page,index);
                    bool current=hit-hits.begin()==findBar.index;
                    gc.SetBrush(wxBrush(current?wxColour(255,144,24,155):wxColour(255,214,36,95)));
                    gc.DrawRectangle(l,i.y-size*.84,r-l,size*1.07);
                }
            }
            if(hasCaret&&local){
                if(a<b&&off>=a&&off<b){
                    if(searching&&findBar.hits[findBar.index]==std::make_pair(a,b))continue;
                    auto [left,right]=painter->caretEdges(page,index);
                    gc.SetBrush(wxBrush(wxColour(47,111,235,65)));gc.DrawRectangle(left,i.y-size*.8,right-left,size);
                }else if(locate&&(!cursor||cursor->offset!=pos)){
                    if(off==pos)cursor=Stop{pos,n,painter->caretEdges(page,index).first,i.y,size};
                    else if(off+i.source.length==pos)cursor=Stop{off,n,painter->caretEdges(page,index).second,i.y,size};
                }
            }
        }
        fill();
        if(cursor)drawCaret(gc,cursor->x,cursor->y,cursor->height,k);
        if(showMarks&&showDeleted)drawDeletions(gc,n,k);
    }
    std::optional<PageHit> mapped(const wxPoint& pt){
        int x,y;canvas->CalcUnscrolledPosition(pt.x,pt.y,&x,&y);
        for(size_t n=0;n<sheets.size();++n){
            auto& b=sheets[n];
            if(y<b.y||y>b.y+b.h||x<b.x||x>b.x+b.w)continue;
            auto hit=painter->hit(displayPage(n),(x-b.x)/b.scale,(y-b.y)/b.scale);
            if(hit&&!predicting(n))hit->glyph=liveSpan(hit->glyph,pageChanges[n]);
            return hit;
        }
        return {};
    }
    Span liveSpan(Span span,size_t first) const {
        for(size_t i=first;i<pendingChanges.size();++i){
            const auto& change=pendingChanges[i];
            if(change.file!=span.file)continue;
            const int at=change.position;
            if(change.delta>0){
                if(at<=span.offset)span.offset+=change.delta;
                else if(at<span.offset+span.length)span.length+=change.delta;
            }else{
                auto shift=[&](int p){return p<=at?p:std::max(at,p+change.delta);};
                int end=shift(span.offset+span.length);
                span.offset=shift(span.offset);
                span.length=end-span.offset;
            }
        }
        return span;
    }
    int clickOffset(const PageHit& hit){
        int a=std::clamp(hit.glyph.offset,0,source->GetTextLength());
        int b=std::clamp(a+hit.glyph.length,a,source->GetTextLength());
        // A ligature has several character boundaries. A generated command is atomic.
        auto value=source->GetTextRange(a,b);
        if(value.StartsWith("\\"))return hit.fraction<.5?a:b;
        int steps=int(std::round(hit.fraction*source->CountCharacters(a,b)));
        while(steps-->0 && a<b)a=source->PositionAfter(a);
        return a;
    }
void closePicker(){
        hideReferenceEditor();
        picking=false;keyCommand.clear();suggestions.clear();
        choices->Hide();ime->ChangeValue("");ime->SetName("Page text input");
        inputClip->SetSize(pageInputPosition.x,pageInputPosition.y,1,1);ime->SetSize(0,0,180,48);
    }
    void startPicker(){
        hideElement();pageInputPosition=inputClip->GetPosition();picking=true;
        packages.clear();declaredEnvironments.clear();
        auto preamble=file==project->entry?str(source->GetText()):bytes(project->mirror/project->entry);
        preamble=preamble.substr(0,preamble.find("\\begin{document}"));
        static const std::regex comment(R"((^|[^\\])%[^\n]*)"),pkg(R"(\\(?:usepackage|RequirePackage)(?:\[[^\]]*\])?\{([^}]*)\})");
        preamble=std::regex_replace(preamble,comment,"$1");
        for(std::sregex_iterator it(preamble.begin(),preamble.end(),pkg),end;it!=end;++it){
            std::istringstream names((*it)[1].str());std::string value;
            while(std::getline(names,value,',')){auto trimmed=utf(value);packages.insert(str(trimmed.Trim().Trim(false)));}
        }
        static const std::regex beamer(R"(\\documentclass(?:\[[^\]]*\])?\{beamer\})");
        if(std::regex_search(preamble,beamer)){packages.insert("amsmath");packages.insert("hyperref");}
        if(packages.count("mathtools"))packages.insert("amsmath");
        static const std::regex declared(R"(\\(newtheorem\*?|newenvironment)\{([A-Za-z*]+)\}(\[[^\]\n]*\])?(?:\{([^{}\n]*)\})?)");
        for(std::sregex_iterator it(preamble.begin(),preamble.end(),declared),end;it!=end;++it){
            auto options=(*it)[3].str();
            if((*it)[1]=="newenvironment"&&options.find_first_of("123456789")!=options.npos)continue;
            declaredEnvironments.push_back({(*it)[2].str(),(*it)[4].str(),'b'});
        }
        if(packages.count("amsthm"))declaredEnvironments.push_back({"proof","Proof",'b'});
        auto viewport=canvas->GetClientSize();
        int w=std::min(330,std::max(80,viewport.x-8)),h=std::min(204,std::max(54,viewport.y-8));
        int x=std::clamp(pageInputPosition.x,2,std::max(2,viewport.x-w-2));
        int y=std::clamp(pageInputPosition.y+8,2,std::max(2,viewport.y-h-2));
        inputClip->SetSize(x,y,w,h);ime->SetSize(boxPad,6,w-2*boxPad,22);choices->SetSize(0,30,w,h-30);inputClip->Refresh();
        ime->SetName("A LaTeX command");ime->ChangeValue("\\");ime->SetInsertionPointEnd();
        choices->Show();inputClip->Show();inputClip->Raise();ime->SetFocus();fillPicker();
    }
    void loadProjectKeys(bool citations){
        auto read=[this](const fs::path& path){
            if(path==file)return str(source->GetText());
            auto pending=queuedSources.find(path);
            return pending!=queuedSources.end()?pending->second:bytes(project->mirror/path);
        };
        std::string aux;
        for(const auto& path:project->files){
            if(!isTex(path))continue;
            auto output=project->state/path;
            output.replace_extension(".aux");
            if(path==project->entry)output=project->state/output.filename();
            if(fs::is_regular_file(output))aux+=bytes(output)+"\n";
        }
        refs.entries=documentReferences(project->entry,file,project->files,read,aux,citations);
    }
    std::optional<ReferenceSlot> currentReference() const {
        auto value=ime->GetValue();
        long start,end;
        ime->GetSelection(&start,&end);
        return referenceSlot(str(value),str(value.Left(start)).size());
    }
    bool appendingReference(const ReferenceSlot& slot) const {
        return refs.reopened&&slot.citation&&(!refs.edited||refs.original.count(slot.token));
    }
    void displayReferences(const ReferenceSlot& slot){
        auto append=appendingReference(slot);
        refs.matches=matchingReferences(refs.entries,slot,str(refs.search->GetValue()),append);
        refs.navigating=false;
        choices->Freeze();choices->Clear();
        for(auto index:refs.matches){
            auto& entry=refs.entries[index];
            choices->Append(utf(entry.key+"     "+entry.display()));
        }
        if(refs.matches.empty())choices->Append(slot.citation?"No matching project references":"No matching labels");
        choices->Thaw();
        choices->Enable(!refs.matches.empty());
    }
    void layoutReferenceEditor(){
        auto bounds=canvas->GetClientSize();
        int w=std::max(1,std::min(420,bounds.x-8)),h=std::max(1,std::min(256,bounds.y-8));
        auto pos=inputClip->GetPosition();
        int inputHeight=refs.reopened?42:30;
        inputClip->SetSize(std::clamp(pos.x,2,std::max(2,bounds.x-w-4)),
                           std::clamp(pos.y,2,std::max(2,bounds.y-h-4)),w,h);
        ime->SetSize(boxPad,6,w-2*boxPad,inputHeight-8);inputClip->Refresh();
        refs.search->SetSize(0,inputHeight,w,30);
        choices->SetSize(0,inputHeight+30,w,std::max(1,h-inputHeight-30));
    }
    void showReferenceEditor(const ReferenceSlot& slot){
        loadProjectKeys(slot.citation);
        refs.original=slot.used(true);
        refs.edited=false;
        refs.search->SetName(slot.citation?"Find a reference":"Find a document label");
        refs.search->SetHint(slot.citation?"Find by title, author or key":"Find by key, caption or equation");
        refs.search->ChangeValue(refs.reopened?wxString():utf(slot.token));
        layoutReferenceEditor();
        refs.search->Show();choices->Show();
        displayReferences(slot);
    }
    void hideReferenceEditor(){
        refs.reopened=false;refs.navigating=false;
        refs.search->Hide();
        choices->Hide();choices->Enable();
    }
    void openReferenceEditor(){
        auto slot=currentReference();
        if(!slot||!activeElement||activeElement->body!=activeElement->start)return;
        refs.reopened=true;
        long end=ime->GetLastPosition()-(ime->GetValue().EndsWith("}")?1:0);
        ime->SetSelection(slot->citation?end:long(utf(slot->prefix).length()),end);
        showReferenceEditor(*slot);
    }
    void refreshReferenceEditor(){
        refs.edited=true;
        auto slot=currentReference();
        if(!slot){
            choices->Hide();refs.search->Hide();refs.navigating=false;return;
        }
        if(refs.search->IsShown()==false)showReferenceEditor(*slot);
        refs.search->ChangeValue(appendingReference(*slot)?wxString():utf(slot->token));
        displayReferences(*slot);
    }
    void chooseReopened(){
        auto slot=currentReference();
        if(!slot||refs.matches.empty())return;
        int row=std::max(0,choices->GetSelection());
        auto key=refs.entries.at(refs.matches.at(row)).key;
        auto updated=slot->complete(key,appendingReference(*slot));
        refs.original.insert(key);
        ime->ChangeValue(utf(updated));ime->SetInsertionPoint(ime->GetLastPosition()-1);
        replaceElement();
        if(!slot->citation)closeElement(false);
        else{refs.edited=false;refs.search->ChangeValue("");displayReferences(*currentReference());ime->SetFocus();}
    }
    bool navigateReferences(wxListBox* list,int key,bool& navigating){
        int count=int(list->GetCount()),old=list->GetSelection();
        if(!count||!list->IsEnabled())return false;
        int row=old;
        if(key==WXK_DOWN||key==WXK_UP||key==WXK_PAGEDOWN||key==WXK_PAGEUP){
            int step=(key==WXK_PAGEDOWN||key==WXK_PAGEUP)?
                std::max(1,list->GetClientSize().y/(list->GetCharHeight()+4)):1;
            bool down=key==WXK_DOWN||key==WXK_PAGEDOWN;
            row=old<0?(down?0:count-1):std::clamp(old+(down?step:-step),0,count-1);
        }else if(navigating&&(key==WXK_HOME||key==WXK_END))row=key==WXK_HOME?0:count-1;
        else return false;
        navigating=true;list->SetSelection(row);list->EnsureVisible(row);
        return true;
    }
    bool referenceKey(wxKeyEvent& e){
        if(!(refs.reopened||(picking&&!keyCommand.empty()))||e.ControlDown()||e.AltDown())return false;
        int key=e.GetKeyCode();
        if(key==WXK_ESCAPE){
            if(refs.reopened)closeElement(false);else closePicker();
            ime->SetFocus();return true;
        }
        if(!refs.search->IsShown())return false;
        if(navigateReferences(choices,key,refs.navigating))return true;
        if(e.ShiftDown()||(key!=WXK_RETURN&&key!=WXK_NUMPAD_ENTER&&key!=WXK_TAB))return false;
        bool inSearch=e.GetEventObject()==refs.search;
        if(refs.reopened){
            auto slot=currentReference();
            if(!slot)return false;
            bool pending=refs.edited&&(!refs.original.count(slot->token)||!slot->citation);
            if(!refs.matches.empty()&&(inSearch||refs.navigating||pending)){
                chooseReopened();return true;
            }
            return inSearch;
        }
        if(inSearch&&refs.matches.empty())return true;
        takeCommand(true);return true;
    }
    void dismissSourceReferences(){
        refs.sourceStart=-1;refs.sourceList->Hide();
    }
    void chooseSourceReference(){
        int i=refs.sourceList->GetSelection();
        if(i<0||refs.sourceStart<0||size_t(i)>=refs.matches.size())return;
        auto& entry=refs.entries.at(refs.matches[i]);
        auto text=str(source->GetText());
        // The list can be accepted midway through an existing key, before its closing brace.
        int end=refs.sourceEnd;
        auto tail=text.find_first_of(" \r\n\t{}\\%,",end);
        std::string insert=entry.key;
        if(tail!=text.npos&&text[tail]=='}'){end=int(tail)+1;insert+="}";}
        else if(tail!=text.npos&&text[tail]==',')end=int(tail);
        else insert+="}";
        int start=refs.sourceStart;
        dismissSourceReferences();source->SetFocus();
        source->SetTargetStart(start);source->SetTargetEnd(end);
        source->ReplaceTarget(utf(insert));source->GotoPos(start+int(insert.size()));
    }
    void completeSourceReference(){
        if(!project||!isTex(file)||!source->HasFocus()){dismissSourceReferences();return;}
        auto pos=source->GetCurrentPos();
        auto first=source->PositionFromLine(source->LineFromPosition(pos));
        auto line=str(source->GetTextRange(first,pos));
        auto slash=line.rfind('\\');
        if(slash==line.npos){dismissSourceReferences();return;}
        auto slot=referenceSlot(line.substr(slash),line.size()-slash);
        if(!slot||line.back()=='}'||visibleLatex(line)[slash]!='\\'){dismissSourceReferences();return;}
        int start=first+int(slash+slot->prefix.size()+slot->start);
        while(start<pos&&(source->GetCharAt(start)==' '||source->GetCharAt(start)=='\t'))++start;
        if(refs.sourceStart!=start||refs.sourceCommand!=slot->command)loadProjectKeys(slot->citation);
        refs.sourceCommand=slot->command;refs.sourceStart=start;refs.sourceEnd=pos;
        refs.matches=matchingReferences(refs.entries,*slot,slot->token,false);
        auto list=refs.sourceList;
        if(refs.matches.empty()){list->Hide();return;}
        list->Freeze();list->Clear();
        for(auto i:refs.matches)list->Append(utf(refs.entries[i].key+"    "+refs.entries[i].display()));
        list->SetSelection(0);list->Thaw();
        refs.navigating=false;
        auto pt=source->PointFromPosition(start)+source->GetPosition();
        auto size=editorPane->GetClientSize();
        int w=std::max(1,std::min(size.x-6,430)),h=std::max(1,std::min({202,size.y/2,12+int(refs.matches.size())*(list->GetCharHeight()+6)}));
        int below=pt.y+source->TextHeight(source->LineFromPosition(pos));
        list->SetSize(std::clamp(pt.x,2,std::max(2,size.x-w-2)),below+h<size.y?below:std::max(2,pt.y-h),w,h);
        list->Show();list->Raise();
    }
    void bindReferenceEvents(){
        refs.search=new wxTextCtrl(inputClip,wxID_ANY,{},wxDefaultPosition,wxDefaultSize,
                                   wxTE_PROCESS_ENTER|wxTE_PROCESS_TAB);
        refs.search->Hide();
        refs.search->Bind(wxEVT_TEXT,[this](wxCommandEvent&){
            if(auto slot=currentReference())displayReferences(*slot);
        });
        auto searchKey=[this](wxKeyEvent& e){if(!referenceKey(e))e.Skip();};
        refs.search->Bind(wxEVT_CHAR_HOOK,searchKey);
        refs.search->Bind(wxEVT_KEY_DOWN,searchKey);
        refs.search->Bind(wxEVT_KILL_FOCUS,[this](wxFocusEvent& e){
            if(e.GetWindow()!=choices&&e.GetWindow()!=ime&&refs.search->IsShown())hideElement();
            e.Skip();
        });
        refs.sourceList=new wxListBox(editorPane,wxID_ANY);
        refs.sourceList->SetName("Document references");refs.sourceList->Hide();
        refs.sourceList->Bind(wxEVT_LISTBOX,[this](wxCommandEvent&){chooseSourceReference();});
        source->Bind(wxEVT_STC_CHARADDED,[this](wxStyledTextEvent& e){
            safely([&]{completeSourceReference();});e.Skip();
        });
        source->Bind(wxEVT_KILL_FOCUS,[this](wxFocusEvent& e){
            if(e.GetWindow()!=refs.sourceList)dismissSourceReferences();
            e.Skip();
        });
        auto sourceKey=[this](wxKeyEvent& e){
            if(!refs.sourceList->IsShown()){e.Skip();return;}
            int key=e.GetKeyCode();
            if(key==WXK_ESCAPE){dismissSourceReferences();return;}
            if(navigateReferences(refs.sourceList,key,refs.navigating))return;
            if(key==WXK_RETURN||key==WXK_NUMPAD_ENTER||key==WXK_TAB){chooseSourceReference();return;}
            if(key==WXK_BACK||key==WXK_DELETE)CallAfter([this]{safely([&]{completeSourceReference();});});
            else if(key==WXK_LEFT||key==WXK_RIGHT||key==WXK_HOME||key==WXK_END||e.ControlDown())dismissSourceReferences();
            e.Skip();
        };
        source->Bind(wxEVT_CHAR_HOOK,sourceKey);
        source->Bind(wxEVT_KEY_DOWN,sourceKey);
        source->Bind(wxEVT_LEFT_DOWN,[this](wxMouseEvent& e){dismissSourceReferences();e.Skip();});
    }
    void fillPicker(){
        if(!picking)return;
        auto v=str(ime->GetValue());if(v.empty()||v[0]!='\\'){closePicker();return;}
        bool env=v.rfind("\\begin{",0)==0;
        bool arg=env||!keyCommand.empty();
        auto brace=v.find('{');
        if(!keyCommand.empty()&&brace==v.npos){hideReferenceEditor();keyCommand.clear();arg=false;choices->Show();}
        if(!keyCommand.empty()){
            auto end=v.find('}',brace+1);
            if(end!=v.npos){takeCommand(false,v.substr(brace+1,end-brace-1),v.substr(end+1));return;}
            if(auto slot=currentReference()){
                refs.search->ChangeValue(utf(slot->token));
                displayReferences(*slot);
            }else closePicker();
            return;
        }
        auto q=arg?v.substr(brace+1):v.substr(1);
        auto boundary=arg?q.find('}'):q.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ@");
        if(boundary!=q.npos){
            std::string rest=q.substr(boundary+(arg?1:0));
            takeCommand(false,q.substr(0,boundary),rest);return;
        }
        suggestions.clear();
        auto offer=[&](const CommandChoice& item){
            auto name=utf(item.name),query=utf(q);
            bool match=arg&&!env?name.Lower().Contains(query.Lower())||utf(item.description).Lower().Contains(query.Lower()):
                name.Lower().StartsWith(query.Lower());
            if(!match)return;
            if(item.name==q)suggestions.insert(suggestions.begin(),item);else suggestions.push_back(item);
        };
        {
            if(!env)for(auto& it:commandCatalog){
                static const std::set<std::string> initial={"autoref","eqref","ref","cite","sim","approx","alpha","beta","pm","times","leq","infty"};
                if(q.empty()&&!initial.count(it.name))continue;
                static const std::map<std::string,std::string> required={{"autoref","hyperref"},{"nameref","hyperref"},{"eqref","amsmath"},{"cref","cleveref"},{"Cref","cleveref"},{"citep","natbib"},{"citet","natbib"}};
                auto pkg=required.find(it.name);if(pkg!=required.end()&&it.name!=q&&!packages.count(pkg->second))continue;
                offer(it);
            }
            static const CommandChoice environments[]={{"equation","Numbered equation",'f'},{"equation*","Unnumbered equation",'f'},
                {"align","Aligned equations",'f'},{"align*","Unnumbered aligned equations",'f'},{"gather","Centred equations",'f'},
                {"itemize","Bulleted list",'l'},{"enumerate","Numbered list",'l'},{"description","Description list",'l'},
                {"quote","Quotation",'b'},{"center","Centred lines",'b'}};
            for(auto& item:environments){
                if(item.kind=='f'&&item.name!="equation"&&!packages.count("amsmath"))continue;
                offer(item);
            }
            for(auto& item:declaredEnvironments)offer(item);
        }
        if(suggestions.size()>14)suggestions.resize(14);
        choices->Freeze();choices->Clear();
        for(auto& item:suggestions)choices->Append(utf(item.name)+"     "+utf(item.description));
        if(!suggestions.empty()&&(!q.empty()||arg))choices->SetSelection(0);
        choices->Thaw();
    }
    void takeCommand(bool selected,std::string name={},std::string rest={}){
        auto v=str(ime->GetValue());
        bool env=v.rfind("\\begin{",0)==0;char kind=env?'b':0;
        if(selected&&keyCommand.empty()){
            int k=choices->GetSelection();
            if(k!=wxNOT_FOUND&&size_t(k)<suggestions.size()){name=suggestions[k].name;kind=suggestions[k].kind;}
            else name=(!keyCommand.empty()||env)?v.substr(v.find('{')+1):v.substr(1);
        }
        if(!kind)for(auto& c:commandCatalog)if(c.name==name){kind=c.kind;break;}
        if(!keyCommand.empty()){
            auto slot=currentReference();
            if(selected&&slot){
                if(!refs.matches.empty()){
                    auto index=refs.matches.at(std::max(0,choices->GetSelection()));
                    auto complete=slot->complete(refs.entries.at(index).key);
                    name=complete.substr(slot->prefix.size(),complete.size()-slot->prefix.size()-1);
                }else name=slot->keys;
            }
            auto command=keyCommand;closePicker();ime->SetFocus();
            if(name.find_first_not_of(" \t\r\n")==name.npos)return;
            int pos=source->GetSelectionStart();auto text=str(source->GetText());
            char prev=pos>0?text[pos-1]:0;
            bool tie=prev&&(std::isalnum(static_cast<unsigned char>(prev))||std::string(".,;:)]}").find(prev)!=std::string::npos);
            int back=pos-2;
            while(back>=0&&text[back]=='\\')--back;
            if((pos-2-back)%2)tie=false;
            auto ref="\\"+command+"{"+name+"}",basic="\\ref{"+name+"}";
            std::string kind;
            for(auto& entry:refs.entries)if(entry.key==name){kind=entry.kind;break;}
            if(command=="eqref"&&!packages.count("amsmath"))ref="("+basic+")";
            if(command=="nameref"&&!packages.count("hyperref"))ref=basic;
            if((command=="autoref"&&!packages.count("hyperref"))||
               ((command=="cref"||command=="Cref")&&!packages.count("cleveref"))){
                if(kind=="Equation")ref=packages.count("amsmath")?"Equation~\\eqref{"+name+"}":"Equation~("+basic+")";
                else ref=kind.empty()||kind=="Item"?basic:kind+"~"+basic;
            }
            applyEdit(pageReplace(text,pos,source->GetSelectionEnd(),(tie?"~":"")+ref));
        }else if(kind=='c'||kind=='r'){
            keyCommand=name;
            ime->ChangeValue(utf("\\"+name+"{"+(rest.rfind("{",0)==0?rest.substr(1):"")));
            ime->SetInsertionPointEnd();ime->SetFocus();
            if(auto slot=currentReference())showReferenceEditor(*slot);
            fillPicker();return;
        }else{
            closePicker();ime->SetFocus();auto text=str(source->GetText());int pos=source->GetCurrentPos();
            if(env||kind=='b'||kind=='l'||kind=='f'){
                if(name.empty())return;
                if(name=="itemize"||name=="enumerate"||name=="description")kind='l';
                if(name=="equation"||name=="equation*"||name=="align"||name=="align*"||name=="gather")kind='f';
                applyEdit(pageEnvironment(text,pos,pos,name,kind,""));
                if(kind=='f'){
                    auto ranges=findElements(str(source->GetText()));
                    if(auto elem=elementAt(ranges,source->GetCurrentPos())){peekElement(*elem,pageInputPosition);editElement();}
                }
            }else if(!name.empty()){
                char next=rest.empty()?0:rest.front();applyEdit(pageCommand(text,pos,name,kind,next));
                if(next=='_'||next=='^')rest.erase(0,1);
            }else if(!rest.empty()){applyEdit(pageReplace(text,pos,pos,"\\"+rest));return;}
        }
        if(!rest.empty())typeOnPage(utf(rest));
    }

    void importReference(){
        if(!project||file.empty()||!flush())return;
        hideElement();
        if(!addReference(this,*project,file,*source,queuedSources))return;
        drawFiles();
        if(dirty)flush();
        else if(!queuedSources.empty()){
            ++revision;valid=false;compile();gitTimer.StartOnce(300);
        }
        report("Added reference");
    }
    bool figureAction(bool paste){
        if(!showingDoc())return false;
        if(!flush())return true;
        bool changed=paste?figures.paste(*project,file,*source,queuedSources)
                          :figures.edit(this,*project,file,*source,queuedSources);
        if(changed){drawFiles();flush();canvas->Refresh(false);}
        return changed;
    }
    bool figureUndo(bool redo){
        if(!project||!figures.undo(*project,file,*source,queuedSources,redo))return false;
        drawFiles();flush();canvas->Refresh(false);
        return true;
    }
    void undoEdit(bool redo){
        endGesture();
        hideElement();undoList.reset();generated=false;generatedPosition.reset();
        if(!figureUndo(redo)){
            if(redo&&source->CanRedo())source->Redo();
            if(!redo&&source->CanUndo())source->Undo();
        }
        anchor=source->GetCurrentPos();
        canvas->Refresh(false);
    }
    void hideElement(){
        if(editingElement)endGesture();
        hideReferenceEditor();
        if(picking)closePicker();
        bool shown=activeElement.has_value();
        activeElement.reset();freshFormula=false;elementPage=-1;hovering=false;
        elementHint->Hide();
        if(editingElement){
            editingElement=false;ime->ChangeValue("");ime->SetName("Page text input");
            inputClip->SetSize(pageInputPosition.x,pageInputPosition.y,1,1);
            ime->SetSize(0,0,180,48);
        }
        if(shown)canvas->Refresh(false);
    }
    // An element's ink on page n (page units), near nearY: a formula's glyphs and rules (a
    // fraction bar, a radical); a command's whole. None when the page does not show it.
    std::optional<wxRect2DDouble> inkOf(const Element& e,int n,double nearY){
        if(n<0||size_t(n)>=pages.size()||size_t(n)>=pageChanges.size())return {};
        const auto& page=pages[n];
        // (a formula's body: an equation's number comes from its \end)
        int from=e.body<e.endBody?e.body:e.start,to=e.body<e.endBody?e.endBody:std::max(e.end,e.start+1);
        double x0=1e20,y0=1e20,x1=-1e20,y1=-1e20;
        for(const auto& i:page.items){
            if(!i.character()&&i.kind!='R')continue;
            if(i.source.file.empty()||i.source.file.lexically_normal()!=file)continue;
            auto at=liveSpan(i.source,pageChanges[n]).offset;
            if(at<from||at>=to)continue;
            double l,t,r,b;
            if(i.kind=='R'){l=i.x;r=i.x+i.w;t=i.y-i.h;b=i.y;}
            else{const auto& f=page.fonts.at(i.font);l=i.x;r=i.x+std::max(.1,painter->advance(page,i));t=i.y-f.size*.78;b=i.y+f.size*.22;}
            if(std::abs((t+b)/2-nearY)>200)continue;
            x0=std::min(x0,l);y0=std::min(y0,t);x1=std::max(x1,r);y1=std::max(y1,b);
        }
        if(x1<x0)return {};
        return wxRect2DDouble(x0,y0,x1-x0,y1-y0);
    }
    std::optional<wxRect2DDouble> elementInk(){
        if(!activeElement)return {};
        return inkOf(*activeElement,elementPage,elementNearY);
    }
    // The ink in view coordinates.
    std::optional<wxRect> inkInView(){
        auto ink=elementInk();if(!ink)return {};
        const auto& sheet=sheets[elementPage];
        auto tl=canvas->CalcScrolledPosition(wxPoint(int(sheet.x+ink->m_x*sheet.scale),int(sheet.y+ink->m_y*sheet.scale)));
        auto br=canvas->CalcScrolledPosition(wxPoint(int(sheet.x+(ink->m_x+ink->m_width)*sheet.scale),int(sheet.y+(ink->m_y+ink->m_height)*sheet.scale)));
        return wxRect(tl,br);
    }
    // Where the LaTeX box goes: under the element's ink, clear of it (above it if there is no
    // room), centred on it, in the view; under pt when the page does not show the element.
    wxPoint elementBoxAt(wxSize s,wxPoint pt){
        auto bounds=canvas->GetClientSize();
        int cx=pt.x,below=pt.y+16,above=pt.y-16;
        if(auto ink=inkInView()){cx=ink->x+ink->width/2;below=ink->GetBottom()+12;above=ink->y-12;}
        int y=below+s.y<=bounds.y-4||above-s.y<4?below:above-s.y;
        return {std::clamp(cx-s.x/2,4,std::max(4,bounds.x-s.x-4)),std::clamp(y,4,std::max(4,bounds.y-s.y-4))};
    }
    void locateElement(wxPoint pt){
        elementPage=-1;
        auto u=canvas->CalcUnscrolledPosition(pt);
        for(size_t n=0;n<sheets.size();++n){
            const auto& b=sheets[n];
            if(u.y<b.y-8||u.y>b.y+b.h+8)continue;
            elementPage=int(n);elementNearY=(u.y-b.y)/b.scale;break;
        }
    }
    // The LaTeX box: the source in the editor's font, wrapped at words to the box's width as the
    // editor wraps it; as wide as its longest line (up to 560 px), up to 8 lines high.
    static std::vector<wxString> wrapped(const wxString& text,wxDC& dc,int width){
        std::vector<wxString> rows;
        for(auto& line:wxSplit(text,'\n','\0')){
            wxString row;
            for(auto& word:wxSplit(line,' ','\0')){
                auto next=row.empty()?word:row+" "+word;
                if(!row.empty()&&dc.GetTextExtent(next).x>width){rows.push_back(row);row=word;}
                else row=next;
            }
            rows.push_back(row);
        }
        return rows;
    }
    wxSize formulaBox(const wxString& text){
        auto bounds=canvas->GetClientSize();
        wxClientDC dc(ime);dc.SetFont(ime->GetFont());
        int widest=0;for(auto& l:wxSplit(text,'\n','\0'))widest=std::max(widest,dc.GetTextExtent(l).x);
        int w=std::clamp(widest+2*boxPad+12+2*dc.GetCharWidth(),140,std::max(140,std::min(560,bounds.x-12)));
        int width=w-2*boxPad-8,rows=0;
        for(auto& row:wrapped(text,dc,width))
            rows+=std::max(1,(dc.GetTextExtent(row).x+width-1)/width);
        return {w,2*boxPad+std::clamp(rows,1,8)*(ime->GetCharHeight()+1)+2};
    }
    wxString elementSource(const Element& e){
        auto s=source->GetTextRange(e.body,e.endBody);
        s.Replace("\r\n","\n");s.Replace("\t"," ");
        return s;
    }
    void peekElement(const Element& element,wxPoint pt){
        activeElement=element;locateElement(pt);
        auto size=formulaBox(elementSource(element));
        elementHint->SetSize(wxRect(elementBoxAt(size,pt),size));
        elementHint->Show();elementHint->Raise();elementHint->Refresh();canvas->Refresh(false);
    }
    // A box's card: rounded, a soft shadow; the editor's border in the accent colour.
    void paintCard(wxAutoBufferedPaintDC& dc,wxSize s,bool focused){
        dc.SetBackground(wxBrush(Painter::paperColor(theme=="Night")));dc.Clear();
        std::unique_ptr<wxGraphicsContext> gc(wxGraphicsContext::Create(dc));if(!gc)return;
        gc->SetBrush(*wxTRANSPARENT_BRUSH);
        for(int d=3;d>=1;--d){gc->SetPen(wxPen(wxColour(0,0,0,10*(4-d))));gc->DrawRoundedRectangle(d-.5,d+.5,s.x-2.*d,s.y-2.*d,7);}
        gc->SetBrush(wxBrush(card));gc->SetPen(wxPen(focused?accent:line,focused?1.5:1));
        gc->DrawRoundedRectangle(1,1,s.x-2.5,s.y-3.,6);
    }
    void paintHint(){
        wxAutoBufferedPaintDC dc(elementHint);auto s=elementHint->GetClientSize();
        paintCard(dc,s,false);
        if(!activeElement)return;
        dc.SetFont(ime->GetFont());dc.SetTextForeground(ink);dc.SetBackgroundMode(wxTRANSPARENT);
        int y=boxPad,h=ime->GetCharHeight()+1,n=0;
        for(auto& row:wrapped(elementSource(*activeElement),dc,s.x-2*boxPad-8)){
            if(n++==8)break;
            dc.DrawText(row,boxPad+3,y);y+=h;
        }
    }
    // The page input's frame: a card when it is more than the hidden 1x1 input (the command picker,
    // a reference's search, a formula's editor).
    void paintInputFrame(){
        wxAutoBufferedPaintDC dc(inputClip);auto s=inputClip->GetClientSize();
        if(s.x<8||s.y<8){dc.SetBackground(wxBrush(Painter::paperColor(theme=="Night")));dc.Clear();return;}
        paintCard(dc,s,editingElement&&!refs.search->IsShown());
    }
    void layoutFormulaEditor(bool place){
        if(!editingElement||refs.search->IsShown())return;
        auto size=formulaBox(ime->GetValue());
        auto at=place?elementBoxAt(size,inputClip->GetPosition()):inputClip->GetPosition();
        inputClip->SetSize(wxRect(at,size));
        ime->SetSize(boxPad+2,boxPad,size.x-2*boxPad-4,size.y-2*boxPad);
        inputClip->Refresh();
    }
    // The pointer over a formula (or a command TeX prints, as \cite) shows its LaTeX under it.
    void hoverAt(wxPoint pt){
        if(editingElement||picking||drag||!project||!showingDoc()||pages.empty()||!valid)return;
        if(activeElement&&!hovering)return;   // (the caret's own: the keys show and hide it)
        if(hovering&&elementHint->IsShown()){
            // (on its way to the box: the formula, the box and the gap between them)
            auto ink=inkInView();auto box=elementHint->GetRect();
            if(ink&&ink->Union(box).Inflate(4).Contains(pt))return;
        }
        const Element* found=nullptr;
        if(auto hit=mapped(pt);hit&&hit->glyph.file.lexically_normal()==file){
            prepareStops();
            if(auto e=elementAt(elements,hit->glyph.offset);e&&overInk(*e,pt))found=e;
        }
        if(found){
            if(hovering&&activeElement&&activeElement->start==found->start&&elementHint->IsShown())return;
            peekElement(*found,pt);hovering=true;
        }else if(hovering)hideElement();
    }
    // pt (view coordinates) on the element's ink as its page shows it.
    bool overInk(const Element& e,wxPoint pt){
        auto u=canvas->CalcUnscrolledPosition(pt);
        for(size_t n=0;n<sheets.size();++n){
            const auto& b=sheets[n];
            if(u.y<b.y||u.y>b.y+b.h)continue;
            double px=(u.x-b.x)/b.scale,py=(u.y-b.y)/b.scale,m=4/b.scale;
            auto ink=inkOf(e,int(n),py);
            return ink&&ink->m_x-m<=px&&px<=ink->m_x+ink->m_width+m&&ink->m_y-m<=py&&py<=ink->m_y+ink->m_height+m;
        }
        return false;
    }
    void editElement(){
        if(!activeElement)return;
        auto e=*activeElement;
        auto value=source->GetTextRange(e.body,e.endBody);
        // Resize the focused page input in place. Keys already in the OS queue
        // must continue to reach the same native window when the formula closes.
        pageInputPosition=inputClip->GetPosition();editingElement=true;hovering=false;ime->SetName("LaTeX source");
        if(elementHint->IsShown())inputClip->Move(elementHint->GetPosition());
        elementHint->Hide();ime->ChangeValue(value);
        layoutFormulaEditor(true);
        inputClip->Show();inputClip->Raise();ime->SetFocus();
        auto p=std::clamp(source->GetCurrentPos(),e.body,e.endBody);
        ime->SetInsertionPoint(source->GetTextRange(e.body,p).length());
        openReferenceEditor();
        canvas->Refresh(false);
    }
    void closeElement(bool escape){
        if(!activeElement)return;
        auto e=*activeElement;
        int target=e.end;
        if(escape){
            auto prefix=ime->GetRange(0,ime->GetInsertionPoint());
            prefix.Replace("\r\n","\n");
            if(source->GetEOLMode()==wxSTC_EOL_CRLF)prefix.Replace("\n","\r\n");
            target=std::min(e.endBody,e.body+int(str(prefix).size()));
        }
        if(freshFormula && e.body==e.endBody){
            auto literal=source->GetTextRange(e.start,e.body)=="\\["?"\\$\\$":"\\$";
            source->SetTargetStart(e.start);source->SetTargetEnd(e.end);
            target=e.start+source->ReplaceTarget(literal);
        }
        endGesture();source->GotoPos(target);hideElement();ime->SetFocus();canvas->Refresh(false);
    }
    void typeOnPage(const wxString& value){
        trace("type");
        if(generated){generatedFeedback();return;}
        undoList.reset();
        hideElement();
        int a=source->GetSelectionStart(),b=source->GetSelectionEnd();
        if(value=="\\"&&a==b&&canTypeCommand(str(source->GetText()),a)){endGesture();startPicker();return;}
        if(value=="$"){
            endGesture();
            auto text=str(source->GetText());
            if(canTypeDollar(text,a,b)){
                auto selected=source->GetSelectedText();
                if(a==b)groupGesture(Gesture::Formula);
                source->ReplaceSelection("\\("+selected+"\\)");
                if(a!=b){source->GotoPos(b+2);return;}
                source->GotoPos(a+2);
                peekElement({a,a+2,a+2,a+4},inputClip->GetPosition());
                freshFormula=true;editElement();return;
            }
        }
        auto content=str(source->GetText());
        groupGesture(Gesture::Typing);
        auto edit=pageTyped(content,a,b,str(value));
        if(value==" "&&a==b&&edit&&edit->insert.find("\\begin{")!=std::string::npos){
            auto original=content.substr(edit->a,a-edit->a)+" "+content.substr(a,edit->b-a);
            undoList=Edit{edit->a,edit->a+int(edit->insert.size()),original,a+1};
        }
        applyEdit(edit);
    }
    bool currentPredictionForPass(size_t n) const{
        return predicting(n)&&revision==runRevision;
    }
    bool predictEdit(const Edit& edit){
        if(!pageFocus||!painter||pages.empty()||edit.b-edit.a>512||edit.insert.size()>32||
           edit.caret!=edit.a+int(edit.insert.size())||
           (edit.insert.empty()&&edit.a==edit.b))return false;
        if(!std::all_of(edit.insert.begin(),edit.insert.end(),[](unsigned char c){
            return (c>='a'&&c<='z')||(c>='A'&&c<='Z')||(c>='0'&&c<='9')||
                std::string_view(" ,.!?:;()-/").find(c)!=std::string_view::npos;
        }))return false;
        const auto erased=edit.a==edit.b?std::string{}:str(source->GetTextRange(edit.a,edit.b));
        if(erased.size()!=size_t(edit.b-edit.a)||erased.find_first_of("\\{}$%&#^_~\r\n")!=std::string::npos)return false;
        if(predicted&&predicted->revision==revision)
            return painter->predict(predicted->page,file,edit.a,erased,edit.insert,predicted->damage);
        const int top=canvas->GetViewStart().y,bottom=top+canvas->GetClientSize().y;
        for(size_t n=0;n<sheets.size();++n){
            const auto& sheet=sheets[n];
            if(sheet.y>bottom||sheet.y+sheet.h<top||pageChanges[n]!=pendingChanges.size())continue;
            Page page=pages[n];
            wxRect2DDouble damage(0,0,0,0);
            if(!painter->predict(page,file,edit.a,erased,edit.insert,damage))continue;
            predicted=Prediction{n,revision,std::move(page),damage};
            return true;
        }
        return false;
    }
    void applyEdit(const std::optional<Edit>& edit){
        if(!edit)return;
        bool echo=predictEdit(*edit);
        if(edit->a!=edit->b||!edit->insert.empty()){
            if(!echo&&predicted&&predicted->revision==revision){
                // A structural edit needs TeX. Keep the last visible text as
                // the base for hit testing and repaints until that pass arrives.
                const auto n=predicted->n;
                pages[n]=std::move(predicted->page);
                pageKeys[n]+="~edit"+std::to_string(revision);
                pageLines[n].clear();
                pageChanges[n]=pendingChanges.size();
                predicted.reset();
            }
            applyingPrediction=echo;
            source->SetTargetStart(edit->a);source->SetTargetEnd(edit->b);
            source->ReplaceTarget(utf(edit->insert));
            applyingPrediction=false;
        }
        source->GotoPos(edit->caret);anchor=edit->caret;
        if(echo){
            predicted->revision=revision;
            // Show the local run before starting a pass or touching disk.
            auto n=predicted->n;
            if(showMarks&&!blobs.empty())updateLiveMarks(str(source->GetText()));
            echoing=n<sheets.size()&&!flash&&!zoomTimer.IsRunning()&&canvas->GetContentScaleFactor()==1&&
                (!commentsShown||(comments.threads().empty()&&!commentCard->composing()))&&
                sheets[n].x==std::round(sheets[n].x)&&sheets[n].y==std::round(sheets[n].y);
            if(echoing)canvas->RefreshRect(echoRect(),false);
            else canvas->Refresh(false);
            canvas->Update();echoing=false;trace("predicted");
        }else if((edit->a!=edit->b||!edit->insert.empty())&&residentUsable())caretTimer.StartOnce(60);
        else canvas->Refresh(false);
    }
    void replaceElement(){
        if(!activeElement||!editingElement)return;
        groupGesture(Gesture::Formula);
        auto& e=*activeElement;
        auto value=ime->GetValue();
        if(freshFormula && value.EndsWith("$") && ime->GetInsertionPoint()==ime->GetLastPosition()){
            size_t i=value.size()-1,slashes=0;
            while(i>0 && value[--i]=='\\')++slashes;
            if(slashes%2==0){
                value.RemoveLast();ime->ChangeValue(value);
                if(value.empty() && source->GetTextRange(e.start,e.body)=="\\("){
                    source->SetTargetStart(e.start);source->SetTargetEnd(e.end);
                    source->ReplaceTarget("\\[\\]");return;
                }
                // The closing dollar is a keystroke in the editor, outside the formula body.
                if(str(value)==str(source->GetTextRange(e.body,e.endBody))){closeElement(false);return;}
            }
        }
        // Keep the source file's native line endings when the user enters multiple lines.
        value.Replace("\r\n","\n");
        if(source->GetEOLMode()==wxSTC_EOL_CRLF)value.Replace("\n","\r\n");
        int length=int(str(value).size());
        source->SetTargetStart(e.body);source->SetTargetEnd(e.endBody);source->ReplaceTarget(value);
        e.end+=length-(e.endBody-e.body);e.endBody=e.body+length;
        if(refs.reopened)refreshReferenceEditor();
        layoutFormulaEditor(false);
    }
    std::vector<int> wordStarts,paragraphStarts;
    std::vector<double> lineMargins,baselines;
    std::map<int,Element> visibleElements;
    std::map<int,int> letters;
    void prepareStops(){
        if(stopsReady)return;
        const auto content=str(source->GetText());
        int length=int(content.size());
        elements=findElements(content,&bodyBounds);
        stops.clear();wordStarts.clear();paragraphStarts.clear();visibleElements.clear();
        lineMargins.assign(1,0);baselines.assign(1,0);
        letters=encodedLetters(content);
        struct Ends {Stop first,last;};
        std::map<int,Ends> edges;
        int line=0;
        for(size_t n=0;n<pages.size();++n){
            const auto& page=displayPage(n);
            double baselineY=-1,lineStart=0,em=0;
            const int pageStart=line+1;
            int columnStart=line+1;
            double margin=page.width;
            auto finishColumn=[&]{
                // Single-column pages keep absolute x, including across page breaks.
                lineMargins.resize(line+1);
                for(int i=columnStart;i<=line;++i)lineMargins[i]=margin;
                columnStart=line+1; margin=page.width;
            };
            for(size_t index=0;index<page.items.size();++index){
                const auto& glyph=page.items[index];
                if(!glyph.character()||glyph.source.file.native()!=file.native())continue;
                const auto& span=glyph.source;
                int offset=span.offset,spanLength=span.length;
                if(!valid&&!predicting(n)&&pageChanges[n]!=pendingChanges.size()){
                    auto adjusted=liveSpan(span,pageChanges[n]);
                    offset=adjusted.offset;spanLength=adjusted.length;
                }
                if(offset<0||offset>=length||spanLength<=0)continue;
                if(content[offset]=='\\'&&!generatedLabel(content,offset).empty())continue;
                const double size=page.fonts.at(glyph.font).size;
                // TeX ships columns in reading order. A return to an earlier
                // baseline well to the right starts a new column on this page.
                // A justified space, a citation or a superscript in the
                // middle of a line is neither a gutter nor a new line.
                double height=std::max(size,em);
                bool column=baselineY>=0&&glyph.y<baselineY-height*.68&&
                    glyph.x-lineStart>page.width*.2;
                if(column)finishColumn();
                if(column||baselineY<0||std::abs(glyph.y-baselineY)>height*.68){
                    ++line;baselineY=glyph.y;em=size;lineStart=glyph.x;
                    baselines.push_back(baselineY);
                }else if(size>em){
                    baselines[line]=baselineY=glyph.y;em=size;
                }
                margin=std::min(margin,glyph.x);
                auto [left,right]=painter->caretEdges(page,index);
                normalizeLetter(letters,offset,spanLength);
                Stop a{offset,n,left,glyph.y,size,line};
                Stop b{std::min(length,offset+spanLength),n,right,glyph.y,size,line,true};
                if(auto e=elementAt(elements,a.offset);e&&e->closed){
                    auto [it,first]=edges.try_emplace(e->start,Ends{a,b});
                    auto& edge=it->second;
                    if(!first){
                        if(a.line==edge.first.line&&a.x<edge.first.x)edge.first=a;
                        if(b.line>edge.last.line||b.x>edge.last.x)edge.last=b;
                    }
                    continue;
                }
                stops.push_back(a);
                // Several letters can share one TeX ligature glyph.
                if(spanLength>1&&content[a.offset]!='\\'){
                    int count=source->CountCharacters(a.offset,b.offset),pos=a.offset;
                    for(int j=1;j<count;++j){
                        pos=source->PositionAfter(pos);
                        stops.push_back({pos,n,a.x+(b.x-a.x)*j/count,a.y,size,line});
                    }
                }
                stops.push_back(b);
            }
            if(columnStart==pageStart)margin=0;
            finishColumn();
        }
        for(const auto& e:elements){
            auto found=edges.find(e.start);if(found==edges.end())continue;
            auto a=found->second.first,b=found->second.last;
            a.offset=e.start;b.offset=e.end;
            stops.push_back(a);stops.push_back(b);
            visibleElements.emplace(e.start,e);
            wordStarts.push_back(e.start);wordStarts.push_back(e.end);
        }
        std::stable_sort(stops.begin(),stops.end(),[](const Stop& a,const Stop& b){return a.offset<b.offset;});
        auto word=[](unsigned char c){return std::isalnum(c)||c>=128;};
        for(const auto& stop:stops){
            int p=stop.offset;
            if(p>=length||(!word(content[p])&&!letters.count(p)))continue;
            if(p&&(word(content[p-1])||content[p-1]=='\\'))continue;
            // The closing brace of an encoded letter, e.g. in M\"{o}ln,
            // belongs to the word. It is not a separator before the l.
            if(p&&content[p-1]=='}'&&letterEdge(p,false))continue;
            wordStarts.push_back(p);
        }
        if(!stops.empty()){
            wordStarts.push_back(stops.front().offset);
            wordStarts.push_back(stops.back().offset);
        }
        std::sort(wordStarts.begin(),wordStarts.end());
        wordStarts.erase(std::unique(wordStarts.begin(),wordStarts.end()),wordStarts.end());
        stopsReady=true;
    }
    const Stop* stopAt(int p,bool wordStart=false) const {
        auto it=std::lower_bound(stops.begin(),stops.end(),p,[](const Stop& s,int off){return s.offset<off;});
        if(it==stops.end()||it->offset!=p)return nullptr;
        // As in preview.js, a running head or repeated text may display one
        // source offset several times. Stay with the copy the user is editing.
        auto best=it;
        if(caretLocation||wordStart){
            const auto& at=caretLocation?*caretLocation:*it;
            auto distance=[&](const Stop& s){
                // At a wrap the same offset can end the previous line and
                // start a word. Word jumps always prefer the leading edge.
                return std::make_tuple(wordStart&&s.trailing,std::abs(double(s.page)-at.page),
                                       4*std::abs(s.y-at.y)+std::abs(s.x-at.x));
            };
            for(++it;it!=stops.end()&&it->offset==p;++it)
                if(distance(*it)<distance(*best))best=it;
        }
        return &*best;
    }
    void selectOnPage(int fixed,int moving){
        // wxTextEntry::SetSelection sets ordered bounds, which collapses a
        // backwards selection. Scintilla keeps anchor and caret independently.
        anchor=fixed;
        source->SetAnchor(fixed);
        source->SetCurrentPos(moving);
    }
    void revealStop(const Stop& stop,const Element* preview=nullptr){
        caretLocation=stop;
        const auto& box=sheets.at(stop.page);
        int x=int(box.x+stop.x*box.scale),y=int(box.y+stop.y*box.scale);
        int left=canvas->GetViewStart().x,width=canvas->GetClientSize().x;
        if(x<left+16||x>left+width-16)canvas->Scroll(std::max(0,x-width/2),-1);
        int top=canvas->GetViewStart().y,height=canvas->GetClientSize().y;
        if(y<top+16||y>top+height-16)canvas->Scroll(-1,std::max(0,y-height/2));
        wxPoint pt=canvas->CalcScrolledPosition(wxPoint(x,y));
        inputClip->Move(pt+wxPoint(4,4));
        if(preview)peekElement(*preview,pt);
        source->EnsureCaretVisible();
        canvas->Refresh(false);
    }
    std::optional<Stop> footer(size_t index) const {
        for(const auto& item:pages[index].items){
            if(!item.source.file.empty()||item.code<'0'||item.code>'9'||item.y<pages[index].height*.75)continue;
            return Stop{0,index,item.x,item.y,pages[index].fonts.at(item.font).size};
        }
        return {};
    }
    void focusGenerated(const Stop& at){
        generated=true;pageFocus=true;generatedPosition=at;
        source->GotoPos(source->GetCurrentPos());
        generatedName="Generated page number";
        inputClip->Show();ime->SetFocus();revealStop(at);
    }
    void leaveGenerated(bool forward){
        prepareStops();
        const Stop* target=nullptr;
        const auto& at=*generatedPosition;
        for(const auto& stop:stops){
            bool after=std::tie(stop.page,stop.y,stop.x)>std::tie(at.page,at.y,at.x);
            if(after!=forward)continue;
            if(!target||((std::tie(stop.page,stop.y,stop.x)<std::tie(target->page,target->y,target->x))==forward))
                target=&stop;
        }
        if(!target)return;
        generated=false;generatedPosition.reset();report("");
        selectOnPage(target->offset,target->offset);revealStop(*target);
    }
    const Element* edgeElement(int pos,bool forward) const {
        auto e=elementAt(elements,forward?pos:pos-1);
        return e&&e->closed&&(forward?e->start:e->end)==pos?e:nullptr;
    }
    // Arrow movement and deletion must use the same byte boundaries, even
    // while an edit or undo is still being typeset.
    std::optional<int> letterEdge(int pos,bool forward) const {
        auto it=letters.upper_bound(forward?pos:pos-1);
        if(it==letters.begin())return {};
        --it;
        if(forward?pos>=it->second:pos>it->second)return {};
        return forward?it->second:it->first;
    }
    static bool sameGap(const Stop& a,const Stop& b){
        constexpr double tolerance=.3*65536*pixel;
        return a.page==b.page&&std::abs(a.x-b.x)<=tolerance&&std::abs(a.y-b.y)<=tolerance;
    }
    bool moveOnPage(int key,bool extend){
        const bool horizontal=key==WXK_LEFT||key==WXK_RIGHT;
        const bool vertical=key==WXK_DOWN||key==WXK_UP;
        if(!vertical)preferredX.reset();
        const bool forward=key==WXK_RIGHT||key==WXK_DOWN||key==WXK_END;
        const int pos=source->GetCurrentPos();
        int a=source->GetSelectionStart(),b=source->GetSelectionEnd();
        const int fixed=source->GetAnchor();
        hideElement();
        if(horizontal&&!extend&&a!=b){
            int edge=forward?b:a;
            selectOnPage(edge,edge);
            if(valid)if(auto stop=stopAt(edge))revealStop(*stop);
            canvas->Refresh(false);return true;
        }
        // Even while TeX is busy, navigate the displayed letters. Moving
        // through raw source bytes here can put the next edit inside a macro.
        prepareStops();
        if(stops.empty())return true;
        const Stop* next=nullptr;
        const Element* atom=nullptr;
        auto here=stopAt(pos);
        if(horizontal){
            auto it=std::lower_bound(stops.begin(),stops.end(),pos+int(forward),
                [](const Stop& s,int p){return s.offset<p;});
            // A formatting command or a brace can put two distinct source
            // boundaries at the same printed gap. Cross both in one keypress
            // without discarding either insertion point for clicks or edits.
            while(forward?it!=stops.end():it!=stops.begin()){
                int offset=forward?it->offset:std::prev(it)->offset;
                do{if(forward)++it;else --it;}
                while(forward?(it!=stops.end()&&it->offset==offset):(it!=stops.begin()&&std::prev(it)->offset==offset));
                const auto* candidate=stopAt(offset);
                if(here&&sameGap(*here,*candidate)&&!edgeElement(offset,forward))continue;
                // Left and Right land at the same source boundary inside
                // formatted text, even when a closing brace shares the gap.
                if(!forward)while(it!=stops.begin()&&!edgeElement(candidate->offset,false)){
                    auto prior=stopAt(std::prev(it)->offset);
                    if(!sameGap(*prior,*candidate)||edgeElement(prior->offset,true))break;
                    candidate=prior;
                    do{--it;}while(it!=stops.begin()&&std::prev(it)->offset==candidate->offset);
                }
                next=candidate;
                break;
            }
            if(auto inside=elementAt(elements,pos);inside&&pos>inside->start){
                next=stopAt(forward?inside->end:inside->start);
            }else if(next){
                auto e=edgeElement(pos,forward);
                if(!e){
                    e=edgeElement(next->offset,forward);
                    if(e){
                        int gap=forward?e->start-1:e->end;
                        auto c=source->GetCharAt(gap);
                        if(c!='~'&&c!='{'&&c!='}'&&!std::isspace(static_cast<unsigned char>(c)))e=nullptr;
                    }
                }
                if(e&&e->body!=e->start&&visibleElements.count(e->start))atom=e;
            }
        }else if(here){
            if(vertical&&!preferredX)preferredX=here->x-lineMargins.at(here->line);
            int bestLine=std::numeric_limits<int>::max();
            double bestX=std::numeric_limits<double>::max();
            auto selected=elementAt(elements,a);
            if(!selected||selected->start!=a||selected->end!=b)selected=nullptr;
            for(const auto& s:stops){
                int distance=forward?s.line-here->line:here->line-s.line;
                if(vertical?distance<=0:distance!=0)continue;
                if(vertical&&selected&&s.offset>=a&&s.offset<=b)continue;
                double dx=vertical?std::abs(s.x-lineMargins.at(s.line)-*preferredX):(forward?-s.x:s.x);
                if(vertical&&std::abs(s.y-baselines.at(s.line))>.3*65536*pixel)dx+=3*65781.76*pixel;
                if(distance<bestLine||(distance==bestLine&&
                   (dx<bestX-.01||(std::abs(dx-bestX)<.01&&next&&(forward?s.offset>next->offset:s.offset<next->offset))))){
                    bestLine=distance;bestX=dx;next=&s;
                }
            }
            if(vertical&&next){
                atom=edgeElement(next->offset,true);
                if(!atom)atom=edgeElement(next->offset,false);
                if(atom&&atom->body==atom->start)atom=nullptr;
            }
        }
        if(horizontal&&!extend&&here&&(!next||here->page!=next->page)){
            if(forward||here->page>0){
                if(auto mark=footer(forward?here->page:here->page-1)){
                    focusGenerated(*mark);return true;
                }
            }
        }
        if(atom)next=stopAt(forward?atom->end:atom->start);
        if(!next)return true;
        int base=atom?(forward?atom->start:atom->end):next->offset;
        selectOnPage(extend?fixed:base,next->offset);
        auto preview=atom?atom:edgeElement(next->offset,true);
        if(!atom&&preview&&preview->body!=preview->start)preview=nullptr;
        revealStop(*next,extend?nullptr:preview);
        return true;
    }
    // Index paragraph starts once per layout. Keep hard-wrapped lines together
    // and skip commands in comments. Repeated Ctrl+Up/Down then cost a lookup.
    void prepareParagraphs(){
        if(!paragraphStarts.empty()||wordStarts.empty())return;
        const auto text=str(source->GetText());
        auto boundary=[&](int p){
            auto it=std::lower_bound(wordStarts.begin(),wordStarts.end(),p);
            if(it!=wordStarts.end()&&(paragraphStarts.empty()||paragraphStarts.back()!=*it))
                paragraphStarts.push_back(*it);
        };
        boundary(0);
        boundary(bodyBounds.first);
        for(int p=bodyBounds.first;p<bodyBounds.second;){
            char c=text[p++];
            if(c=='%'){
                while(p<bodyBounds.second&&text[p]!='\n')++p;
            }else if(c=='\n'){
                int q=p;
                while(q<bodyBounds.second&&(text[q]==' '||text[q]=='\t'||text[q]=='\r'))++q;
                if(q<bodyBounds.second&&text[q]=='\n')boundary(q+1);
            }else if(c=='\\'&&p<bodyBounds.second){
                int start=p;
                while(p<bodyBounds.second&&(std::isalpha(static_cast<unsigned char>(text[p]))||text[p]=='@'))++p;
                if(p==start){++p;continue;}
                auto name=std::string_view(text).substr(start,p-start);
                if(name=="par"||name=="item"||name=="newpage"||name=="clearpage"||name=="maketitle")
                    boundary(p);
            }
        }
        boundary(wordStarts.back());
    }
    int adjacentWord(int pos,bool forward,bool paragraph=false){
        // Use the same visible stops as plain arrows, including predictions
        // and source offsets rebased over edits while a TeX pass is pending.
        prepareStops();
        if(paragraph)prepareParagraphs();
        const auto& targets=paragraph?paragraphStarts:wordStarts;
        auto it=std::lower_bound(targets.begin(),targets.end(),pos+int(forward));
        auto here=stopAt(pos);
        while(forward?it!=targets.end():it!=targets.begin()){
            int offset=forward?*it++:*--it;
            auto next=stopAt(offset,true);
            if(next&&(!here||!sameGap(*here,*next)))return offset;
        }
        return pos;
    }
    // Offsets a..b of path selected in the source, the line centred. From the Document view the
    // LaTeX view takes its place; Split keeps both.
    void showSource(const fs::path& path,int a,int b){
        endGesture();hideElement();
        if(file!=path)selectFile(path,false);
        if(file!=path)return;
        generated=false;generatedPosition.reset();preferredX.reset();pageFocus=false;caret.reset();inputClip->Hide();
        if(view==View::Document)mode(View::Latex);
        a=std::clamp(a,0,source->GetTextLength());b=std::clamp(b,a,source->GetTextLength());
        source->SetSelection(a,b);
        int line=source->VisibleFromDocLine(source->LineFromPosition(a));
        source->SetFirstVisibleLine(std::max(0,line-source->LinesOnScreen()/2));
        source->SetFocus();canvas->Refresh(false);
    }
    std::string textOf(const fs::path& path){
        if(path==file)return str(source->GetText());
        auto pending=queuedSources.find(path);
        return pending!=queuedSources.end()?pending->second:bytes(project->mirror/path);
    }
    // The image drawn under a canvas point: its page and item.
    std::optional<std::pair<size_t,size_t>> imageAt(const wxPoint& pt){
        auto at=canvas->CalcUnscrolledPosition(pt);
        for(size_t n=0;n<sheets.size()&&n<pages.size();++n){
            const auto& sheet=sheets[n];
            if(at.y<sheet.y||at.y>sheet.y+sheet.h)continue;
            double x=(at.x-sheet.x)/sheet.scale,y=(at.y-sheet.y)/sheet.scale;
            for(size_t i=0;i<pages[n].items.size();++i){
                if(pages[n].items[i].kind!='I')continue;
                auto box=imageBox(pages[n],i,n);
                if(x>=box.x0&&x<=box.x1&&y>=box.y0&&y<=box.y1)return std::make_pair(n,i);
            }
        }
        return {};
    }
    // The figure environment (or \includegraphics) that drew an image, in the open file first.
    bool showFigureSource(size_t pageIndex,size_t itemIndex){
        auto key=figurePathKey(pages[pageIndex].items[itemIndex].image.generic_u8string());
        int occurrence=0;
        for(size_t n=0;n<=pageIndex;++n)for(size_t i=0;i<pages[n].items.size();++i){
            if(n==pageIndex&&i==itemIndex)break;
            const auto& item=pages[n].items[i];
            if(item.kind=='I'&&figurePathKey(item.image.generic_u8string())==key)++occurrence;
        }
        std::vector<fs::path> order;
        if(isTex(file))order.push_back(file);
        for(auto& f:project->files)if(isTex(f)&&f!=file)order.push_back(f);
        for(auto& f:order){
            if(auto range=figureInText(textOf(f),pages[pageIndex].items[itemIndex].image.generic_u8string(),occurrence)){
                showSource(f,range->start,range->end);return true;
            }
        }
        return false;
    }
    // Where source offsets a..b of the open file are on the pages: the first line's box.
    std::optional<PageBox> placeOf(int a,int b,bool allowNearest=true){
        std::optional<PageBox> nearest;int distance=std::numeric_limits<int>::max();
        for(size_t n=0;n<pages.size();++n){
            const auto& page=pages[n];
            std::optional<PageBox> found;double baseline=0;
            for(const auto& item:page.items){
                if(item.source.file!=file||!item.character())continue;
                auto font=page.fonts.find(item.font);if(font==page.fonts.end())continue;
                auto span=liveSpan(item.source,pageChanges[n]);
                int s=span.offset,e=span.offset+std::max(1,span.length);
                double size=font->second.size;
                PageBox box{n,item.x,item.y-size*.78,item.x+painter->advance(page,item),item.y+size*.22};
                if(b>a?(e>a&&s<b):(s<=a&&a<e)){
                    if(!found){found=box;baseline=item.y;}
                    else if(std::abs(item.y-baseline)<size*.5){
                        found->x0=std::min(found->x0,box.x0);found->x1=std::max(found->x1,box.x1);
                        found->y0=std::min(found->y0,box.y0);found->y1=std::max(found->y1,box.y1);
                    }
                }else if(!found){
                    int d=s>=a?s-a:a-e+1;
                    if(d<distance){distance=d;nearest=box;}
                }
            }
            if(found)return found;
        }
        return allowNearest?nearest:std::nullopt;
    }
    // The pages scrolled to show a box a third of the way down the view.
    void scrollToBox(const PageBox& box){
        if(box.page>=sheets.size())return;
        const auto& sheet=sheets[box.page];
        auto size=canvas->GetClientSize();
        int y=int(sheet.y+box.y0*sheet.scale)-size.y/3;
        int x=int(sheet.x+box.x0*sheet.scale),left=canvas->GetViewStart().x;
        canvas->Scroll(x<left+16||x>left+size.x-16?std::max(0,x-size.x/2):-1,std::max(0,y));
    }
    // Both the context menu and double-click use the same source-to-page mapping.
    // Split keeps the keyboard focus in the source and flashes the target.
    void revealFromSource(int pos){
        if(!showingDoc()||view==View::Document)return;
        int a=source->GetSelectionStart(),b=source->GetSelectionEnd();
        bool word=a<b&&a<=pos&&pos<=b;
        std::optional<PageBox> target;bool figure=false;
        if(auto image=figureAtOffset(str(source->GetText()),pos)){
            auto key=figurePathKey(*image);
            for(size_t n=0;n<pages.size()&&!target;++n)for(size_t i=0;i<pages[n].items.size();++i){
                const auto& item=pages[n].items[i];
                if(item.kind!='I')continue;
                auto name=figurePathKey(item.image.generic_u8string());
                if(name==key||(name.size()>key.size()&&name.compare(name.size()-key.size(),key.size(),key)==0)){
                    target=imageBox(pages[n],i,n);figure=true;break;
                }
            }
        }
        if(!target)target=word?placeOf(a,b):placeOf(pos,pos);
        if(view==View::Latex){
            mode(View::Document);
            // An unrendered file (or a preview still loading) has no source map yet.
            if(!target){canvas->SetFocus();return;}
            scrollToBox(*target);
            if(!figure){
                hideElement();generated=false;generatedPosition.reset();preferredX.reset();
                if(word)selectOnPage(a,b);else selectOnPage(pos,pos);
                caret=Span{file,word?a:pos,word?b-a:0};pageFocus=true;
                const auto& sheet=sheets[target->page];
                auto pt=canvas->CalcScrolledPosition(wxPoint(int(sheet.x+target->x1*sheet.scale),int(sheet.y+target->y1*sheet.scale)));
                inputClip->Move(pt+wxPoint(4,4));inputClip->Show();ime->SetFocus();
            }else showFlash(*target);
            canvas->Refresh(false);
        }else if(target){
            scrollToBox(*target);showFlash(*target);
        }
    }
    void showFlash(const PageBox& box){
        flash=Flash{box,wxGetLocalTimeMillis()};flashTimer.Start(40);canvas->Refresh(false);
    }
    void drawFlash(wxGraphicsContext& gc,size_t n,double k){
        if(!flash||flash->box.page!=n)return;
        double t=(wxGetLocalTimeMillis()-flash->start).ToDouble(),alpha=t<1100?1:std::max(0.,1-(t-1100)/500);
        const auto& b=flash->box;double pad=2/k;
        gc.SetBrush(wxBrush(wxColour(255,190,0,int(115*alpha))));
        gc.SetPen(wxPen(wxColour(255,170,0,int(204*alpha)),2/k));
        gc.DrawRoundedRectangle(b.x0-pad,b.y0-pad,b.x1-b.x0+2*pad,b.y1-b.y0+2*pad,3/k);
    }
    void pageClick(wxMouseEvent& e,bool word){
        endGesture();
        auto pt=canvas->CalcUnscrolledPosition(e.GetPosition());
        for(const auto& pin:pins)if(pin.rect.Contains(pt)){auto id=pin.id;openThread(id,Where::Page);return;}
        // A click elsewhere folds the open thread; a new comment's card stays until posted or cancelled.
        if(commentCard->open()&&!commentCard->composing())commentCard->fold();
        if(!project||!showingDoc())return;
        // A double-clicked figure: its LaTeX selected in the source.
        const bool stay=word&&view==View::Document&&!GetMenuBar()->IsChecked(CmdSwitchOnDoubleClick);
        if(word)if(auto image=imageAt(e.GetPosition());image&&(stay||showFigureSource(image->first,image->second)))return;
        auto i=mapped(e.GetPosition());if(!i)return;
        preferredX.reset();
        undoList.reset();
        auto hit=i->glyph;hideElement();auto f=hit.file.lexically_normal();
        generatedPosition.reset();
        generated=f.empty();
        generatedName="Generated text";
        if(generated){
            auto pt=canvas->CalcUnscrolledPosition(e.GetPosition());
            for(size_t n=0;n<sheets.size();++n){
                const auto& sheet=sheets[n];
                if(pt.y<sheet.y||pt.y>sheet.y+sheet.h)continue;
                if(auto mark=footer(n);mark&&std::abs((pt.y-sheet.y)/sheet.scale-mark->y)<mark->height){
                    focusGenerated(*mark);return;
                }
            }
            source->GotoPos(source->GetCurrentPos());pageFocus=false;
            inputClip->Move(e.GetX()+4,e.GetY()+4);inputClip->Show();ime->SetFocus();canvas->Refresh();return;
        }
        if(!within(project->mirror,project->mirror/f)||
           std::find(project->files.begin(),project->files.end(),f)==project->files.end()){
            generated=true;
            if(f.extension()==".bbl")generatedName="Generated bibliography";
            inputClip->Show();ime->SetFocus();return;
        }
        if(file!=f)selectFile(f,false);if(file!=f)return;
        if(valid)prepareStops();
        else{
            auto text=str(source->GetText());
            elements=findElements(text,&bodyBounds);letters=encodedLetters(text);
        }
        normalizeLetter(letters,i->glyph.offset,i->glyph.length);
        hit=i->glyph;
        int p=word?std::clamp(hit.offset,0,source->GetTextLength()):clickOffset(*i);
        caretLocation.reset();
        for(size_t n=0;n<sheets.size();++n){
            const auto& box=sheets[n];
            if(pt.y>=box.y&&pt.y<=box.y+box.h){
                caretLocation=Stop{p,n,(pt.x-box.x)/box.scale,(pt.y-box.y)/box.scale,0};
                break;
            }
        }
        auto label=generatedLabel(str(source->GetText()),hit.offset);
        generated=!label.empty();
        if(generated){p=hit.offset;generatedName=utf(label);}
        auto element=elementAt(elements,hit.offset);
        if(stay&&!element&&!generated&&GetMenuBar()->IsChecked(CmdSelectParagraph)){
            auto [a,b]=sourceParagraph(str(source->GetText()),p);
            selectOnPage(a,b);
        }else if(word)selectOnPage(source->WordStartPosition(p,true),source->WordEndPosition(p,true));
        else selectOnPage(e.ShiftDown()&&caret?source->GetAnchor():p,p);
        // The Document view: a double-clicked word, formula or citation shows its LaTeX instead.
        if(word&&!stay&&!generated&&view==View::Document){
            int a=element?element->start:source->GetSelectionStart(),b=element?element->end:source->GetSelectionEnd();
            showSource(file,a,b);return;
        }
        if(!generated&&!e.ShiftDown() && element){
            peekElement(*element,e.GetPosition());
            if(element->body==element->start)selectOnPage(element->start,element->end);
        }
        source->EnsureCaretVisible();caret=hit;pageFocus=true;drag=!word;
        // Keep the IME near the click without covering the pointer. The second
        // physical click of a double-click must still land on the canvas.
        inputClip->Move(e.GetX()+4,e.GetY()+4);inputClip->Show();ime->SetFocus();canvas->Refresh();
        // (a click on a formula edits it in its box, under it)
        if(element&&!generated&&!e.ShiftDown()&&(word||overInk(*element,e.GetPosition()))){drag=false;editElement();}
    }
    void pageKey(wxKeyEvent& e){
        int key=e.GetKeyCode();bool ctrl=e.ControlDown(),ext=e.ShiftDown();
        if(ctrl||e.AltDown()||key==WXK_ESCAPE||key==WXK_RETURN||key==WXK_NUMPAD_ENTER||
           key==WXK_HOME||key==WXK_END||(key>=WXK_LEFT&&key<=WXK_DOWN))endGesture();
        if(key==WXK_BACK&&!ctrl&&undoList){applyEdit(undoList);undoList.reset();return;}
        if(key!=WXK_SHIFT&&key!=WXK_CONTROL)undoList.reset();
        if(generated){
            if(generatedPosition&&(key==WXK_LEFT||key==WXK_RIGHT||key==WXK_UP||key==WXK_DOWN)){
                leaveGenerated(key==WXK_RIGHT||key==WXK_DOWN);return;
            }
            generatedPosition.reset();
            if(key==WXK_LEFT||key==WXK_RIGHT||key==WXK_UP||key==WXK_DOWN||key==WXK_HOME||key==WXK_END)generated=false;
            else if(key!=WXK_ESCAPE){generatedFeedback();return;}
        }
        if((key==WXK_RETURN || key==WXK_NUMPAD_ENTER) && activeElement && !ext){editElement();return;}
        if((ctrl&&key=='4')||(e.AltDown()&&(key=='='||e.GetUnicodeKey()=='='))){
            typeOnPage("$");return;
        }
        if(key==WXK_LEFT||key==WXK_RIGHT||key==WXK_UP||key==WXK_DOWN||key==WXK_HOME||key==WXK_END){
            if(!ctrl && moveOnPage(key,ext))return;
        }
        hideElement();
        if(ctrl){
            if(key=='A'){
                if(!stopsReady)findElements(str(source->GetText()),&bodyBounds);
                selectOnPage(bodyBounds.first,bodyBounds.second);
            }
            else if(key==WXK_LEFT||key==WXK_RIGHT||key==WXK_UP||key==WXK_DOWN||key==WXK_HOME||key==WXK_END){
                preferredX.reset();
                prepareStops();
                if(stops.empty())return;
                navigationTimer.StartOnce(180);
                bool forward=key==WXK_RIGHT||key==WXK_DOWN||key==WXK_END;
                int next=key==WXK_HOME?stops.front().offset:key==WXK_END?stops.back().offset:
                    adjacentWord(source->GetCurrentPos(),forward,key==WXK_UP||key==WXK_DOWN);
                selectOnPage(ext?source->GetAnchor():next,next);
                if(auto stop=stopAt(next,true))revealStop(*stop);
            }
            else if(key==WXK_BACK||key==WXK_DELETE){
                bool forward=key==WXK_DELETE;
                int pos=source->GetCurrentPos();
                auto text=str(source->GetText());
                int a=source->GetSelectionStart(),b=source->GetSelectionEnd();
                if(a!=b)applyEdit(pageReplace(text,a,b,""));
                else{
                    int next=adjacentWord(pos,forward);
                    a=std::min(pos,next);b=std::max(pos,next);
                    auto span=text.substr(a,b-a);
                    applyEdit(!span.empty()&&span.find_first_of("\\{}$%&#^_~")==std::string::npos?
                        pageReplace(text,a,b,""):pageDelete(text,pos,forward?1:-1));
                }
            }
            else if(key=='C'||key=='X'||key=='V'){if(!pageClipboard(key))return;}
            else if(key=='S')flush();
            else{e.Skip();return;}
        }else if(key==WXK_BACK||key==WXK_DELETE){
            trace("delete");
            groupGesture(Gesture::Deleting);
            int a=source->GetSelectionStart(),b=source->GetSelectionEnd();
            auto text=str(source->GetText());
            if(!stopsReady){elements=findElements(text,&bodyBounds);letters=encodedLetters(text);}
            if(a==b){
                bool forward=key==WXK_DELETE;
                if(auto atom=edgeElement(a,forward)){a=atom->start;b=atom->end;}
                else if(auto dest=letterEdge(a,forward)){
                    auto start=forward?letterEdge(*dest,false):dest;
                    if(start){a=*start;b=letters.at(a);}
                }
            }
            if(a!=b&&((a==bodyBounds.first&&b==bodyBounds.second)||
               (edgeElement(a,true)&&edgeElement(a,true)->end==b)||letters.count(a)&&letters.at(a)==b))
                applyEdit(Edit{a,b,"",a});
            else applyEdit(a==b?pageDelete(text,a,key==WXK_BACK?-1:1):pageReplace(text,a,b,""));
        }
        else if(key==WXK_RETURN || key==WXK_NUMPAD_ENTER){
            source->BeginUndoAction();
            int a=source->GetSelectionStart(),b=source->GetSelectionEnd();
            if(a!=b)applyEdit(pageReplace(str(source->GetText()),a,b,""));
            applyEdit(pageEnter(str(source->GetText()),source->GetCurrentPos(),ext));
            source->EndUndoAction();
        }
        else if(key==WXK_LEFT){if(ext)source->CharLeftExtend();else source->CharLeft();}
        else if(key==WXK_RIGHT){if(ext)source->CharRightExtend();else source->CharRight();}
        else if(key==WXK_UP){if(ext)source->LineUpExtend();else source->LineUp();}
        else if(key==WXK_DOWN){if(ext)source->LineDownExtend();else source->LineDown();}
        else if(key==WXK_HOME){if(ext)source->HomeExtend();else source->Home();}
        else if(key==WXK_END){if(ext)source->LineEndExtend();else source->LineEnd();}
        else if(key==WXK_ESCAPE){source->GotoPos(source->GetCurrentPos());anchor=source->GetCurrentPos();}
        else if(key==WXK_TAB)return;
        else {e.Skip();return;}
        if(!caretTimer.IsRunning())canvas->Refresh(false);
    }
    // Copy, cut or paste on the page, with the selection's LaTeX markup. False: a figure was pasted.
    bool pageClipboard(int key){
        if(key=='V'&&figureAction(true))return false;
        wxClipboardLocker lock;if(!lock)return true;
        int a=source->GetSelectionStart(),b=source->GetSelectionEnd();auto text=str(source->GetText());
        if(key=='V'){
            wxTextDataObject data;
            if(wxTheClipboard->GetData(data))applyEdit(pagePaste(text,a,b,str(data.GetText())));
        }else if(a!=b){
            auto copy=pageCopy(text,a,b);
            if(wxTheClipboard->SetData(new wxTextDataObject(utf(copy)))&&key=='X')applyEdit(pageCut(text,a,b));
        }
        return true;
    }
    void insertEnvironment(const std::string& name,char kind){
        endGesture();hideElement();
        auto text=str(source->GetText());int a=source->GetSelectionStart(),b=source->GetSelectionEnd();
        applyEdit(pageEnvironment(text,a,b,name,kind,""));
        if(kind=='f'){
            auto ranges=findElements(str(source->GetText()));
            if(auto elem=elementAt(ranges,source->GetCurrentPos())){peekElement(*elem,inputClip->GetPosition());editElement();return;}
        }
        ime->SetFocus();
    }
    // A figure cropped from its page, with its caption: to the clipboard, or saved as a PNG.
    void figureImage(std::pair<size_t,size_t> at,bool save){
        auto path=pages[at.first].items[at.second].image.generic_u8string();
        FigureQuery query;query.paths={path};query.page=int(at.first)+1;
        auto box=findFigure(pages,*painter,query);
        if(!box)box=imageBox(pages[at.first],at.second,at.first);
        auto image=renderRegion(*painter,pages[box->page],project->mirror,*box,1100);
        if(save){
            wxFileDialog dialog(this,"Save figure image",label(project->folder),label(fs::u8path(path).stem())+".png",
                                "PNG images (*.png)|*.png",wxFD_SAVE|wxFD_OVERWRITE_PROMPT);
            if(dialog.ShowModal()!=wxID_OK)return;
            report(image.SaveFile(dialog.GetPath(),wxBITMAP_TYPE_PNG)?"Figure image saved":"Could not save the figure image");
        }else{
            wxClipboardLocker lock;
            if(!!lock&&wxTheClipboard->SetData(new wxBitmapDataObject(wxBitmap(image))))report("Figure image copied");
        }
    }
    void sourceMenu(wxContextMenuEvent& e){
        const bool keyboard=e.GetPosition()==wxDefaultPosition;
        int pos=source->GetCurrentPos();
        auto pt=keyboard?source->PointFromPosition(pos):source->ScreenToClient(e.GetPosition());
        if(!keyboard){
            int hit=source->PositionFromPoint(pt);
            if(hit>=0)pos=hit;
            if(pos<source->GetSelectionStart()||pos>source->GetSelectionEnd())source->GotoPos(pos);
        }
        source->SetFocus();
        const bool selected=source->GetSelectionStart()!=source->GetSelectionEnd();
        const bool writable=!source->GetReadOnly();
        enum {Undo=3200,Redo,Cut,Copy,Paste,Delete,SelectAll,Comment,Document};
        wxMenu menu;
        menu.Append(Undo,"Undo\tCtrl+Z")->Enable(writable&&source->CanUndo());
        menu.Append(Redo,"Redo\tCtrl+Y")->Enable(writable&&source->CanRedo());
        menu.AppendSeparator();
        menu.Append(Cut,"Cut\tCtrl+X")->Enable(writable&&selected);
        menu.Append(Copy,"Copy\tCtrl+C")->Enable(selected);
        menu.Append(Paste,"Paste\tCtrl+V")->Enable(writable&&source->CanPaste());
        menu.Append(Delete,"Delete\tDel")->Enable(writable&&selected);
        menu.AppendSeparator();
        menu.Append(SelectAll,"Select all\tCtrl+A");
        if(commentsShown)menu.Append(Comment,"Add comment\tCtrl+Alt+M")->Enable(!file.empty());
        if(showingDoc()){menu.AppendSeparator();menu.Append(Document,"Go to document");}
        switch(source->GetPopupMenuSelectionFromUser(menu,pt)){
        case Undo:undoEdit(false);break;
        case Redo:undoEdit(true);break;
        case Cut:source->Cut();break;
        case Copy:source->Copy();break;
        case Paste:if(!figureAction(true))source->Paste();break;
        case Delete:source->Clear();break;
        case SelectAll:source->SelectAll();break;
        case Comment:startComment();break;
        case Document:revealFromSource(pos);break;
        }
    }
    // The pages' right-click menu: clipboard, an Insert submenu, Add comment while comments are
    // shown, the figure's image, and the source of the place.
    void pageMenu(wxContextMenuEvent& e){
        if(!project||!showingDoc()||pages.empty())return;
        auto pt=e.GetPosition()==wxDefaultPosition?inputClip->GetPosition():canvas->ScreenToClient(e.GetPosition());
        auto image=imageAt(pt);
        auto hit=mapped(pt);
        if(hit&&!image){
            // A right-click away from the selection puts the caret there first, as a click does.
            int a=source->GetSelectionStart(),b=source->GetSelectionEnd();
            bool inside=pageFocus&&hit->glyph.file==file&&a<b&&hit->glyph.offset>=a&&hit->glyph.offset<b;
            if(!inside){wxMouseEvent click(wxEVT_LEFT_DOWN);click.SetPosition(pt);pageClick(click,false);drag=false;}
        }
        enum {Cut=3100,Copy,Paste,Reference,Equation,Bullets,Numbers,Comment,CopyFigure,SaveFigure,Source};
        bool editing=pageFocus&&!generated&&caret&&isTex(file);
        int a=source->GetSelectionStart(),b=source->GetSelectionEnd();
        auto text=str(source->GetText());
        bool equation=editing&&pageEnvironment(text,a,b,"equation",'f',"").has_value();
        bool list=editing&&pageEnvironment(text,a,b,"itemize",'l',"").has_value();
        bool reference=editing&&a==b&&canTypeCommand(text,a);
        wxMenu menu;
        menu.Append(Cut,"Cut\tCtrl+X")->Enable(editing&&a<b);
        menu.Append(Copy,"Copy\tCtrl+C")->Enable(pageFocus&&a<b);
        menu.Append(Paste,"Paste\tCtrl+V")->Enable(editing);
        menu.AppendSeparator();
        auto insert=new wxMenu;
        insert->Append(Reference,"Reference...")->Enable(reference);
        insert->Append(Equation,"Equation")->Enable(equation);
        insert->Append(Bullets,"Bulleted list")->Enable(list);
        insert->Append(Numbers,"Numbered list")->Enable(list);
        menu.AppendSubMenu(insert,"Insert")->Enable(reference||equation||list);
        if(commentsShown)menu.Append(Comment,"Add comment\tCtrl+Alt+M")->Enable(!file.empty());
        if(image){menu.AppendSeparator();menu.Append(CopyFigure,"Copy figure image");menu.Append(SaveFigure,"Save figure image...");}
        Span where=hit?hit->glyph:Span{};
        if(!where.file.empty()){menu.AppendSeparator();menu.Append(Source,"Go to source");}
        int choice=canvas->GetPopupMenuSelectionFromUser(menu,pt);
        switch(choice){
        case Cut:pageClipboard('X');break;
        case Copy:pageClipboard('C');break;
        case Paste:pageClipboard('V');break;
        case Reference:
            endGesture();startPicker();ime->ChangeValue("\\autoref{");ime->SetInsertionPointEnd();fillPicker();return;
        case Equation:insertEnvironment("equation",'f');return;
        case Bullets:insertEnvironment("itemize",'l');return;
        case Numbers:insertEnvironment("enumerate",'l');return;
        case Comment:startComment();return;
        case CopyFigure:case SaveFigure:figureImage(*image,choice==SaveFigure);break;
        case Source:showSource(where.file,where.offset,where.offset);return;
        default:break;
        }
        if(pageFocus)ime->SetFocus();
        canvas->Refresh(false);
    }
    void navigate(int direction){
        if(sheets.empty())return;int y=canvas->GetViewStart().y;
        size_t n=0;while(n+1<sheets.size()&&sheets[n+1].y-21<=y)++n;
        n=std::clamp(int(n)+direction,0,int(sheets.size()-1));canvas->Scroll(-1,int(sheets[n].y)-20);
    }
    // A file given to a running window (a .tex double-clicked in Explorer): show it if it is in this project.
    bool takeHandOff(const fs::path& path){
        if(!project||!within(project->folder,path))return false;
        auto relative=fs::weakly_canonical(path).lexically_relative(project->folder);
        CallAfter([this,relative]{if(IsIconized())Iconize(false);Raise();safely([&]{selectFile(relative,true);});});
        return true;
    }
#ifdef __WXMSW__
    WXLRESULT MSWWindowProc(WXUINT message,WXWPARAM wParam,WXLPARAM lParam)override{
        if(auto path=handOffMessage(message,(long long)lParam))return takeHandOff(*path)?1:0;
        LRESULT drawn;if(ui::menuBar(GetHWND(),message,lParam,drawn))return drawn;
        auto result=wxFrame::MSWWindowProc(message,wParam,lParam);
        ui::menuBarLine(GetHWND(),message);
        return result;
    }
#endif
#include "mcp_frame.inc"
#include "resident_frame.inc"
#include "find_frame.inc"
public:
    ~Frame() override {releaseDocuments();}
    Frame(const fs::path& initial,View initialView):wxFrame(nullptr,wxID_ANY,"GOATeX",wxDefaultPosition,{1440,900}){
        view=initialView;gitShown=settings.ReadBool("git",true);commentsShown=settings.ReadBool("comments",true);showMarks=settings.ReadBool("changes",true);
        showDeleted=settings.ReadBool("showDeleted",false);
        settings.Read("ratio",&ratio,.5);
        if(!(ratio>=.15 && ratio<=.85))ratio=.5;
        SetMinSize({760,440});root=panel(this,paper);auto main=new wxBoxSizer(wxVERTICAL);root->SetSizer(main);
        trace("frame");
        setWindowIcons();toolbar(main);makeFindBar(main);trace("toolbar");workspace(main);trace("workspace");
        mainSizer=main;
        startPage=new StartScreen(root,bin/"templates",bin/"goat.png",{
            [this](const fs::path& f){safely([&]{openWhenIdle(f);});},
            [this]{wxDirDialog dialog(this,"Open a paper's folder");if(dialog.ShowModal()==wxID_OK)safely([&]{openWhenIdle(pathOf(dialog.GetPath()));});},
            [this]{safely([&]{clonePaper();});},
            [this]{if(project)showStart(false);}});
        main->Add(startPage,1,wxEXPAND);startPage->Hide();
        menus();
        Bind(wxEVT_TIMER,[this](wxTimerEvent&){
            if(engine||exporter)return;
            idleTimer.Stop();auto f=std::move(whenIdle);whenIdle=nullptr;if(f)safely([&]{f();});
        },IdleTimer);
        theme=settings.Read("theme","System");applyTheme(true);trace("theme");
        SetBackgroundColour(paper);   // (what shows before the panels first paint: not white in dark mode)
        Bind(wxEVT_SYS_COLOUR_CHANGED,[this](wxSysColourChangedEvent& e){e.Skip();CallAfter([this]{applyTheme(true);});});
        Bind(wxEVT_TIMER,[this](wxTimerEvent&){
            // Pausing after the opening dollar must not leave an empty
            // pair of math delimiters as a separate undo step.
            if(freshFormula&&activeElement&&activeElement->body==activeElement->endBody)return;
            endGesture();
        },undoTimer.GetId());
        Bind(wxEVT_TIMER,[this](wxTimerEvent&){report("");},hintTimer.GetId());
        auto sourceShortcut=[this](wxKeyEvent& e){
            if(e.ControlDown()){
                const int key=e.GetKeyCode();
                if(key=='V'||key=='Z'||key=='Y'){
                    safely([&]{
                        if(key=='V'){if(!figureAction(true))e.Skip();}
                        else undoEdit(key=='Y'||e.ShiftDown());
                    });
                    return;
                }
            }
            e.Skip();
        };
        source->Bind(wxEVT_CHAR_HOOK,sourceShortcut);
        source->Bind(wxEVT_KEY_DOWN,sourceShortcut);
        source->Bind(wxEVT_STC_MODIFIED,[this](wxStyledTextEvent& e){
            if(loading||!project||file.empty())return;
            int type=e.GetModificationType();
            if(!(type&(wxSTC_MOD_INSERTTEXT|wxSTC_MOD_DELETETEXT)))return;
            preferredX.reset();
            int delta=(type&wxSTC_MOD_INSERTTEXT)?e.GetLength():-e.GetLength();
            if(!project->entry.empty())pendingChanges.push_back({file,e.GetPosition(),delta});
            if(comments.hasFile(file)||commentCard->composing())
                safely([&]{commentChange(e.GetPosition(),delta);markSource();});
        });
        source->Bind(wxEVT_STC_CHANGE,[this](wxStyledTextEvent&){if(loading||!project||file.empty())return;stopsReady=false;
            if(findBar.bar->IsShown()&&!findBar.replacing)findTimer.StartOnce(110);
            if(!dirty&&str(source->GetText())==baseline)return;
            if(!dirty)typingBurst.Start();
            ++revision;saveRetries=0;dirty=true;valid=false;report("editing...");trace("edit");
            if(applyingPrediction)predicted->revision=revision;
            // A short pause produces a frame promptly. Continuous typing also
            // produces frames, without starting a native process for every key.
            // With the resident engine at once (a newer key stops its pass: no process per key)
            // (posted: ahead of the page's repaint for the caret, a timer would come after it)
            if(residentUsable()){if(!flushQueued){flushQueued=true;CallAfter([this]{
                flushQueued=false;
                // Give a run of locally echoed keys a chance to coalesce. A
                // sustained burst still reaches TeX and autosave regularly.
                if(dirty&&predicted&&predicted->revision==revision&&typingBurst.Time()<240)
                    saveTimer.StartOnce(65);
                else safely([&]{flush(true);});
            });}}
            else saveTimer.StartOnce(std::clamp(90-int(typingBurst.Time()),1,24));
            // (the caret on the page: with the resident engine its new page is due in a few ms, and
            // painting the old one first only holds it up; drawn then, or after 60 ms)
            if(pageFocus&&!applyingPrediction){if(residentUsable())caretTimer.StartOnce(60);else canvas->Refresh(false);}});
        source->Bind(wxEVT_SET_FOCUS,[this](wxFocusEvent& e){endGesture();hideElement();undoList.reset();generated=false;pageFocus=false;canvas->Refresh(false);e.Skip();});
        ime->Bind(wxEVT_TEXT,[this](wxCommandEvent&){
            if(picking){safely([&]{fillPicker();});return;}
            if(editingElement){replaceElement();return;}
            auto value=ime->GetValue();
            if(!value.empty()){ime->ChangeValue("");typeOnPage(value);}
        });
        auto elementKey=[this](wxKeyEvent& e){
            int key=e.GetKeyCode();
            if(key==WXK_ESCAPE || ((key==WXK_RETURN||key==WXK_NUMPAD_ENTER)&&!e.ShiftDown())){
                closeElement(key==WXK_ESCAPE);
            }else if(e.ControlDown()&&key=='A'){ime->SelectAll();}
            else e.Skip();
        };
        ime->Bind(wxEVT_KILL_FOCUS,[this](wxFocusEvent& e){
            auto target=e.GetWindow();
            if(!(target==choices&&(picking||refs.reopened))&&!(target&&target==refs.search))hideElement();
            e.Skip();
        });
        elementHint->Bind(wxEVT_LEFT_DOWN,[this](wxMouseEvent&){safely([&]{
            // (the caret goes into the formula first: the editor opens with it there)
            if(activeElement){source->GotoPos(activeElement->endBody);ime->SetFocus();}
            editElement();});});
        // (the pointer off the formula and its box: the box goes)
        auto leave=[this](wxMouseEvent& e){e.Skip();CallAfter([this]{
            if(!hovering||editingElement)return;
            auto pt=canvas->ScreenToClient(wxGetMousePosition());
            auto ink=inkInView();auto box=elementHint->GetRect();
            if(!(ink?ink->Union(box):box).Inflate(4).Contains(pt))hideElement();
        });};
        canvas->Bind(wxEVT_LEAVE_WINDOW,leave);elementHint->Bind(wxEVT_LEAVE_WINDOW,leave);
        auto pageInputKey=[this,elementKey](wxKeyEvent& e){
            safely([&]{
                int key=e.GetKeyCode();
                if(!picking&&e.ControlDown()&&(key=='Z'||key=='Y')){
                    undoEdit(key=='Y'||e.ShiftDown());return;
                }
                if(referenceKey(e))return;
                if(!picking){if(editingElement)elementKey(e);else pageKey(e);return;}
                int count=int(suggestions.size());
                if(key==WXK_ESCAPE){closePicker();ime->SetFocus();}
                else if(key==WXK_RETURN||key==WXK_NUMPAD_ENTER||key==WXK_TAB)takeCommand(true);
                else if((key==WXK_DOWN||key==WXK_UP)&&count){
                    int old=choices->GetSelection();
                    choices->SetSelection(old<0?(key==WXK_DOWN?0:count-1):(old+(key==WXK_DOWN?1:count-1))%count);
                }else e.Skip();
            });
        };
        ime->Bind(wxEVT_CHAR_HOOK,pageInputKey);
        ime->Bind(wxEVT_KEY_DOWN,pageInputKey);
        bindReferenceEvents();
        canvas->Bind(wxEVT_PAINT,&Frame::paint,this);canvas->Bind(wxEVT_SIZE,[this](wxSizeEvent& e){e.Skip();arrangePages();});
        canvas->Bind(wxEVT_LEFT_DOWN,[this](wxMouseEvent& e){safely([&]{pageClick(e,false);});});
        canvas->Bind(wxEVT_LEFT_DCLICK,[this](wxMouseEvent& e){safely([&]{pageClick(e,true);});});
        canvas->Bind(wxEVT_LEFT_UP,[this](wxMouseEvent&){drag=false;});
        canvas->Bind(wxEVT_MOTION,[this](wxMouseEvent& e){
            if(!e.LeftIsDown())hoverComment(commentAtCanvas(e.GetPosition()),Where::Page);
            if(!drag||!e.LeftIsDown()||!pageFocus){safely([&]{hoverAt(e.GetPosition());});return;}
            auto hit=mapped(e.GetPosition());
            if(!hit||hit->glyph.file!=file)return;
            selectOnPage(anchor,clickOffset(*hit));canvas->Refresh(false);
        });
        Bind(wxEVT_TIMER,[this](wxTimerEvent&){updateZoomChoice();canvas->Refresh(false);},zoomTimer.GetId());
        Bind(wxEVT_TIMER,[this](wxTimerEvent&){safely([&]{
            if(!deferredFigures||!project||!painter)return;
            if(painter->loadingFigure()){navigationTimer.StartOnce(24);return;}
            // Only decode figures still on screen after the user stops.
            // Recheck the viewport after each worker finishes.
            int top=canvas->GetViewStart().y,bottom=top+canvas->GetClientSize().y;
            for(size_t n=0;n<sheets.size();++n){
                auto& box=sheets[n];
                if(box.y+box.h<top||box.y>bottom)continue;
                for(const auto& item:pages[n].items)if(item.kind=='I'&&painter->startFigure(project->mirror,item)){
                    navigationTimer.StartOnce(24);canvas->Refresh(false);return;
                }
            }
            deferredFigures=false;canvas->Refresh(false);
        });},navigationTimer.GetId());
        canvas->EnableTouchEvents(wxTOUCH_ZOOM_GESTURE);
        canvas->Bind(wxEVT_GESTURE_ZOOM,[this](wxZoomGestureEvent& e){
            if(e.IsGestureStart())gestureStart=zoomPercent;
            if(e.GetZoomFactor()>0)zoomAt(gestureStart*e.GetZoomFactor(),e.GetPosition(),true);
        });
        canvas->Bind(wxEVT_MOUSEWHEEL,[this](wxMouseEvent& e){
            if(e.ControlDown())zoomAt(zoomPercent+25.*e.GetWheelRotation()/std::max(1,e.GetWheelDelta()),e.GetPosition(),true);
            else{
                const bool horizontal=e.GetWheelAxis()==wxMOUSE_WHEEL_HORIZONTAL;
                const bool pan=horizontal||e.ShiftDown();
                auto& remainder=pan?wheelRemainderX:wheelRemainderY;
                // WM_MOUSEHWHEEL is positive to the right. A shifted vertical
                // wheel still uses the conventional positive-to-the-left sign.
                remainder+=horizontal?e.GetWheelRotation():-e.GetWheelRotation();
                int step=remainder/3;remainder%=3;
                if(step&&pan)canvas->Scroll(std::max(0,canvas->GetViewStart().x+step),-1);
                else if(step)canvas->Scroll(-1,std::max(0,canvas->GetViewStart().y+step));
            }
        });
        canvas->Bind(wxEVT_CONTEXT_MENU,[this](wxContextMenuEvent& e){safely([&]{pageMenu(e);});});
        canvas->Bind(wxEVT_LEAVE_WINDOW,[this](wxMouseEvent& e){hoverComment({},Where::Page);e.Skip();});
        source->Bind(wxEVT_MOTION,[this](wxMouseEvent& e){
            e.Skip();
            if(e.LeftIsDown()||!commentsShown||!project)return;
            int margins=source->GetMarginWidth(0)+source->GetMarginWidth(1);
            std::string id;
            if(e.GetX()<margins&&e.GetX()>=source->GetMarginWidth(0))
                id=commentOnLine(source->LineFromPosition(source->PositionFromPoint({margins+4,e.GetY()})));
            else if(e.GetX()>=margins){
                int pos=source->PositionFromPointClose(e.GetX(),e.GetY());
                if(pos>=0)id=commentAtSource(pos);
            }
            hoverComment(id,Where::Source);
        });
        source->Bind(wxEVT_LEAVE_WINDOW,[this](wxMouseEvent& e){hoverComment({},Where::Source);e.Skip();});
        source->Bind(wxEVT_STC_MARGINCLICK,[this](wxStyledTextEvent& e){
            if(e.GetMargin()!=1)return;
            auto id=commentOnLine(source->LineFromPosition(e.GetPosition()));
            if(!id.empty())openThread(id,Where::Source);
        });
        source->Bind(wxEVT_LEFT_DOWN,[this](wxMouseEvent& e){
            int margin=source->GetMarginWidth(0);
            bool pin=e.GetX()>=margin&&e.GetX()<margin+source->GetMarginWidth(1);
            if(!pin&&commentCard->open()&&!commentCard->composing())commentCard->fold();
            e.Skip();
        });
        source->Bind(wxEVT_STC_UPDATEUI,[this](wxStyledTextEvent& e){
            int pos=source->GetCurrentPos(),at=-1;
            for(int p:{pos,pos-1})if(p>=0&&std::strchr("{}[]()",source->GetCharAt(p))&&source->GetCharAt(p)){at=p;break;}
            if(at<0)source->BraceHighlight(wxSTC_INVALID_POSITION,wxSTC_INVALID_POSITION);
            else if(int match=source->BraceMatch(at);match>=0)source->BraceHighlight(at,match);
            else source->BraceBadLight(at);
            if(commentCard->open()&&commentCard->where()==Where::Source&&(e.GetUpdated()&(wxSTC_UPDATE_V_SCROLL|wxSTC_UPDATE_CONTENT)))
                CallAfter([this]{placeCard();});
            e.Skip();
        });
        Bind(wxEVT_TIMER,[this](wxTimerEvent&){foldLater();},foldTimer.GetId());
        source->UsePopUp(wxSTC_POPUP_NEVER);
        source->Bind(wxEVT_CONTEXT_MENU,[this](wxContextMenuEvent& e){safely([&]{sourceMenu(e);});});
        source->Bind(wxEVT_LEFT_DCLICK,[this](wxMouseEvent& e){
            if(!showingDoc()||e.GetX()<source->GetMarginWidth(0)+source->GetMarginWidth(1)){
                e.Skip();return;
            }
            int pos=source->PositionFromPoint(e.GetPosition());
            if(view==View::Latex){
                if(!GetMenuBar()->IsChecked(CmdSwitchOnDoubleClick)){
                    if(GetMenuBar()->IsChecked(CmdSelectWord)){e.Skip();return;}
                    auto [a,b]=sourceParagraph(str(source->GetText()),pos);
                    source->SetSelection(a,b);return;
                }
                // Take the clicked word even if Scintilla would extend a previous selection.
                source->SetSelection(source->WordStartPosition(pos,true),source->WordEndPosition(pos,true));
            }else e.Skip(); // Split keeps Scintilla's normal selection and flashes the preview.
            CallAfter([this,pos]{safely([&]{revealFromSource(pos);});});
        });
        Bind(wxEVT_TIMER,[this](wxTimerEvent&){
            if(!flash||(wxGetLocalTimeMillis()-flash->start).ToDouble()>1650){flash.reset();flashTimer.Stop();}
            canvas->Refresh(false);
        },flashTimer.GetId());
        Bind(wxEVT_TIMER,[this](wxTimerEvent&){
            if(!engine||closing||previewPass.runningBibtex||runEntry!=project->entry)return;
            try{publishPages(false);}
            catch(const std::exception&){pageTimer.Stop();} // retry at process exit
        },pageTimer.GetId());
        Bind(wxEVT_TIMER,[this](wxTimerEvent&){safely([&]{flush(residentUsable());});},SaveTimer);
        Bind(wxEVT_TIMER,[this](wxTimerEvent&){safely([&]{writeDisk();});},DiskTimer);
        Bind(wxEVT_TIMER,[this](wxTimerEvent&){canvas->Refresh(false);},CaretTimer);
        Bind(wxEVT_TIMER,[this](wxTimerEvent&){safely([&]{
            if(!project||!project->history.repository)return;
            if(!project->history.loaded)refreshGit();   // (if the first pass has not ended yet)
            else if(project->history.readChanges(project->folder)){
                if(!disk.due&&!dirty)editedSources.clear();
                drawHistory();compare();
            }
        });},GitTimer);
        Bind(wxEVT_TIMER,[this](wxTimerEvent&){safely([&]{if(theme=="System")applyTheme();external();});},WatchTimer);
        Bind(wxEVT_END_PROCESS,[this](wxProcessEvent& e){safely([&]{finished(e);});},Compile);
        Bind(wxEVT_END_PROCESS,[this](wxProcessEvent& e){safely([&]{exported(e);});},Export);
        Bind(wxEVT_END_PROCESS,[this](wxProcessEvent& e){safely([&]{preambleBuilt(e);});},Preamble);
        Bind(wxEVT_END_PROCESS,[this](wxProcessEvent& e){safely([&]{residentExited(e);});},ResidentExit);
        Bind(wxEVT_THREAD,[this](wxThreadEvent&){safely([&]{pollResident();});},ResidentLine);
        Bind(wxEVT_IDLE,[this](wxIdleEvent& e){
            if(residentIdle){residentIdle=false;safely([&]{pollResident();});}
            e.Skip();
        });
        wxAcceleratorEntry keys[]={{wxACCEL_CTRL,'O',CmdOpen},{wxACCEL_CTRL,'S',CmdSave},{wxACCEL_ALT,WXK_RIGHT,NextPage},{wxACCEL_ALT,WXK_LEFT,PrevPage},{wxACCEL_CTRL,'N',CmdNew},{wxACCEL_CTRL|wxACCEL_ALT,'M',CmdComment},
            {wxACCEL_CTRL,'F',CmdFind},{wxACCEL_CTRL,'H',CmdReplace},{wxACCEL_NORMAL,WXK_F3,CmdFindNext},{wxACCEL_SHIFT,WXK_F3,CmdFindPrevious}};
        Bind(wxEVT_MENU,[this](wxCommandEvent&){safely([&]{startComment();});},CmdComment);
        SetAcceleratorTable(wxAcceleratorTable(WXSIZEOF(keys),keys));
        Bind(wxEVT_MENU,[this](wxCommandEvent&){safely([&]{newPaper();});},CmdNew);
        Bind(wxEVT_MENU,[this](wxCommandEvent&){safely([&]{open({});});},CmdOpen);
        Bind(wxEVT_MENU,[this](wxCommandEvent&){safely([&]{if(flush())report("saved");});},CmdSave);
        Bind(wxEVT_MENU,[this](wxCommandEvent& e){navigate(e.GetId()==NextPage?1:-1);},NextPage,PrevPage);
        Bind(wxEVT_CLOSE_WINDOW,[this](wxCloseEvent& e){
            if(!flush()&&e.CanVeto()&&wxMessageBox("Discard the conflicting edit?","GOATeX",wxYES_NO|wxNO_DEFAULT,this)!=wxYES){e.Veto();return;}
            agentServer.stop();
            stopResident();
            if((engine||exporter||preambler)&&e.CanVeto()){closing=true;if(pid)wxProcess::Kill(pid,wxSIGKILL);if(exportPid)wxProcess::Kill(exportPid,wxSIGKILL);if(preamblePid)wxProcess::Kill(preamblePid,wxSIGKILL);e.Veto();return;}e.Skip();
        });
        watch.Start(3000);layout();trace("layout");
        startAgent();acceptHandOffs(GetHandle());
        trace("frame built");
        // Nothing to open (no file or folder given, no paper in the current folder): the start page.
        const bool blank=initial.empty()&&texFolderHere().empty();
        if(blank){opening=false;showStart(true);}
        CallAfter([this,initial,blank]{
            if(blank)return;
            trace("idle after start");
            // Paint all of the window before opening the project (its files are copied and
            // listed first: the window would stay as Windows first drew it, blank).
#ifdef __WXMSW__
            RedrawWindow((HWND)GetHandle(),nullptr,nullptr,RDW_INVALIDATE|RDW_ERASE|RDW_ALLCHILDREN|RDW_UPDATENOW);
#else
            Refresh(false);Update();
#endif
            trace("painted");
            auto folder=initial;
            fs::path show;
            // A file, as Explorer passes a double-clicked .tex: open the folder it is in and show it.
            if(!folder.empty()&&fs::is_regular_file(folder)){
                auto target=launchTarget(folder);folder=target.folder;show=target.file;
                if(largeFolder(folder)&&wxMessageBox("The folder "+utf(fs::path(folder).make_preferred().u8string())+" holds many files, and GOATeX copies "
                       "a project's files to typeset it. Open the folder anyway?","GOATeX",wxYES_NO|wxNO_DEFAULT|wxICON_QUESTION,this)!=wxYES){
                    folder.clear();show.clear();
                }
            }
            if(folder.empty())folder=texFolderHere();
            if(folder.empty()){opening=false;showStart(true);return;}
            safely([&]{open(folder);});
            if(!show.empty()&&project)safely([&]{selectFile(show,true);});
            if(opening){opening=false;canvas->Refresh(false);}
        });
    }
};
class App:public wxApp {
public:
    // `goatex-desktop --mcp`: the stdio bridge to the running app, before any window exists.
    bool Initialize(int& argc,wxChar** argv)override{
        if(argc>1&&wxString(argv[1])=="--mcp")std::exit(mcp::runBridge());
        return wxApp::Initialize(argc,argv);
    }
    bool OnInit()override{
        // --build-preambles: dump the bundled starters' preamble formats beside the
        // app (bin/preamble, for the installer; preamble.h), then exit.
        if(argc>1&&wxString(argv[1])=="--build-preambles"){
            std::exit(preamble::buildShipped(pathOf(wxStandardPaths::Get().GetExecutablePath()).parent_path()));
        }
        traceLine("app init");
        {
            auto bin=pathOf(wxStandardPaths::Get().GetExecutablePath()).parent_path();
            preamble::warm(bin/(std::string("goatex-engine")+
#ifdef __WXMSW__
                                ".exe"
#else
                                ""
#endif
                                ),bin/"runtime"/"pdflatex.fmt");
        }
        wxInitAllImageHandlers();
        // --split or --latex choose the starting view; Document is the default.
        auto view=Frame::View::Document;int folder=1;
        if(argc>1&&wxString(argv[1])=="--split"){view=Frame::View::Split;folder=2;}
        else if(argc>1&&wxString(argv[1])=="--latex"){view=Frame::View::Latex;folder=2;}
        auto path=argc>folder?pathOf(wxString(argv[folder])):fs::path{};
        if(!path.empty()){
            std::error_code ec;auto full=fs::absolute(path,ec);if(!ec)path=full;
            // A second double-click: a running window with this file's project shows it.
            if(fs::is_regular_file(path)&&handOff(path))return false;
        }
        auto f=new Frame(path,view);
        f->Show();traceLine("shown");return true;
    }
};
wxIMPLEMENT_APP(App);
