#include "remote.h"
#include <wx/wx.h>
#include <wx/dirdlg.h>
#include <wx/process.h>
#include <wx/stdpaths.h>
#include <algorithm>
#include <cctype>
#include <regex>

namespace {
using std::string;
using std::runtime_error;

string utf8(wxString s) { return s.Trim().Trim(false).ToStdString(wxConvUTF8); }

// Decode names for the local directory only. Git receives the original URL.
string decoded(const string& path) {
    string out;
    for (size_t i=0;i<path.size();++i) {
        if (path[i]=='%' && i+2<path.size() &&
            std::isxdigit((unsigned char)path[i+1]) && std::isxdigit((unsigned char)path[i+2])) {
            out+=char(std::stoi(path.substr(i+1,2),nullptr,16));
            i+=2;
        } else out+=path[i];
    }
    return out;
}

string inferredName(string url) {
    while (!url.empty() && url.back()=='/') url.pop_back();
    auto name=decoded(url.substr(url.find_last_of("/:")+1));
    if (name.size()>=4 && name.compare(name.size()-4,4,".git")==0) name.resize(name.size()-4);
    return name;
}

bool invalidChars(const string& s) {
    return s.find_first_of("\\?#")!=s.npos ||
           std::any_of(s.begin(),s.end(),[](unsigned char ch){return ch<32 || ch==127;});
}

void validateURL(const string& url) {
    constexpr auto invalid="Use an HTTPS, SSH, git@host:path or local file:/// repository URL.";
    constexpr auto credentials="Remove credentials from the URL. Use your Git credential helper or SSH key.";
    if (url.empty() || url.size()>4096 || invalidChars(url) || invalidChars(decoded(url)))
        throw runtime_error(invalid);
    const bool file=url.rfind("file://",0)==0;
    const bool https=url.rfind("https://",0)==0;
    const bool ssh=url.rfind("ssh://",0)==0;
    const bool scp=url.rfind("git@",0)==0;
    if (!file && !https && !ssh && !scp) throw runtime_error(invalid);
    auto start=scp?4:url.find("://")+3;
    auto split=url.find(scp?':':'/',start);
    if (split==url.npos || split+1>=url.size()) throw runtime_error(invalid);
    auto host=url.substr(start,split-start);
    if (file) {
        if ((!host.empty() && host!="localhost") || decoded(url.substr(split)).rfind("//",0)==0)
            throw runtime_error("Use a local file:/// URL with an absolute path.");
        return;
    }
    if (url.find(' ')!=url.npos) throw runtime_error("Encode spaces in the repository URL as %20.");
    auto at=host.find('@');
    if (at!=host.npos) {
        static const std::regex user("^[A-Za-z_][A-Za-z0-9_.-]{0,63}$");
        if (!ssh || !std::regex_match(host.substr(0,at),user) || host.find('@',at+1)!=host.npos)
            throw runtime_error(credentials);
        host.erase(0,at+1);
    }
    static const std::regex server(R"(^([A-Za-z0-9_][A-Za-z0-9._-]*|\[[0-9A-Fa-f:]+\])(?::([0-9]{1,5}))?$)");
    std::smatch match;
    if (!std::regex_match(host,match,server) ||
        (match[2].matched && (std::stoi(match[2])==0 || std::stoi(match[2])>65535)))
        throw runtime_error(invalid);
    if (scp && url[split+1]=='-') throw runtime_error(invalid);
}

void validateName(const string& name) {
    static const std::regex reserved(R"(^(?:\.git|(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?)$)",std::regex::icase);
    if (name.empty() || name.size()>255 || name.back()=='.' || invalidChars(name) ||
        name.find_first_of("/:*\"<>|")!=name.npos || std::regex_match(name,reserved))
        throw runtime_error("Enter a single new folder name without a path.");
}

// Git diagnostics can echo a remote with credentials or server-controlled text.
// Only return messages written here to the UI.
string explain(const string& errors) {
    auto has=[&](const char* s){return errors.find(s)!=errors.npos;};
    if (has("host key verification failed"))
        return "Verify the server's SSH host key with your SSH client, then retry.";
    if (has("authentication") || has("could not read username") || has("could not read password") ||
        has("permission denied") || has("403") || has("401") || has("terminal prompts disabled"))
        return "Git could not sign in. Check your credential helper, SSH key and repository permissions.";
    if (has("not possible to fast-forward") || has("divergent branches") || has("non-fast-forward"))
        return "The branches have diverged. Reconcile them in Git before syncing.";
    if (has("would be overwritten") || has("unstaged changes") || has("unmerged paths"))
        return "Commit or move your local changes before pulling.";
    if (has("no tracking information") || has("no upstream branch") || has("no configured push destination"))
        return "Set an upstream branch in Git before syncing.";
    if (has("rejected") || has("failed to push"))
        return "Push rejected. Check write access and pull the latest changes before retrying.";
    if (has("could not resolve") || has("unable to access") || has("timed out") || has("connect to host"))
        return "Git could not reach the server. Check the address and network connection.";
    if (has("transport") && has("not allowed"))
        return "Use an HTTPS, SSH or local file remote.";
    if (has("not found") || has("does not appear to be") || has("could not read from remote") || has("does not exist"))
        return "Repository unavailable. Check the address and your Git or SSH access.";
    return "Git could not complete the operation. Check the repository, permissions and connection.";
}

class GitProgress final : public wxDialog {
    wxTimer timer{this};
    wxProcess process{this,wxID_ANY};
    wxGauge* gauge;
    wxButton* cancel;
    long pid=0;
    bool stopping=false;
    Command result{-1,{},"Could not start Git. Check your installation."};

    void drain() {
        // Drain both pipes even on a noisy remote, bounding memory and work per tick.
        auto read=[](wxInputStream* pipe,string& buffer) {
            char bytes[4096];
            for (int i=0;i<32 && pipe && pipe->CanRead();++i) {
                auto count=pipe->Read(bytes,sizeof bytes).LastRead();
                if (!count) break;
                buffer.append(bytes,count);
                if (buffer.size()>32768) buffer.erase(0,buffer.size()-32768);
            }
        };
        read(process.GetInputStream(),result.output);
        read(process.GetErrorStream(),result.error);
    }
    void stop() {
        if (!pid || stopping) return;
        if (wxProcess::Kill(pid,wxSIGKILL,wxKILL_CHILDREN)==wxKILL_OK) {
            stopping=true;
            cancel->Disable();
        }
    }
public:
    GitProgress(wxWindow* parent,const wxString& title):wxDialog(parent,wxID_ANY,title) {
        auto box=new wxBoxSizer(wxVERTICAL);
        box->Add(new wxStaticText(this,wxID_ANY,title+"..."),0,wxALL,16);
        gauge=new wxGauge(this,wxID_ANY,100,wxDefaultPosition,FromDIP(wxSize(360,-1)));
        box->Add(gauge,0,wxEXPAND|wxLEFT|wxRIGHT,16);
        cancel=new wxButton(this,wxID_CANCEL,"Cancel");
        box->Add(cancel,0,wxALIGN_RIGHT|wxALL,16);
        SetSizerAndFit(box);
        CentreOnParent();
        Bind(wxEVT_BUTTON,[this](wxCommandEvent&){stop();},wxID_CANCEL);
        Bind(wxEVT_CLOSE_WINDOW,[this](wxCloseEvent& event){stop();if (event.CanVeto()) event.Veto();});
        Bind(wxEVT_TIMER,[this](wxTimerEvent&){drain();gauge->Pulse();});
        Bind(wxEVT_END_PROCESS,[this](wxProcessEvent& event){
            timer.Stop();
            drain();
            pid=0;
            result.code=event.GetExitCode();
            if (stopping) result={-1,{},"Git operation cancelled. Check the repository before retrying."};
            else if (result.code) {
                auto message=result.error+"\n"+result.output;
                std::transform(message.begin(),message.end(),message.begin(),[](unsigned char c){return std::tolower(c);});
                result.error=explain(message);
            } else result.error.clear();
            result.output.clear();
            EndModal(result.code?wxID_CANCEL:wxID_OK);
        });
    }
    Command run(const fs::path& folder,const std::vector<wxString>& args) {
        wxString client="git";
#ifdef __WXMSW__
        auto bundled=pathOf(wxStandardPaths::Get().GetExecutablePath()).parent_path()/"git/cmd/git.exe";
        if (fs::is_regular_file(bundled)) client=label(bundled);
#endif
        std::vector<wxString> all={client,"--no-pager","-c","color.ui=false","-C",label(folder)};
        all.insert(all.end(),args.begin(),args.end());
        std::vector<const wchar_t*> argv;
        for (auto& arg:all) argv.push_back(arg.wc_str());
        argv.push_back(nullptr);
        wxExecuteEnv env;
        wxGetEnvMap(&env.env);
        env.env["GIT_TERMINAL_PROMPT"]="0";
        // Keep any narrower transport policy inherited from the launching shell.
        wxString allowed;
        auto policy=env.env.find("GIT_ALLOW_PROTOCOL");
        for (wxString protocol:{"https","ssh","file"}) {
            if (policy!=env.env.end() && !(":"+policy->second+":").Contains(":"+protocol+":")) continue;
            if (!allowed.empty()) allowed+=":";
            allowed+=protocol;
        }
        if (allowed.empty()) return {-1,{},"No supported transport is allowed by your Git configuration."};
        env.env["GIT_ALLOW_PROTOCOL"]=allowed;
        env.env["LC_ALL"]="C";
        process.Redirect();
        wxLogNull quiet;
        pid=wxExecute(argv.data(),wxEXEC_ASYNC|wxEXEC_HIDE_CONSOLE|wxEXEC_MAKE_GROUP_LEADER,&process,&env);
        if (pid<=0) return result;
        result.error.clear();
        process.CloseOutput();
        timer.Start(60);
        ShowModal();
        return result;
    }
};

class CloneDialog final : public wxDialog {
    wxTextCtrl *url,*folder,*name;
    wxStaticText* status;
    bool custom=false;

    void clone() {
        try {
            auto address=utf8(url->GetValue());
            validateURL(address);
            auto leaf=utf8(name->GetValue());
            validateName(leaf);
            auto dir=fs::u8path(utf8(folder->GetValue()));
            if (!dir.is_absolute() || !fs::is_directory(dir))
                throw runtime_error("Choose an existing parent folder using its full path.");
            dir=fs::canonical(dir);
            auto target=dir/fs::u8path(leaf);
            // Reserving the directory atomically also rejects existing empty folders.
            std::error_code ec;
            if (!fs::create_directory(target,ec)) {
                if (!ec || ec==std::errc::file_exists)
                    throw runtime_error("That folder already exists. Choose a new folder name.");
                throw runtime_error("Cannot create this folder. Check its name and write permissions.");
            }
            GitProgress progress(this,"Cloning repository");
            auto result=progress.run(dir,{"clone","--",wxString::FromUTF8(address),label(target)});
            if (result.code) {
                // Git usually cleans up on failure. Never recursively remove a partial clone.
                if (fs::is_directory(fs::symlink_status(target,ec)) && fs::is_empty(target,ec))
                    fs::remove(target,ec);
                if (fs::exists(target,ec)) result.error+=" Inspect the incomplete folder before retrying.";
                throw runtime_error(result.error);
            }
            destination=target;
            EndModal(wxID_OK);
        } catch (const fs::filesystem_error&) {
            status->SetLabel("Cannot access this folder. Check the full path and permissions.");
        } catch (const std::exception& e) {
            status->SetLabel(wxString::FromUTF8(e.what()));
        }
        status->Wrap(status->GetClientSize().x);
    }
public:
    fs::path destination;
    CloneDialog(wxWindow* parent,const fs::path& initial):wxDialog(parent,wxID_ANY,"Open repository") {
        auto box=new wxBoxSizer(wxVERTICAL);
        auto field=[&](const wxString& title,const wxString& value=wxString(),bool browse=false) {
            box->Add(new wxStaticText(this,wxID_ANY,title),0,wxTOP|wxLEFT|wxRIGHT,14);
            auto row=new wxBoxSizer(wxHORIZONTAL);
            auto input=new wxTextCtrl(this,wxID_ANY,value);
            input->SetName(title);
            row->Add(input,1,wxALIGN_CENTER_VERTICAL);
            if (browse) {
                auto select=new wxButton(this,wxID_ANY,"Browse...");
                row->Add(select,0,wxLEFT|wxALIGN_CENTER_VERTICAL,8);
                select->Bind(wxEVT_BUTTON,[this,input](wxCommandEvent&){
                    wxDirDialog picker(this,"Choose parent folder",input->GetValue(),wxDD_DIR_MUST_EXIST);
                    if (picker.ShowModal()==wxID_OK) input->SetValue(picker.GetPath());
                });
            }
            box->Add(row,0,wxEXPAND|wxLEFT|wxRIGHT,14);
            return input;
        };
        url=field("Repository URL");
        url->SetHint("https://host/owner/project.git  or  git@host:owner/project.git");
        folder=field("Parent folder",label(initial),true);
        name=field("Folder name");
        status=new wxStaticText(this,wxID_ANY,"Use your Git credential helper or SSH key to sign in.",
                                wxDefaultPosition,FromDIP(wxSize(470,56)),wxST_NO_AUTORESIZE);
        box->Add(status,0,wxEXPAND|wxLEFT|wxRIGHT|wxTOP,14);
        auto actions=new wxBoxSizer(wxHORIZONTAL);
        actions->AddStretchSpacer();
        actions->Add(new wxButton(this,wxID_CANCEL,"Cancel"),0,wxRIGHT,8);
        auto accept=new wxButton(this,wxID_OK,"Clone and open");
        actions->Add(accept);
        box->Add(actions,0,wxEXPAND|wxLEFT|wxRIGHT|wxBOTTOM,14);
        SetSizerAndFit(box);
        CentreOnParent();
        name->Bind(wxEVT_TEXT,[this](wxCommandEvent&){custom=!name->IsEmpty();});
        url->Bind(wxEVT_TEXT,[this](wxCommandEvent&){
            if (!custom) name->ChangeValue(wxString::FromUTF8(inferredName(utf8(url->GetValue()))));
        });
        accept->SetDefault();
        accept->Bind(wxEVT_BUTTON,[this](wxCommandEvent&){clone();});
        url->SetFocus();
    }
};
} // namespace

fs::path openRepository(wxWindow* parent,const fs::path& defaultParent) {
    CloneDialog dialog(parent,defaultParent);
    return dialog.ShowModal()==wxID_OK?dialog.destination:fs::path{};
}

Command syncRepository(wxWindow* parent,const fs::path& folder,bool push) {
    GitProgress progress(parent,push?"Pushing commits":"Pulling changes");
    if (push) return progress.run(folder,{"push"});
    return progress.run(folder,{"pull","--ff-only","--no-rebase","--no-autostash"});
}
