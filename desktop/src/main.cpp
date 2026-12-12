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
#include "comment_panel.h"
#include "mcp.h"
#include "launch.h"
#include "preamble.h"
#include "start_page.h"
#include <wx/hyperlink.h>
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
#include <fstream>
#include <set>
#include <cmath>
#include <regex>
#include <chrono>
#include <tuple>
#include <wx/mstream.h>

using namespace ui;
static wxString utf(const std::string& s){return wxString::FromUTF8(s);}
static std::string str(const wxString& s){return s.ToStdString(wxConvUTF8);}
enum { Compile=wxID_HIGHEST+1, Export, Preamble, SaveTimer, GitTimer, WatchTimer, CmdOpen, CmdSave, NextPage, PrevPage, CmdNew, CmdComment,
    CmdClone, CmdExport, CmdClose, CmdUpdates, CmdWebsite, CmdDocView, CmdSplitView, CmdShowComments, CmdShowGit, CmdShowChanges,
    CmdThemeSystem, CmdThemeLight, CmdThemeDark, IdleTimer, CmdRecent=wxID_HIGHEST+500 };
#ifndef GOATEX_VERSION
#define GOATEX_VERSION "dev"
#endif
// GOATEX_TRACE=<file>: a line per step (startup, an edit to its page), in milliseconds since
// the process started.
static void traceStep(const std::string& what){
    static FILE* out=[]{wxString v;return wxGetEnv("GOATEX_TRACE",&v)&&!v.empty()?wxFopen(v,"w"):nullptr;}();
    if(!out)return;
    static const double offset=[]{
#ifdef __WXMSW__
        FILETIME created,exited,kernel,user,now;
        if(GetProcessTimes(GetCurrentProcess(),&created,&exited,&kernel,&user)){
            GetSystemTimeAsFileTime(&now);
            auto ticks=[](FILETIME t){return (ULONGLONG(t.dwHighDateTime)<<32)|t.dwLowDateTime;};
            return double(ticks(now)-ticks(created))/1e4;
        }
#endif
        return 0.0;
    }();
    static auto start=std::chrono::steady_clock::now();
    auto ms=offset+std::chrono::duration<double,std::milli>(std::chrono::steady_clock::now()-start).count();
    fprintf(out,"%.1f %s\n",ms,what.c_str());fflush(out);
}
struct Sheet { double x,y,scale,w,h; };
struct CommandChoice {std::string name,description;char kind;};
static const CommandChoice commandCatalog[]={
#include "commands.inc"
};
class Frame:public wxFrame {
    fs::path bin=pathOf(wxStandardPaths::Get().GetExecutablePath()).parent_path();
    std::unique_ptr<Project> project;
    std::unique_ptr<Painter> painter;
    FigureEditor figures;
    ReferencePicker refs;
    Comments comments;
    struct Erasure { fs::path file;std::string text;int start,length; };
    std::optional<Erasure> commentErase;
    CommentPanel* commentPanel{};
    Button* commentsButton{};
    bool commentsShown=false;
    struct Pin {wxRect rect;std::string id;};
    std::vector<Pin> pins;
    wxString theme;
    std::vector<Page> pages;
    std::vector<std::string> pageKeys;
    // An in-flight run may have replaced only the first few sheets. Each
    // page needs to know which queued source edits it already incorporates.
    std::vector<size_t> pageChanges;
    size_t published=0;
    wxTimer pageTimer{this};
    std::vector<Sheet> sheets;
    fs::path file;
    std::vector<fs::path> fileRows;
    std::string baseline,baseRev,endRev,rangeAnchor;
    std::map<fs::path,std::string> queuedSources;
    std::map<fs::path,Marks> marks;
    std::map<std::pair<std::string,fs::path>,std::string> blobs;
    std::optional<Span> caret;
    int anchor=-1,saveRetries=0;
    bool splitMode=false,gitShown=true,showMarks=true,dirty=false,loading=false,valid=false,closing=false;
    bool opening=true;
    bool pageFocus=false,drag=false,arranging=false,generated=false;
    double ratio=.5;
    int zoomPercent=100;
    wxChoice* zoomChoice;
    unsigned revision=0,runRevision=0;
    fs::path runEntry;
    // Keep clicks on the last visible frame valid while TeX works on newer text.
    struct SourceChange {fs::path file;int position,delta;};
    std::vector<SourceChange> pendingChanges;
    size_t runChangeCount=0;
    std::unique_ptr<wxConfigBase> preferences = wxGetenv("GOATEX_REVIEW")
        ? std::unique_ptr<wxConfigBase>(new wxFileConfig("GOATeX review","",label(fs::temp_directory_path()/"review.ini")))
        : std::unique_ptr<wxConfigBase>(new wxConfig("GOATeX Desktop"));
    wxConfigBase& settings=*preferences;
    wxTimer saveTimer{this,SaveTimer},gitTimer{this,GitTimer},watch{this,WatchTimer};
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
    fs::path preambleEntry,preambleDir; std::string preambleText,preambleStamp;
    bool fastPass=false;
    void trace(const std::string& what){traceStep(what);}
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
    struct Stop {int offset;size_t page;double x,y,height;int line=0;};
    std::optional<Stop> generatedPosition;
    std::optional<double> preferredX;
    BodyBounds bodyBounds;
    std::vector<Stop> stops;
    bool stopsReady=false;
    CommitEntry* message;
    List *files,*history;
    wxStaticText *filename,*stat,*saveStat,*changeTitle,*changeFiles,*gitNote;
    Button *docButton,*splitButton,*marksButton,*gitButton,*commitButton,*branchButton,*push,*pull,*pdf,*baseButton,*figureButton;
    Button* referenceButton;
    wxBoxSizer* body;
    wxWindow* rightRule;
    std::vector<wxString> names;
    bool showingDoc() const {return project&&!project->entry.empty()&&isTex(file);}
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
        docButton=new Button(ribbon,"Document",87,[this]{mode(false);},1);
        splitButton=new Button(ribbon,"Split",74,[this]{mode(true);},2);
        for(auto b:{docButton,splitButton})row->Add(b,0,wxALIGN_CENTER_VERTICAL|wxRIGHT,6);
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
            zoomAt(100+25*e.GetSelection(),{size.x/2,size.y/2});
        });
        row->Add(zoomChoice,0,wxALIGN_CENTER_VERTICAL|wxRIGHT,6);
        auto sep=panel(ribbon,line);sep->SetMinSize({1,50});row->Add(sep,0,wxALIGN_CENTER_VERTICAL|wxLEFT|wxRIGHT,8);
        baseButton=new Button(ribbon,"",215,[this]{baseRev=endRev=rangeAnchor="";compare();drawHistory();});
        row->Add(baseButton,0,wxALIGN_CENTER_VERTICAL|wxRIGHT,8);baseButton->Hide();
        stat=text(ribbon,"",13,false,muted);row->Add(stat,0,wxALIGN_CENTER_VERTICAL|wxLEFT,4);
        saveStat=new wxStaticText(ribbon,wxID_ANY,"",wxDefaultPosition,wxDefaultSize,wxST_ELLIPSIZE_END|wxALIGN_RIGHT|wxST_NO_AUTORESIZE);
        saveStat->SetMinSize({0,22});saveStat->SetFont(font(13));saveStat->SetForegroundColour(muted);
        row->Add(saveStat,1,wxALIGN_CENTER_VERTICAL|wxRIGHT,8);
        marksButton=new Button(ribbon,"Changes",73,[this]{showMarks=!showMarks;settings.Write("changes",showMarks);marksButton->on(showMarks);canvas->Refresh();});
        pdf=new Button(ribbon,"PDF",46,[this]{safely([&]{exportPdf();});});
        commentsButton=new Button(ribbon,"Comments",118,[this]{showComments(!commentsShown);});
        commentsButton->SetToolTip("Show comments. Ctrl+Alt+M adds a comment to the selection.");
        auto themes=new Button(ribbon,"Theme",62,[this]{chooseTheme();});
        themes->SetToolTip("Choose System, Light or Dark");
        gitButton=new Button(ribbon,"Git",40,[this]{
            gitShown=commentsShown||!gitShown;commentsShown=false;settings.Write("git",gitShown);layout();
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
        s->Add(title,0,wxLEFT,12);s->AddSpacer(4);
        history=new List(right,true,[this](int n,bool range){safely([&]{pickCommit(n,range);});});
        s->Add(history,1,wxEXPAND|wxLEFT|wxRIGHT,12);
    }
    void applyTheme(bool force=false){
        bool next=theme=="Dark"||(theme=="System"&&systemDark());
        if(!force&&next==ui::dark)return;
        themeWindow(this,next);
        styleSource();
        if(commentPanel&&project)commentPanel->refresh();
        Refresh();
    }
    void chooseTheme(){
        wxMenu menu;
        const wxString modes[]={"System","Light","Dark"};
        for(int i=0;i<3;++i)menu.AppendRadioItem(2000+i,modes[i])->Check(theme==modes[i]);
        int id=GetPopupMenuSelectionFromUser(menu);
        if(id<2000||id>=2003)return;
        theme=modes[id-2000];settings.Write("theme",theme);settings.Flush();applyTheme(true);
    }
    void styleSource(){
        auto f=font(13,false,true);
        source->StyleSetFont(wxSTC_STYLE_DEFAULT,f);source->StyleSetForeground(wxSTC_STYLE_DEFAULT,ink);
        source->StyleSetBackground(wxSTC_STYLE_DEFAULT,paper);source->StyleSetSizeFractional(wxSTC_STYLE_DEFAULT,960);source->StyleClearAll();
        source->SetCodePage(wxSTC_CP_UTF8);source->SetLexer(wxSTC_LEX_LATEX);
        source->SetCaretForeground(ink);
        source->StyleSetForeground(wxSTC_L_COMMAND,wxColour(ui::dark?"#71dfb4":"#008555"));source->StyleSetForeground(wxSTC_L_TAG,wxColour(ui::dark?"#a3bcff":"#3347a5"));
        source->StyleSetForeground(wxSTC_L_COMMENT,muted);source->StyleSetForeground(wxSTC_L_MATH,wxColour(ui::dark?"#f8c180":"#88541b"));
        source->SetMarginType(0,wxSTC_MARGIN_NUMBER);source->SetMarginWidth(0,32);
        source->StyleSetForeground(wxSTC_STYLE_LINENUMBER,muted);source->StyleSetBackground(wxSTC_STYLE_LINENUMBER,wxColour(ui::dark?"#181b20":"#f5f5f5"));
        source->SetMarginWidth(1,0);source->SetMarginLeft(5);
        source->SetCaretLineVisible(true);source->SetCaretLineVisibleAlways(true);source->SetCaretLineBackground(wxColour(ui::dark?"#283444":"#edf6fa"));
        source->SetSelBackground(true,wxColour(ui::dark?"#344e74":"#c6d9fc"));source->SetExtraAscent(3);source->SetExtraDescent(3);
        source->SetWrapMode(wxSTC_WRAP_WORD);source->SetTabWidth(4);source->SetUseTabs(false);
    }
    void workspace(wxSizer* main){
        body=new wxBoxSizer(wxHORIZONTAL);main->Add(body,1,wxEXPAND);
        left=column(root,229);auto l=new wxBoxSizer(wxVERTICAL);left->SetSizer(l);
        files=new List(left,false,[this](int n,bool){safely([&]{selectFile(fileRows.at(n),true);});});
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
        canvas->SetCursor(wxCursor(wxCURSOR_IBEAM));
        canvas->ShowScrollbars(wxSHOW_SB_DEFAULT,wxSHOW_SB_DEFAULT);pv->Add(canvas,1,wxEXPAND);
        // Win32 multiline edits reject input if their client area cannot fit a line.
        // Clip the native control at the page caret while keeping its editing area usable.
        inputClip=new wxPanel(canvas,wxID_ANY,{0,0},{1,1},wxBORDER_NONE);
        inputClip->SetBackgroundStyle(wxBG_STYLE_PAINT);
        inputClip->Bind(wxEVT_PAINT,[this](wxPaintEvent&){paintInputFrame();});
        ime=new wxTextCtrl(inputClip,wxID_ANY,"",{0,0},{180,48},wxBORDER_NONE|wxTE_MULTILINE|wxTE_NO_VSCROLL|wxTE_PROCESS_ENTER|wxTE_PROCESS_TAB);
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
        commentPanel=new CommentPanel(root,comments,settings,
            [this]()->std::optional<CommentAnchor>{
                if(!project||file.empty()||!flush())return {};
                return captureComment(file,str(source->GetText()),source->GetSelectionStart(),source->GetSelectionEnd());
            },
            [this](const std::string& id){safely([&]{jumpComment(id);});},
            [this]{saveComments();});
        commentPanel->SetMinSize({300,-1});body->Add(commentPanel,0,wxEXPAND);
    }
    void sizeMiddle(){
        if(!middle->IsSplit()||arranging)return;
        int x=int(ratio*middle->GetClientSize().x);
        if(std::abs(x-middle->GetSashPosition())>1){arranging=true;middle->SetSashPosition(x);arranging=false;}
    }
    void mode(bool value){hideElement();splitMode=value;layout();}
    void layout(){
        bool pv=opening||showingDoc(),s=!pv||splitMode;
        arranging=true;
        if(middle->IsSplit()&&(!s||!pv))middle->Unsplit(s?previewPane:editorPane);
        if(s&&pv&&!middle->IsSplit()){
            if(middle->GetWindow1()==previewPane)middle->ReplaceWindow(previewPane,editorPane);
            editorPane->Show();previewPane->Show();middle->SplitVertically(editorPane,previewPane,int(middle->GetClientSize().x*ratio));
        }else if(!middle->IsSplit()){
            auto wanted=s?editorPane:previewPane;
            if(middle->GetWindow1()!=wanted)middle->ReplaceWindow(middle->GetWindow1(),wanted);
            editorPane->Show(s);previewPane->Show(pv);
        }
        arranging=false;
        bool hasGit=project&&project->history.repository, openGit=hasGit&&gitShown&&!commentsShown;
        body->Show(commentPanel,commentsShown);
        commentsButton->Enable(project!=nullptr);commentsButton->on(commentsShown);
        body->Show(right,openGit);body->Show(rightRule,openGit||commentsShown);gitButton->Show(hasGit);marksButton->Show(hasGit&&pv);
        docButton->Enable(pv);splitButton->Enable(pv);docButton->on(pv&&!s);splitButton->on(pv&&s);
        figureButton->Show(pv);
        zoomChoice->Show(pv);
        referenceButton->Show(pv||label(file.extension()).Lower()==".bib");
        marksButton->on(showMarks);pdf->Show(pv);pdf->Enable(pv&&!exporter);ribbon->Layout();root->Layout();sizeMiddle();arrangePages();
        updateMenus();
    }
    void drawFiles(){
        std::vector<Row> rows;fileRows.clear();int sel=-1;
        auto heading=[&](const char* h){rows.push_back({h,"",true});fileRows.push_back({});};
        auto add=[&](const fs::path& f,bool main){if(f==file)sel=int(rows.size());rows.push_back({label(f),"",false,main,!isText(f)});fileRows.push_back(f);};
        heading("DOCUMENTS");for(auto& f:project->documents)add(f,true);
        heading("FILES");for(auto& f:project->files)if(f!=".goatex/comments.json"&&std::find(project->documents.begin(),project->documents.end(),f)==project->documents.end())add(f,false);
        files->update(std::move(rows),sel);
    }
    void drawHistory(){
        auto& h=project->history;branchButton->SetLabel(utf(h.branch)+"  v");branchButton->Refresh();
        changeTitle->SetLabel(h.changes.empty()?"CHANGES":wxString::Format("CHANGES (%zu)",h.changes.size()));
        wxString paths;int count=0;for(auto& c:h.changes){if(count++==7){paths+="...";break;}paths+=utf(c.code)+"   "+label(c.file)+"\n";}
        if(paths.empty())paths="No uncommitted changes.";else paths.Trim();
        changeFiles->SetLabel(paths);changeFiles->SetFont(font(13,false,!h.changes.empty()));
        commitButton->Enable(!h.changes.empty());push->Enable(h.remote);pull->Enable(h.remote);
        std::vector<Row> rows;int n=0,selected=-1;
        for(auto& c:h.commits){if(c.hash==baseRev||c.hash==endRev)selected=n;rows.push_back({utf(c.subject),utf(c.shortId+" · "+c.author+" · "+c.age),false,true,false,c.local});++n;}
        if(rows.empty())rows.push_back({"No commits yet.","",false,false,true});
        history->rangeStart=history->rangeEnd=-1;
        if(!endRev.empty()){
            int first=-1,last=-1;for(int i=0;i<int(h.commits.size());++i){
                if(h.commits[i].hash==baseRev)first=i;if(h.commits[i].hash==endRev)last=i;}
            if(first>=0&&last>=0){history->rangeStart=std::min(first,last);history->rangeEnd=std::max(first,last);}
        }
        history->update(std::move(rows),selected);right->Layout();root->Layout();
    }
    std::string oldFile(const std::string& rev,const fs::path& f){
        auto key=std::make_pair(rev,f);auto it=blobs.find(key);if(it!=blobs.end())return it->second;
        auto res=git(project->folder,{"show",utf(rev+":./"+f.generic_u8string())});
        return blobs[key]=res.code?"":res.output;
    }
    void compare(){
        marks.clear();stat->Show(baseRev.empty()&&showingDoc());baseButton->Show(!baseRev.empty()&&showingDoc());
        std::string from=baseRev.empty()?"HEAD":baseRev, to=endRev;
        if(!baseRev.empty()){
            std::string caption="Changes since "+baseRev.substr(0,7);
            const auto& commits=project->history.commits;
            auto hit=std::find_if(commits.begin(),commits.end(),[&](const Commit& c){return c.hash==baseRev;});
            if(hit!=commits.end())caption+="  "+hit->subject.substr(0,42)+"  ·  "+hit->age;
            if(!endRev.empty()){
                auto& v=project->history.commits;
                auto pos=[&](auto& h){return std::find_if(v.begin(),v.end(),[&](auto& c){return c.hash==h;});};
                auto a=pos(baseRev),b=pos(endRev);if(a!=v.end()&&b!=v.end()){
                    from=std::max(a,b)->hash+"^";to=std::min(a,b)->hash;
                    caption="Changes in "+std::to_string(std::abs(a-b)+1)+" commits, "+from.substr(0,7)+" ... "+to.substr(0,7)+"  ·  added / deleted";
                }

            }
            auto fullCaption=utf(caption)+wxString::FromUTF8("   \xc3\x97");
            baseButton->SetLabel(fullCaption);
            baseButton->SetMinSize({baseButton->GetTextExtent(fullCaption).x+baseButton->FromDIP(48),28});baseButton->on(true);stat->Show(false);
        }
        if(project->history.repository){
            if(!file.empty()&&isTex(file)&&fs::is_regular_file(project->mirror/file)){
                auto work=bytes(project->mirror/file);
                marks[file]=compareText(oldFile(from,file),to.empty()?work:oldFile(to,file),work);
            }
        }
        ribbon->Layout();canvas->Refresh();
    }
    void pickCommit(int n,bool range){
        if(!project||size_t(n)>=project->history.commits.size())return;
        auto h=project->history.commits[n].hash;
        if(range&&!rangeAnchor.empty()){baseRev=rangeAnchor;endRev=h;}
        else{baseRev=h==baseRev&&endRev.empty()?"":h;rangeAnchor=baseRev;endRev.clear();}
        showMarks=true;marksButton->on(true);compare();drawHistory();
    }
    std::string head() const {
        return project->history.commits.empty()?std::string{}:project->history.commits.front().hash;
    }
    void refreshGit(){if(project){project->history.read(project->folder);comments.setHead(head());blobs.clear();drawHistory();compare();}}
    void updateComments(){
        int count=comments.openCount();
        commentsButton->SetLabel(count?wxString::Format("Comments (%d)",count):wxString("Comments"));
        commentsButton->Refresh();canvas->Refresh(false);
    }
    void saveComments(){
        if(comments.dirty()&&comments.save())gitTimer.StartOnce(250);
        updateComments();
    }
    void mapComments(const fs::path& path,const std::string& text,int at,int removed,int inserted){
        if(comments.hasFile(path))comments.edit(path,text,at,removed,inserted);
        commentPanel->mapDraft(path,text,at,removed,inserted);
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
    void showComments(bool visible){
        if(!project)return;
        commentsShown=visible;
        if(visible)commentPanel->refresh();
        layout();
    }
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
        selectOnPage(a,b);source->EnsureCaretVisible();
        bool onPage=false;
        if(showingDoc()&&valid){
            prepareStops();
            auto it=std::lower_bound(stops.begin(),stops.end(),a,[](const Stop& s,int n){return s.offset<n;});
            if(it!=stops.end()&&it->offset<=b){revealStop(*it);onPage=true;}
        }
        if(!splitMode&&onPage){
            pageFocus=true;caret=Span{file,a,b-a};inputClip->Show();ime->SetFocus();
        }else{
            if(!splitMode&&showingDoc()&&valid)mode(true);
            if(source->IsShownOnScreen())source->SetFocus();
        }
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
            generatedPosition.reset();
            preferredX.reset();
            auto raw=bytes(project->folder/f);auto value=wxString::FromUTF8(raw.data(),raw.size());
            if(!raw.empty()&&value.empty()){report("This file is not UTF-8 text.");return;}
            figures.clear();
            loading=true;file=f;baseline=raw;source->SetReadOnly(false);source->SetText(value);source->EmptyUndoBuffer();source->SetSavePoint();
            source->SetEOLMode(raw.find("\r\n")!=raw.npos?wxSTC_EOL_CRLF:wxSTC_EOL_LF);source->GotoPos(0);loading=false;dirty=false;
            caret.reset();pageFocus=false;inputClip->Hide();filename->SetLabel(label(f));filename->GetParent()->Layout();
        }
        commentPanel->setFile(file);
        drawFiles();layout();compare();if(activate&&(!doc||splitMode))source->SetFocus();
        if(doc)compile();
    }
    bool flush(){
        saveTimer.Stop();if(!project)return true;
        try{
            finishCommentErase();
            if(!dirty){if(comments.dirty())saveComments();return true;}
            trace("save");auto content=str(source->GetText());project->save(file,baseline,content);
            queuedSources[file]=content;
            baseline=std::move(content);saveRetries=0;dirty=false;source->SetSavePoint();report("saved");
            gitTimer.StartOnce(700);if(!project->entry.empty())compile();
            if(comments.dirty()){saveComments();if(commentsShown)commentPanel->refresh();}
            return true;
        }catch(const SaveAccessError& e){
            if(saveRetries<4){
                saveTimer.StartOnce(100<<saveRetries++);
                report("Waiting to save "+label(file));
            }else report(utf(e.what()));
            return false;
        }catch(const std::exception& e){report(utf(e.what()));return false;}
    }
    void external(){
        if(!project||file.empty()||dirty||engine||exporter||!IsActive())return;
        if(comments.refresh()){updateComments();commentPanel->refresh();}
        if(!fs::is_regular_file(project->folder/file))return;
        auto actual=bytes(project->folder/file);if(actual==baseline)return;
        hideElement();stopsReady=false;auto pos=source->GetCurrentPos();loading=true;source->SetText(utf(actual));source->GotoPos(std::min(pos,source->GetTextLength()));loading=false;
        figures.clear();put(project->mirror/file,actual);baseline=actual;++revision;valid=false;report("updated from disk");compile();gitTimer.StartOnce(350);
        if(comments.reanchor(file,actual)){updateComments();commentPanel->refresh();}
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
        if(on){endGesture();hideElement();}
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
        viewMenu=new wxMenu;
        viewMenu->AppendRadioItem(CmdDocView,"&Document");
        viewMenu->AppendRadioItem(CmdSplitView,"&Split: source and pages");
        viewMenu->AppendSeparator();
        viewMenu->AppendCheckItem(CmdShowComments,"&Comments");
        viewMenu->AppendCheckItem(CmdShowChanges,"C&hanges since a commit");
        viewMenu->AppendCheckItem(CmdShowGit,"&Git panel");
        viewMenu->AppendSeparator();
        auto themes=new wxMenu;
        themes->AppendRadioItem(CmdThemeSystem,"&System");themes->AppendRadioItem(CmdThemeLight,"&Light");themes->AppendRadioItem(CmdThemeDark,"&Dark");
        viewMenu->AppendSubMenu(themes,"&Theme");
        bar->Append(viewMenu,"&View");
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
        Bind(wxEVT_MENU,[this](wxCommandEvent&){mode(false);},CmdDocView);
        Bind(wxEVT_MENU,[this](wxCommandEvent&){mode(true);},CmdSplitView);
        Bind(wxEVT_MENU,[this](wxCommandEvent&){if(project)showComments(!commentsShown);updateMenus();},CmdShowComments);
        Bind(wxEVT_MENU,[this](wxCommandEvent&){showMarks=!showMarks;settings.Write("changes",showMarks);marksButton->on(showMarks);canvas->Refresh();updateMenus();},CmdShowChanges);
        Bind(wxEVT_MENU,[this](wxCommandEvent&){gitShown=commentsShown||!gitShown;commentsShown=false;settings.Write("git",gitShown);layout();},CmdShowGit);
        Bind(wxEVT_MENU,[this](wxCommandEvent&){setTheme("System");},CmdThemeSystem);
        Bind(wxEVT_MENU,[this](wxCommandEvent&){setTheme("Light");},CmdThemeLight);
        Bind(wxEVT_MENU,[this](wxCommandEvent&){setTheme("Dark");},CmdThemeDark);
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
        bar->Enable(CmdDocView,pv);bar->Enable(CmdSplitView,pv);
        bar->Check(splitMode?CmdSplitView:CmdDocView,true);
        bar->Enable(CmdShowComments,open);bar->Check(CmdShowComments,commentsShown);
        bar->Enable(CmdShowChanges,hasGit&&pv);bar->Check(CmdShowChanges,showMarks);
        bar->Enable(CmdShowGit,hasGit);bar->Check(CmdShowGit,gitShown&&!commentsShown);
        bar->Check(theme=="Dark"?CmdThemeDark:theme=="Light"?CmdThemeLight:CmdThemeSystem,true);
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
        stopPreamble();
        opening=false;
        previewPass={};exportPass={};
        pendingChanges.clear();
        figures.clear();
        project=std::move(next);file.clear();pages.clear();sheets.clear();marks.clear();blobs.clear();queuedSources.clear();caret.reset();painter=std::make_unique<Painter>();
        baseRev=endRev=rangeAnchor="";dirty=false;valid=false;pageFocus=false;++revision;message->reset();note("");report("");
        commentsShown=false;
        safely([&]{comments.open(project->folder,head());});
        commentPanel->reset();updateComments();
        settings.Write("lastFolder",label(project->folder));
        auto name=label(project->folder.filename());SetTitle("GOATeX - "+name);
        fs::path first=project->entry;
        if(first.empty())for(auto& f:project->files)if(isText(f)){first=f;break;}
        hideElement();stopsReady=false;
        if(!first.empty()){selectFile(first,false);trace("file shown");}
        else{loading=true;source->ClearAll();source->SetReadOnly(true);loading=false;filename->SetLabel("");}
        if(starting)showStart(false);
        rememberFolder(project->folder);
        drawFiles();trace("files");drawHistory();trace("history");compare();trace("compared");layout();if(!project->entry.empty())compile();else stat->SetLabel("");trace("opened");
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
    struct PreambleOf{fs::path dir,root;std::string name,text,stamp;bool usable=false;};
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
        pre.usable=true;
        return pre;
    }
    // After a full preview pass: dump the preamble as a format in the background,
    // unless it is already there or did not work before.
    void buildPreamble(){
        // (a pass this short gains nothing: loading the larger format costs about as much)
        if(preambler||fastPass||passMs<400||closing||!project||project->entry.empty())return;
        const auto entry=project->entry;
        auto pre=preambleOf(entry);
        if(!pre.usable||preamble::rejected(pre.dir,pre.text,pre.stamp))return;
        const auto stem=entry.stem().u8string();
        if(fs::is_regular_file(pre.dir/(stem+".fmt"))&&preamble::ready(pre.dir,pre.root,pre.text,pre.stamp))return;
        preamble::clear(pre.dir);fs::create_directories(pre.dir);
        wxExecuteEnv env;wxGetEnvMap(&env.env);auto& vars=env.env;
        env.cwd=label(pre.root);
        texEnvironment(vars);
        // Positions on, as in a preview pass, so the format keeps the preamble's.
        vars["GTX_SERVE"]=label(pre.dir);vars["GTX_DL"]="1";
        std::vector<wxString> args={label(executable("goatex-engine")),"-ini","-jobname="+wxString::FromUTF8(stem),"-recorder",
            "-progname=pdflatex","-no-shell-escape","-interaction=batchmode","-halt-on-error","-output-directory="+label(pre.dir),
            "&pdflatex",wxString::FromUTF8(preamble::driver(pre.name))};
        std::vector<const wchar_t*> argv;for(auto& arg:args)argv.push_back(arg.wc_str());argv.push_back(nullptr);
        auto proc=std::make_unique<wxProcess>(this,Preamble);
        long child=wxExecute(argv.data(),wxEXEC_ASYNC|wxEXEC_HIDE_CONSOLE,proc.get(),&env);
        if(child<=0)return;
        preambler=proc.release();preamblePid=child;
        preambleEntry=entry;preambleDir=pre.dir;preambleText=pre.text;preambleStamp=pre.stamp;
    }
    void preambleBuilt(wxProcessEvent& e){
        delete preambler;preambler=nullptr;preamblePid=0;
        if(closing){if(!engine&&!exporter)Destroy();return;}
        if(!project||preambleDir!=project->state/"preamble"||project->entry!=preambleEntry)return;
        auto pre=preambleOf(preambleEntry);
        // The preamble changed while it was dumped: the next full pass tries again.
        if(!pre.usable||pre.text!=preambleText||pre.stamp!=preambleStamp)return;
        const auto stem=preambleEntry.stem().u8string();
        if(e.GetExitCode()!=0||!fs::is_regular_file(pre.dir/(stem+".fmt"))){preamble::reject(pre.dir,pre.text,pre.stamp);return;}
        preamble::record(pre.dir,pre.root,bin/"runtime",stem,preambleEntry,pre.text,pre.stamp);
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
        auto& pass=output?exportPass:previewPass;
        auto exe=executable(pass.runningBibtex?"goatex-bibtex":output?"goatex-pdf":"goatex-engine");
        if(!fs::is_regular_file(exe))throw std::runtime_error("Missing native executable: "+exe.u8string());
        auto state=output?project->temp/"export":project->state;fs::create_directories(state);
        auto mirror=output?project->temp/"export-project":project->mirror;
        const auto root=mirror/pass.entry.parent_path();
        wxExecuteEnv env;wxGetEnvMap(&env.env);auto& vars=env.env;
        env.cwd=label(pass.runningBibtex?state:root);
        fastPass=false;
        if(!output&&!pass.runningBibtex&&!preambler){
            auto pre=preambleOf(pass.entry);
            fastPass=pre.usable&&fs::is_regular_file(pre.dir/(pass.entry.stem().u8string()+".fmt"))&&preamble::ready(pre.dir,pre.root,pre.text,pre.stamp);
        }
        if(!output&&!pass.runningBibtex){vars["GTX_SERVE"]=label(state);vars["GTX_DL"]="1";}
        texEnvironment(vars);
        if(fastPass)vars["TEXFORMATS"]=label(project->state/"preamble")+pathSeparator+label(bin/"runtime");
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
        std::vector<const wchar_t*> argv;for(auto& arg:args)argv.push_back(arg.wc_str());argv.push_back(nullptr);
        if(!output&&!pass.runningBibtex){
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
        std::ifstream aux(fs::path(base).concat(".aux"));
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
        auto log=bytes(fs::path(base).concat(".log"));
        if(log.find("Rerun to get cross-references right")==std::string::npos&&
           log.find("Rerun to get citations correct")==std::string::npos&&
           log.find("No file "+pass.entry.stem().u8string()+".toc")==std::string::npos)return false;
        ++pass.reruns;
        return true;
    }
    void compile(){
        if(!project||project->entry.empty()||engine)return;
        for(const auto& [path,content]:queuedSources){
            put(project->mirror/path,content);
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
        std::ifstream manifest(project->state/"pages");
        std::vector<Page> result;
        std::vector<std::string> keys;
        size_t lines=0;
        std::string s;
        while(std::getline(manifest,s)){
            if(!final&&manifest.eof())break; // writer has not flushed the newline
            if(lines++<published)continue;
            result.push_back(Page::load(project->state,s));
            // The rest of the manifest line holds source offsets, not ink.
            keys.push_back(s.substr(0,16));
        }
        if(result.empty())return;
        trace("read "+std::to_string(result.size())+" page(s)"+(final?" at exit":""));
        if(!runEntry.parent_path().empty()){
            for(auto& page:result)for(auto& item:page.items){
                if(!item.source.file.empty())item.source.file=(runEntry.parent_path()/item.source.file).lexically_normal();
                if(!item.image.empty())item.image=(runEntry.parent_path()/item.image).lexically_normal();
            }
        }
        mapPrintedAccents(result);
        size_t count=published+result.size();
        if(count>pages.size()){
            pages.resize(count);pageKeys.resize(count);pageChanges.resize(count);
        }
        for(size_t i=0;i<result.size();++i,++published){
            pages[published]=std::move(result[i]);
            pageKeys[published]=std::move(keys[i]);
            pageChanges[published]=runChangeCount;
        }
        stopsReady=false;
        if(!final)arrangePages();
        // (the formula's card or editor follows the formula as the new page shows it)
        if(activeElement&&elementInk()){
            if(elementHint->IsShown())elementHint->Move(elementBoxAt(elementHint->GetSize(),elementHint->GetPosition()));
            else if(editingElement&&!refs.search->IsShown())inputClip->Move(elementBoxAt(inputClip->GetSize(),inputClip->GetPosition()));
        }
    }
    void finished(wxProcessEvent& e){
        pageTimer.Stop();passMs=passWatch.Time();trace("exit "+std::to_string(e.GetExitCode()));
        delete engine;engine=nullptr;pid=0;
        if(pages.empty())canvas->Refresh(false);
        if(closing){if(!exporter&&!preambler)Destroy();return;}
        const bool current=revision==runRevision;
        if(runEntry!=project->entry){if(!dirty)compile();return;}
        if(previewPass.runningBibtex){
            if(e.GetExitCode()!=0){
                previewPass.bibliography.clear();previewPass.runningBibtex=false;
                if(current)report("BibTeX failed. Check bibliography keys and files.");
                else if(!dirty)compile();
                return;
            }
            if(!current){if(!dirty)compile();return;}
        }
        if(fastPass&&e.GetExitCode()!=0&&fastPassBroke()){
            // Never again for this preamble: typeset it in full.
            auto pre=preambleOf(runEntry);if(pre.usable)preamble::reject(pre.dir,pre.text,pre.stamp);
            if(current)startPass(false);else if(!dirty)compile();
            return;
        }
        if(!current && e.GetExitCode()!=0){if(!dirty)compile();return;}
        if(e.GetExitCode()!=0){stat->SetLabel("preview failed");std::ifstream log(project->state/(project->entry.stem().u8string()+".log"));
            std::string msg;while(std::getline(log,msg))if(!msg.empty()&&msg[0]=='!'){report(utf(msg));break;}ribbon->Layout();return;}
        publishPages(true);
        if(current&&needsPass(false)){trace("rerun");arrangePages();startPass(false);return;}
        if(!published){
            if(!current&&!dirty)compile();
            else if(current)report("Waiting for a complete page");
            return;
        }
        pendingChanges.erase(pendingChanges.begin(),pendingChanges.begin()+runChangeCount);
        pages.resize(published);pageKeys.resize(published);pageChanges.assign(published,0);
        valid=current;stopsReady=false;
        // Edits after this frame started are still needed to rebase clicks.
        if(!current){arrangePages();if(!dirty)compile();return;}
        stat->SetLabel(wxString::Format("%zu page%s",pages.size(),pages.size()==1?"":"s"));ribbon->Layout();arrangePages();compare();
        trace("up to date");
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
    void zoomAt(int value,wxPoint point){
        value=std::clamp(value,100,300);
        if(zoomPercent==value)return;
        const auto doc=canvas->CalcUnscrolledPosition(point);
        size_t index=0;
        while(index+1<sheets.size()&&doc.y>=sheets[index+1].y)++index;
        const Sheet old=sheets.empty()?Sheet{}:sheets[index];
        zoomPercent=value;zoomChoice->SetSelection((value-100)/25);
        arrangePages();
        if(!old.scale||index>=sheets.size())return;
        const auto& sheet=sheets[index];
        double factor=sheet.scale/old.scale;
        int x=int(std::round(sheet.x+(doc.x-old.x)*factor))-point.x;
        int y=int(std::round(sheet.y+(doc.y-old.y)*factor))-point.y;
        canvas->Scroll(std::max(0,x),std::max(0,y));canvas->Refresh(false);
    }
    void arrangePages(){
        if(!canvas)return;sheets.clear();double y=20;int width=std::max(80,canvas->GetClientSize().x);
        double w=std::max(40,width-44)*zoomPercent/100.;
        for(auto& p:pages){double k=w/p.width;double h=p.height*k;sheets.push_back({22,std::round(y),k,w,h});y+=h+18;}
        canvas->SetVirtualSize(int(std::ceil(w))+44,std::max(1,int(y+2)));canvas->Refresh(false);
    }
    void paint(wxPaintEvent&){
        pins.clear();
        wxAutoBufferedPaintDC dc(canvas);dc.SetBackground(wxBrush(desk));dc.Clear();
        if(pages.empty()){
            if(!(opening||engine)){
                dc.SetFont(font(16));dc.SetTextForeground(muted);
                dc.DrawLabel("No preview available",canvas->GetClientRect(),wxALIGN_CENTER);
                return;
            }
            // Before the first page: a blank sheet where it will be, saying what is happening.
            auto area=canvas->GetClientSize();
            double w=std::max(120,std::min(area.x-44,760)),h=w*1.294,x=(area.x-w)/2,y=20;
            // (the context is gone before the text: it would paint over what the DC draws)
            if(std::unique_ptr<wxGraphicsContext> gc{wxGraphicsContext::Create(dc)}){
                gc->SetPen(*wxTRANSPARENT_PEN);
                for(int d=3;d>=1;--d){gc->SetBrush(wxBrush(wxColour(0,0,0,7)));gc->DrawRectangle(x-d,y-d+1,w+2*d,h+2*d);}
                gc->SetBrush(*wxWHITE_BRUSH);gc->DrawRectangle(x,y,w,h);
                // (the shape of a first page: a title, its authors, paragraphs)
                gc->SetBrush(wxBrush(wxColour("#eceef2")));
                auto bar=[&](double bx,double by,double bw,double bh){gc->DrawRoundedRectangle(x+bx*w,y+by*w,bw*w,bh*w,bh*w/2);};
                bar(.30,.16,.40,.028);bar(.38,.215,.24,.016);
                for(int p=0;p<3;++p)for(int l=0;l<5;++l)bar(.14,.30+p*.17+l*.028,l==4?.42:.72,.012);
            }
            // (below the paragraphs, on the white sheet in either theme)
            dc.SetFont(font(15));dc.SetTextForeground(wxColour("#86868b"));
            wxString what=opening?wxString("Opening..."):project?"Typesetting "+label(project->folder.filename())+"...":wxString("Typesetting...");
            dc.DrawLabel(what,wxRect(int(x),int(y+w*.82),int(w),30),wxALIGN_CENTER);
            return;
        }
        canvas->PrepareDC(dc);
        std::unique_ptr<wxGraphicsContext> gc(wxGraphicsContext::Create(dc));if(!gc||!painter)return;
        if(pageFocus && valid)prepareStops();
        int top=canvas->GetViewStart().y,bottom=top+canvas->GetClientSize().y;
        for(size_t n=0;n<sheets.size();++n){
            auto& box=sheets[n];if(box.y+box.h<top||box.y>bottom)continue;
            gc->SetPen(*wxTRANSPARENT_PEN);
            for(int d=3;d>=1;--d){gc->SetBrush(wxBrush(wxColour(0,0,0,7)));gc->DrawRectangle(box.x-d,box.y-d+1,box.w+2*d,box.h+2*d);}
            gc->SetBrush(*wxWHITE_BRUSH);gc->DrawRectangle(box.x,box.y,box.w,box.h);
            gc->PushState();gc->Translate(box.x,box.y);
            painter->drawSheet(*gc,pages[n],project->mirror,pageKeys[n],box.scale,canvas->GetContentScaleFactor());
            gc->Scale(box.scale,box.scale);
            drawComments(*gc,pages[n],box);
            drawMarks(*gc,pages[n],box.scale);
            if(int(n)==elementPage)if(auto ink=elementInk()){
                double d=3/box.scale;
                gc->SetPen(wxPen(accent,1.4/box.scale));gc->SetBrush(wxBrush(wxColour(accent.Red(),accent.Green(),accent.Blue(),22)));
                gc->DrawRoundedRectangle(ink->m_x-d,ink->m_y-d,ink->m_width+2*d,ink->m_height+2*d,4/box.scale);
            }
            if(pageFocus && valid && !editingElement && source->GetSelectionStart()==source->GetSelectionEnd()){
                const auto* stop=generatedPosition?&*generatedPosition:stopAt(source->GetCurrentPos());
                if(stop&&stop->page==n){
                    gc->SetBrush(*wxBLACK_BRUSH);gc->DrawRectangle(stop->x,stop->y-stop->height*.8,1.3/box.scale,stop->height);
                }
            }
            gc->PopState();
        }
    }
    void drawComments(wxGraphicsContext& gc,const Page& page,const Sheet& sheet){
        if(!comments.hasFile(file))return;
        double k=sheet.scale;
        std::vector<std::pair<int,const CommentThread*>> labels;
        for(const auto& t:comments.threads()){
            bool active=t.id==commentPanel->activeId();
            if(t.file!=file||(t.resolved&&!active))continue;
            struct Box {double left,top,right,bottom;};
            std::map<int,Box> lines;
            for(const auto& i:page.items){
                if(i.source.file!=file)continue;
                int a=i.source.offset,b=a+i.source.length;
                if(t.to>t.from?(a>=t.to||b<=t.from):(a>t.from||b<t.from))continue;
                auto font=page.fonts.find(i.font);if(font==page.fonts.end())continue;
                double size=font->second.size;
                Box r{i.x,i.y-size*.82,i.x+painter->advance(page,i),i.y+size*.22};
                auto [it,fresh]=lines.emplace(int(std::round(i.y)),r);
                if(!fresh){
                    auto& l=it->second;l.left=std::min(l.left,r.left);l.right=std::max(l.right,r.right);
                    l.top=std::min(l.top,r.top);l.bottom=std::max(l.bottom,r.bottom);
                }
            }
            if(lines.empty())continue;
            gc.SetPen(*wxTRANSPARENT_PEN);
            gc.SetBrush(wxBrush(t.resolved?wxColour(128,128,128,41):active?wxColour(255,193,7,117):wxColour(255,204,0,71)));
            for(auto& [y,l]:lines)gc.DrawRectangle(l.left-1/k,l.top,std::max(4/k,l.right-l.left+2/k),l.bottom-l.top);
            labels.emplace_back(int(lines.begin()->second.top*k),&t);
        }
        std::stable_sort(labels.begin(),labels.end(),[](auto a,auto b){return a.first<b.first;});
        int last=-20;
        gc.PushState();gc.Scale(1/k,1/k);
        gc.SetFont(font(11,true),wxColour("#6b4700"));
        for(auto& [top,t]:labels){
            bool active=t->id==commentPanel->activeId();
            int x=int(sheet.w)-24,y=std::max(last+20,top);last=y;
            auto number=wxString::Format("%zu",1+t->replies.size());
            double width,height;gc.GetTextExtent(number,&width,&height);
            gc.SetPen(wxPen(wxColour("#d49600")));gc.SetBrush(wxBrush(wxColour(active?"#ffcb2b":"#fff6cc")));
            gc.DrawRoundedRectangle(x,y,18,18,9);
            gc.DrawText(number,x+9-width/2,y+9-height/2);
            pins.push_back({wxRect(int(sheet.x)+x,int(sheet.y)+y,18,18),t->id});
        }
        gc.PopState();
    }
    void drawMarks(wxGraphicsContext& gc,const Page& page,double k){
        bool hasCaret=caret&&pageFocus;int pos=source->GetCurrentPos(),a=source->GetSelectionStart(),b=source->GetSelectionEnd();
        if((!hasCaret||(a==b&&valid))&&(!showMarks||marks.empty()))return;
        for(auto& i:page.items){if(i.source.file.empty())continue;auto f=page.fonts.find(i.font);if(f==page.fonts.end())continue;
            double size=f->second.size;int off=i.source.offset;
            auto m=marks.find(i.source.file);
            if(showMarks&&m!=marks.end()){
                if(m->second.addition(off)){gc.SetBrush(wxBrush(accent));gc.DrawRectangle(i.x,i.y+1/k,painter->advance(page,i),1.4/k);}
                if(std::binary_search(m->second.deleted.begin(),m->second.deleted.end(),off)){gc.SetBrush(wxBrush(wxColour("#d93025")));gc.DrawRectangle(i.x-1/k,i.y-size*.75,2/k,size*.85);}
            }
            if(hasCaret&&i.source.file==file){
                if(a<b&&off>=a&&off<b){gc.SetBrush(wxBrush(wxColour(47,111,235,65)));gc.DrawRectangle(i.x,i.y-size*.8,painter->advance(page,i),size);}
                else if(a==b&&off==pos&&!valid){gc.SetBrush(*wxBLACK_BRUSH);gc.DrawRectangle(i.x,i.y-size*.8,1.3/k,size);}
            }
        }
    }
    std::optional<PageHit> mapped(const wxPoint& pt){
        int x,y;canvas->CalcUnscrolledPosition(pt.x,pt.y,&x,&y);
        for(size_t n=0;n<sheets.size();++n){
            auto& b=sheets[n];
            if(y<b.y||y>b.y+b.h||x<b.x||x>b.x+b.w)continue;
            auto hit=painter->hit(pages[n],(x-b.x)/b.scale,(y-b.y)/b.scale);
            if(hit)hit->glyph=liveSpan(hit->glyph,pageChanges[n]);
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
    void hideElement(){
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
            if(i.kind!='c'&&i.kind!='C'&&i.kind!='R')continue;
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
        int w=std::clamp(widest+2*boxPad+12,140,std::max(120,std::min(560,bounds.x-12)));
        int rows=int(wrapped(text,dc,w-2*boxPad-8).size());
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
        dc.SetBackground(*wxWHITE_BRUSH);dc.Clear();   // (the page under its corners)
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
        if(s.x<8||s.y<8){dc.SetBackground(*wxWHITE_BRUSH);dc.Clear();return;}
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
        endGesture();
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
        source->GotoPos(target);hideElement();ime->SetFocus();canvas->Refresh(false);
    }
    void typeOnPage(const wxString& value){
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
    void applyEdit(const std::optional<Edit>& edit){
        if(!edit)return;
        if(edit->a!=edit->b||!edit->insert.empty()){
            source->SetTargetStart(edit->a);source->SetTargetEnd(edit->b);
            source->ReplaceTarget(utf(edit->insert));
        }
        source->GotoPos(edit->caret);anchor=edit->caret;canvas->Refresh(false);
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
    std::vector<int> wordStarts;
    std::map<int,double> lineMargins;
    std::map<int,Element> visibleElements;
    std::map<int,int> letters;
    void prepareStops(){
        if(stopsReady||!valid)return;
        const auto content=str(source->GetText());
        int length=int(content.size());
        elements=findElements(content,&bodyBounds);
        stops.clear();wordStarts.clear();lineMargins.clear();visibleElements.clear();
        letters=encodedLetters(content);
        struct Ends {Stop first,last;};
        std::map<int,Ends> edges;
        int line=0;
        for(size_t n=0;n<pages.size();++n){
            auto& page=pages[n];
            double baselineY=-1,previousX=0,previousEnd=0,band=0;
            int columnStart=line+1;
            double margin=page.width;
            auto finishColumn=[&]{
                for(int i=columnStart;i<=line;++i)lineMargins[i]=margin;
                columnStart=line+1; margin=page.width;
            };
            for(const auto& glyph:page.items){
                const auto& span=glyph.source;
                if(span.file!=file||span.offset<0||span.offset>=length)continue;
                if(content[span.offset]=='\\'&&!generatedLabel(content,span.offset).empty())continue;
                const double size=page.fonts.at(glyph.font).size;
                // TeX ships columns in reading order. A return to an earlier
                // baseline well to the right starts a new column on this page.
                bool column=baselineY>=0&&glyph.y<=baselineY+band&&
                    glyph.x-previousX>page.width*.2&&glyph.x>previousEnd+size*.4;
                if(column)finishColumn();
                if(column||baselineY<0||std::abs(glyph.y-baselineY)>std::max(band,size*.48)){
                    ++line;baselineY=glyph.y;band=size*.48;previousX=glyph.x;
                }
                margin=std::min(margin,glyph.x);
                previousEnd=glyph.x+painter->advance(page,glyph);
                int offset=span.offset,spanLength=span.length;
                normalizeLetter(letters,offset,spanLength);
                Stop a{offset,n,glyph.x,glyph.y,size,line};
                Stop b{std::min(length,offset+spanLength),n,previousEnd,glyph.y,size,line};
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
            if(p<length&&(word(content[p])||letters.count(p))&&
               (!p||(!word(content[p-1])&&content[p-1]!='\\')))wordStarts.push_back(p);
        }
        if(!stops.empty())wordStarts.push_back(stops.back().offset);
        std::sort(wordStarts.begin(),wordStarts.end());
        wordStarts.erase(std::unique(wordStarts.begin(),wordStarts.end()),wordStarts.end());
        stopsReady=true;
    }
    const Stop* stopAt(int p) const {
        auto it=std::lower_bound(stops.begin(),stops.end(),p,[](const Stop& s,int off){return s.offset<off;});
        return it!=stops.end()&&it->offset==p?&*it:nullptr;
    }
    void selectOnPage(int fixed,int moving){
        // wxTextEntry::SetSelection sets ordered bounds, which collapses a
        // backwards selection. Scintilla keeps anchor and caret independently.
        anchor=fixed;
        source->SetAnchor(fixed);
        source->SetCurrentPos(moving);
    }
    void revealStop(const Stop& stop,const Element* preview=nullptr){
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
        if(!valid){
            if(!horizontal)return false;
            const auto text=str(source->GetText());
            elements=findElements(text,&bodyBounds);letters=encodedLetters(text);
            if(auto dest=letterEdge(pos,forward)){
                selectOnPage(extend?fixed:*dest,*dest);
                canvas->Refresh(false);return true;
            }
            auto e=edgeElement(pos,forward);
            if(!e)return false;
            int dest=forward?e->end:e->start;
            selectOnPage(extend||e->body!=e->start?fixed:dest,dest);
            if(!extend)peekElement(*e,inputClip->GetPosition());
            canvas->Refresh(false);return true;
        }
        prepareStops();
        if(stops.empty())return true;
        const Stop* next=nullptr;
        const Element* atom=nullptr;
        auto here=stopAt(pos);
        if(horizontal){
            auto it=std::lower_bound(stops.begin(),stops.end(),pos+int(forward),
                [](const Stop& s,int p){return s.offset<p;});
            if(forward&&it!=stops.end())next=&*it;
            if(!forward&&it!=stops.begin())next=&*std::prev(it);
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
    int adjacentWord(int pos,bool forward,bool paragraph=false){
        if(!valid){
            auto text=str(source->GetText());
            elements=findElements(text,&bodyBounds);
            if(auto e=edgeElement(pos,forward))return forward?e->end:e->start;
            int dest=forward?source->WordEndPosition(pos,true):source->WordStartPosition(std::max(0,pos-1),true);
            return std::clamp(dest,bodyBounds.first,bodyBounds.second);
        }
        prepareStops();
        if(wordStarts.empty())return pos;
        if(paragraph){
            const auto text=str(source->GetText());
            static const std::regex breaks(R"(\r?\n[ \t]*\r?\n(?:[ \t]*\r?\n)*|\\par(?![A-Za-z@]))");
            int previous=wordStarts.front();
            for(std::sregex_iterator it(text.begin(),text.end(),breaks),end;it!=end;++it){
                int boundary=int(it->position()+it->length());
                auto start=std::lower_bound(wordStarts.begin(),wordStarts.end(),boundary);
                if(start==wordStarts.end())break;
                if(forward&&*start>pos)return *start;
                if(!forward&&*start>=pos)break;
                previous=*start;
            }
            return forward?wordStarts.back():previous;
        }
        auto it=std::lower_bound(wordStarts.begin(),wordStarts.end(),pos+int(forward));
        if(forward)return it==wordStarts.end()?wordStarts.back():*it;
        return it==wordStarts.begin()?wordStarts.front():*std::prev(it);
    }
    void pageClick(wxMouseEvent& e,bool word){
        endGesture();
        auto pt=canvas->CalcUnscrolledPosition(e.GetPosition());
        for(const auto& pin:pins)if(pin.rect.Contains(pt)){
            auto id=pin.id;showComments(true);commentPanel->activate(id);jumpComment(id);return;
        }
        if(!project||!showingDoc())return;auto i=mapped(e.GetPosition());if(!i)return;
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
        auto label=generatedLabel(str(source->GetText()),hit.offset);
        generated=!label.empty();
        if(generated){p=hit.offset;generatedName=utf(label);}
        if(word){selectOnPage(source->WordStartPosition(p,true),source->WordEndPosition(p,true));}
        else{selectOnPage(e.ShiftDown()&&caret?source->GetAnchor():p,p);}
        auto element=elementAt(elements,hit.offset);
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
            else if(key==WXK_UP||key==WXK_DOWN||key==WXK_HOME||key==WXK_END){
                bool forward=key==WXK_DOWN||key==WXK_END;
                int next=adjacentWord(source->GetCurrentPos(),forward,true);
                if(valid&&!stops.empty()&&(key==WXK_HOME||key==WXK_END))next=forward?stops.back().offset:stops.front().offset;
                selectOnPage(ext?source->GetAnchor():next,next);
                if(valid)if(auto stop=stopAt(next))revealStop(*stop);
            }
            else if(key==WXK_LEFT||key==WXK_RIGHT||key==WXK_BACK||key==WXK_DELETE){
                bool forward=key==WXK_RIGHT||key==WXK_DELETE;
                int pos=source->GetCurrentPos();
                int next=adjacentWord(pos,forward);
                if(key==WXK_LEFT||key==WXK_RIGHT){
                    selectOnPage(ext?source->GetAnchor():next,next);
                    if(valid)if(auto stop=stopAt(next))revealStop(*stop);
                }else{
                    auto text=str(source->GetText());
                    int a=source->GetSelectionStart(),b=source->GetSelectionEnd();
                    if(a!=b)applyEdit(pageReplace(text,a,b,""));
                    else{
                        a=std::min(pos,next);b=std::max(pos,next);
                        auto span=text.substr(a,b-a);
                        applyEdit(!span.empty()&&span.find_first_of("\\{}$%&#^_~")==std::string::npos?
                            pageReplace(text,a,b,""):pageDelete(text,pos,forward?1:-1));
                    }
                }
            }
            else if(key=='C'||key=='X'||key=='V'){
                if(key=='V'&&figureAction(true))return;
                wxClipboardLocker lock;if(!lock)return;
                int a=source->GetSelectionStart(),b=source->GetSelectionEnd();auto text=str(source->GetText());
                if(key=='V'){
                    wxTextDataObject data;
                    if(wxTheClipboard->GetData(data))applyEdit(pagePaste(text,a,b,str(data.GetText())));
                }else if(a!=b){
                    auto copy=pageCopy(text,a,b);
                    if(wxTheClipboard->SetData(new wxTextDataObject(utf(copy)))&&key=='X')applyEdit(pageCut(text,a,b));
                }
            }
            else if(key=='Z'||key=='Y'){
                bool redo=ext||key=='Y';
                if(!figureUndo(redo)){if(redo)source->Redo();else source->Undo();}
            }else if(key=='S')flush();
            else{e.Skip();return;}
        }else if(key==WXK_BACK||key==WXK_DELETE){
            groupGesture(Gesture::Deleting);
            int a=source->GetSelectionStart(),b=source->GetSelectionEnd();
            auto text=str(source->GetText());
            if(!valid){elements=findElements(text,&bodyBounds);letters=encodedLetters(text);}
            else prepareStops();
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
        else {e.Skip();return;}canvas->Refresh(false);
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
public:
    Frame(const fs::path& initial,bool split):wxFrame(nullptr,wxID_ANY,"GOATeX",wxDefaultPosition,{1440,900}){
        splitMode=split;gitShown=settings.ReadBool("git",true);showMarks=settings.ReadBool("changes",true);
        settings.Read("ratio",&ratio,.5);
        if(!(ratio>=.15 && ratio<=.85))ratio=.5;
        SetMinSize({760,440});root=panel(this,paper);auto main=new wxBoxSizer(wxVERTICAL);root->SetSizer(main);
        setWindowIcons();toolbar(main);workspace(main);trace("widgets");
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
        Bind(wxEVT_SYS_COLOUR_CHANGED,[this](wxSysColourChangedEvent& e){e.Skip();CallAfter([this]{applyTheme(true);});});
        Bind(wxEVT_TIMER,[this](wxTimerEvent&){endGesture();},undoTimer.GetId());
        Bind(wxEVT_TIMER,[this](wxTimerEvent&){report("");},hintTimer.GetId());
        source->Bind(wxEVT_CHAR_HOOK,[this](wxKeyEvent& e){
            if(e.ControlDown()){
                const int key=e.GetKeyCode();
                if(key=='V'||key=='Z'||key=='Y'){
                    safely([&]{
                        bool handled=key=='V'?figureAction(true):figureUndo(key=='Y'||e.ShiftDown());
                        if(!handled)e.Skip();
                    });
                    return;
                }
            }
            e.Skip();
        });
        source->Bind(wxEVT_STC_MODIFIED,[this](wxStyledTextEvent& e){
            if(loading||!project||file.empty())return;
            int type=e.GetModificationType();
            if(!(type&(wxSTC_MOD_INSERTTEXT|wxSTC_MOD_DELETETEXT)))return;
            preferredX.reset();
            int delta=(type&wxSTC_MOD_INSERTTEXT)?e.GetLength():-e.GetLength();
            if(!project->entry.empty())pendingChanges.push_back({file,e.GetPosition(),delta});
            if(comments.hasFile(file)||commentPanel->composing())
                safely([&]{commentChange(e.GetPosition(),delta);});
        });
        source->Bind(wxEVT_STC_CHANGE,[this](wxStyledTextEvent&){if(loading||!project||file.empty())return;stopsReady=false;
            if(!dirty&&str(source->GetText())==baseline)return;
            if(!dirty)typingBurst.Start();
            ++revision;saveRetries=0;dirty=true;valid=false;report("editing...");trace("edit");
            // A short pause produces a frame promptly. Continuous typing also
            // produces frames, without starting a native process for every key.
            saveTimer.StartOnce(std::clamp(90-int(typingBurst.Time()),1,24));
            if(pageFocus)canvas->Refresh(false);});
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
                if(referenceKey(e))return;
                if(!picking){if(editingElement)elementKey(e);else pageKey(e);return;}
                int key=e.GetKeyCode(),count=int(suggestions.size());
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
            if(!drag||!e.LeftIsDown()||!pageFocus){safely([&]{hoverAt(e.GetPosition());});return;}
            auto hit=mapped(e.GetPosition());
            if(!hit||hit->glyph.file!=file)return;
            selectOnPage(anchor,clickOffset(*hit));canvas->Refresh(false);
        });
        canvas->Bind(wxEVT_MOUSEWHEEL,[this](wxMouseEvent& e){
            if(e.ControlDown())zoomAt(zoomPercent+(e.GetWheelRotation()>0?25:-25),e.GetPosition());
            else if(e.ShiftDown()||e.GetWheelAxis()==wxMOUSE_WHEEL_HORIZONTAL)
                canvas->Scroll(std::max(0,canvas->GetViewStart().x-e.GetWheelRotation()/3),-1);
            else canvas->Scroll(-1,std::max(0,canvas->GetViewStart().y-e.GetWheelRotation()/3));
        });
        canvas->Bind(wxEVT_CONTEXT_MENU,[this](wxContextMenuEvent& e){
            auto pt=canvas->ScreenToClient(e.GetPosition());auto hit=mapped(pt);if(!hit)return;auto where=hit->glyph;
            wxMenu menu;menu.Append(900,"Go to source");if(canvas->GetPopupMenuSelectionFromUser(menu,pt)==900)safely([&]{
                mode(true);selectFile(where.file,false);source->GotoPos(where.offset);source->EnsureCaretVisible();source->SetFocus();});
        });
        Bind(wxEVT_TIMER,[this](wxTimerEvent&){
            if(!engine||closing||previewPass.runningBibtex||runEntry!=project->entry)return;
            try{publishPages(false);}
            catch(const std::exception&){pageTimer.Stop();} // retry at process exit
        },pageTimer.GetId());
        Bind(wxEVT_TIMER,[this](wxTimerEvent&){safely([&]{flush();});},SaveTimer);
        Bind(wxEVT_TIMER,[this](wxTimerEvent&){safely([&]{
            if(project && project->history.repository && project->history.readChanges(project->folder))drawHistory();
        });},GitTimer);
        Bind(wxEVT_TIMER,[this](wxTimerEvent&){safely([&]{if(theme=="System")applyTheme();external();});},WatchTimer);
        Bind(wxEVT_END_PROCESS,[this](wxProcessEvent& e){safely([&]{finished(e);});},Compile);
        Bind(wxEVT_END_PROCESS,[this](wxProcessEvent& e){safely([&]{exported(e);});},Export);
        Bind(wxEVT_END_PROCESS,[this](wxProcessEvent& e){safely([&]{preambleBuilt(e);});},Preamble);
        wxAcceleratorEntry keys[]={{wxACCEL_CTRL,'O',CmdOpen},{wxACCEL_CTRL,'S',CmdSave},{wxACCEL_ALT,WXK_RIGHT,NextPage},{wxACCEL_ALT,WXK_LEFT,PrevPage},{wxACCEL_CTRL,'N',CmdNew},{wxACCEL_CTRL|wxACCEL_ALT,'M',CmdComment}};
        Bind(wxEVT_MENU,[this](wxCommandEvent&){if(project){showComments(true);commentPanel->startNew();}},CmdComment);
        SetAcceleratorTable(wxAcceleratorTable(WXSIZEOF(keys),keys));
        Bind(wxEVT_MENU,[this](wxCommandEvent&){safely([&]{newPaper();});},CmdNew);
        Bind(wxEVT_MENU,[this](wxCommandEvent&){safely([&]{open({});});},CmdOpen);
        Bind(wxEVT_MENU,[this](wxCommandEvent&){safely([&]{if(flush())report("saved");});},CmdSave);
        Bind(wxEVT_MENU,[this](wxCommandEvent& e){navigate(e.GetId()==NextPage?1:-1);},NextPage,PrevPage);
        Bind(wxEVT_CLOSE_WINDOW,[this](wxCloseEvent& e){
            if(!flush()&&e.CanVeto()&&wxMessageBox("Discard the conflicting edit?","GOATeX",wxYES_NO|wxNO_DEFAULT,this)!=wxYES){e.Veto();return;}
            agentServer.stop();
            if((engine||exporter||preambler)&&e.CanVeto()){closing=true;if(pid)wxProcess::Kill(pid,wxSIGKILL);if(exportPid)wxProcess::Kill(exportPid,wxSIGKILL);if(preamblePid)wxProcess::Kill(preamblePid,wxSIGKILL);e.Veto();return;}e.Skip();
        });
        watch.Start(3000);layout();
        startAgent();acceptHandOffs(GetHandle());trace("agent");
        // Nothing to open (no file or folder given, no paper in the current folder): the start page.
        const bool blank=initial.empty()&&texFolderHere().empty();
        if(blank){opening=false;showStart(true);}
        CallAfter([this,initial,blank]{
            if(blank)return;
            // Paint before indexing the project and querying its Git history.
            trace("first idle");Refresh(false);Update();trace("painted");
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
        traceStep("init");wxInitAllImageHandlers();
        bool split=argc>1&&wxString(argv[1])=="--split";
        int folder=split?2:1;
        auto path=argc>folder?pathOf(wxString(argv[folder])):fs::path{};
        if(!path.empty()){
            std::error_code ec;auto full=fs::absolute(path,ec);if(!ec)path=full;
            // A second double-click: a running window with this file's project shows it.
            if(fs::is_regular_file(path)&&handOff(path))return false;
        }
        auto f=new Frame(path,split);traceStep("frame built");
        f->Show();traceStep("shown");return true;
    }
};
wxIMPLEMENT_APP(App);
