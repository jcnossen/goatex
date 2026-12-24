#include "project.h"
#include <wx/process.h>
#include <wx/utils.h>
#include <wx/file.h>
#include <wx/log.h>
#include <wx/stream.h>
#include <wx/stdpaths.h>
#include <wx/thread.h>
#ifdef __WXMSW__
#include <windows.h>
#else
#include <spawn.h>
#include <fcntl.h>
#include <sys/wait.h>
#include <unistd.h>
#endif
#include <climits>
#include <algorithm>
#include <fstream>
#include <random>
#include <set>
#include <sstream>
#include <unordered_map>
#include <cctype>

wxString label(const fs::path& p) { return wxString::FromUTF8(p.generic_u8string()); }
fs::path pathOf(const wxString& s) { return fs::u8path(s.ToStdString(wxConvUTF8)); }
std::string bytes(const fs::path& p) {
    std::ifstream in(p,std::ios::binary);
    if(!in) throw std::runtime_error("Cannot read "+p.u8string());
    return {std::istreambuf_iterator<char>(in),{}};
}
void put(const fs::path& p,const std::string& s) {
    std::ofstream out(p,std::ios::binary);
    out.write(s.data(),s.size()); out.close();
    if(!out) throw std::runtime_error("Cannot write "+p.u8string());
}
bool within(const fs::path& parent,const fs::path& child) {
    auto rel=fs::weakly_canonical(child).lexically_relative(fs::canonical(parent));
    return !rel.empty() && !rel.is_absolute() && *rel.begin()!="..";
}
bool isTex(const fs::path& p) { auto s=label(p.extension()).Lower(); return s==".tex"||s==".ltx"; }
bool isText(const fs::path& p) {
    static const std::set<wxString> binary={".png",".jpg",".jpeg",".gif",".pdf",".eps",".ps",".svg",".zip",".gz",".ttf",".otf",".woff",".wasm",".dll",".exe",".ico",".bmp",".webp"};
    return !binary.count(label(p.extension()).Lower());
}

static std::string drain(wxInputStream* stream) {
    std::string result; char data[4096];
    if(stream) do {
        stream->Read(data,sizeof data); result.append(data,stream->LastRead());
    } while(stream->LastRead()==sizeof data);
    return result;
}
// wxExecute uses the GUI event loop and must run on the main thread. The
// loader only runs local read commands. Capture their binary stdout directly,
// with no shell, terminal input, or second pipe that can fill up on stderr.
static Command readGit(const std::vector<wxString>& args){
    Command result{-1,{},{}};
    char buffer[16384];
#ifdef __WXMSW__
    std::wstring line;
    for(auto& arg:args){
        if(!line.empty())line+=L' ';
        line+=L'"';
        size_t slashes=0;
        for(wchar_t c:arg.ToStdWstring()){
            if(c==L'\\'){++slashes;continue;}
            line.append(c==L'"'?2*slashes+1:slashes,L'\\');slashes=0;line+=c;
        }
        line.append(2*slashes,L'\\');line+=L'"';
    }
    SECURITY_ATTRIBUTES sa{sizeof(sa),nullptr,TRUE};
    HANDLE input,output;
    if(!CreatePipe(&input,&output,&sa,0))return result;
    SetHandleInformation(input,HANDLE_FLAG_INHERIT,0);
    HANDLE nil=CreateFileW(L"NUL",GENERIC_READ|GENERIC_WRITE,FILE_SHARE_READ|FILE_SHARE_WRITE,&sa,OPEN_EXISTING,0,nullptr);
    STARTUPINFOEXW si{};si.StartupInfo.cb=sizeof(si);
    si.StartupInfo.dwFlags=STARTF_USESTDHANDLES;
    si.StartupInfo.hStdOutput=output;si.StartupInfo.hStdError=si.StartupInfo.hStdInput=nil;
    // Do not leak the running typesetter's handles into Git.
    SIZE_T size=0;InitializeProcThreadAttributeList(nullptr,1,0,&size);
    std::vector<char> data(size);
    si.lpAttributeList=reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(data.data());
    PROCESS_INFORMATION pi{};
    HANDLE allowed[]={output,nil};
    if(InitializeProcThreadAttributeList(si.lpAttributeList,1,0,&size)){
        if(UpdateProcThreadAttribute(si.lpAttributeList,0,PROC_THREAD_ATTRIBUTE_HANDLE_LIST,allowed,sizeof(allowed),nullptr,nullptr))
            CreateProcessW(nullptr,line.data(),nullptr,nullptr,TRUE,EXTENDED_STARTUPINFO_PRESENT|CREATE_NO_WINDOW,
                           nullptr,nullptr,&si.StartupInfo,&pi);
        DeleteProcThreadAttributeList(si.lpAttributeList);
    }
    CloseHandle(output);CloseHandle(nil);
    if(pi.hProcess){
        CloseHandle(pi.hThread);
        DWORD n;
        while(ReadFile(input,buffer,sizeof(buffer),&n,nullptr)&&n)result.output.append(buffer,n);
        WaitForSingleObject(pi.hProcess,INFINITE);
        DWORD code;if(GetExitCodeProcess(pi.hProcess,&code))result.code=int(code);
        CloseHandle(pi.hProcess);
    }
    CloseHandle(input);
#else
    std::vector<std::string> strings;
    for(auto& arg:args)strings.push_back(arg.ToStdString(wxConvUTF8));
    std::vector<char*> argv;for(auto& s:strings)argv.push_back(s.data());argv.push_back(nullptr);
    int fd[2];if(pipe2(fd,O_CLOEXEC))return result;
    posix_spawn_file_actions_t actions;
    posix_spawn_file_actions_init(&actions);
    posix_spawn_file_actions_adddup2(&actions,fd[1],STDOUT_FILENO);
    posix_spawn_file_actions_addopen(&actions,STDIN_FILENO,"/dev/null",O_RDONLY,0);
    posix_spawn_file_actions_addopen(&actions,STDERR_FILENO,"/dev/null",O_WRONLY,0);
    pid_t pid;
    int failed=posix_spawnp(&pid,argv[0],&actions,nullptr,argv.data(),environ);
    posix_spawn_file_actions_destroy(&actions);
    close(fd[1]);
    if(!failed){
        for(;;){
            auto n=read(fd[0],buffer,sizeof(buffer));
            if(n<0&&errno==EINTR)continue;
            if(n<=0)break;
            result.output.append(buffer,n);
        }
        int status;pid_t done;
        do{done=waitpid(pid,&status,0);}while(done<0&&errno==EINTR);
        if(done==pid&&WIFEXITED(status))result.code=WEXITSTATUS(status);
    }
    close(fd[0]);
#endif
    return result;
}
Command git(const fs::path& folder,std::vector<wxString> args) {
    wxString client="git";
#ifdef __WXMSW__
    static const auto bundled=[]{
        std::wstring exe(32768,0);exe.resize(GetModuleFileNameW(nullptr,exe.data(),DWORD(exe.size())));
        return fs::path(exe).parent_path()/"git/cmd/git.exe";
    }();
    if(fs::is_regular_file(bundled))client=label(bundled);
#endif
    std::vector<wxString> all={client,"--no-pager","-c","color.ui=false","-c","core.quotepath=false",
                              "-C",label(folder)};
    all.insert(all.end(),args.begin(),args.end());
    // On Windows wxExecute can dispatch sent mouse messages even with
    // wxEXEC_NOEVENTS. A second range selection must not re-enter compare()
    // while it is populating the first selection's blob or diff cache.
    bool direct=!wxIsMainThread();
#ifdef __WXMSW__
    if(!args.empty()&&(args.front()=="show"||args.front()=="--literal-pathspecs"))direct=true;
#endif
    if(direct)return readGit(all);
    std::vector<const wchar_t*> argv; for(auto& a:all) argv.push_back(a.wc_str()); argv.push_back(nullptr);
    wxExecuteEnv env; wxGetEnvMap(&env.env); env.env["GIT_TERMINAL_PROMPT"]="0";
    wxProcess proc; proc.Redirect();
    // Autosave refreshes Git while the writer is typing. Disabling the frame
    // during the child process would move the OS keyboard focus off the page.
    long code=wxExecute(argv.data(),wxEXEC_SYNC|wxEXEC_HIDE_CONSOLE|wxEXEC_NOEVENTS|wxEXEC_NODISABLE,&proc,&env);
    return {int(code),drain(proc.GetInputStream()),drain(proc.GetErrorStream())};
}
static std::string trim(std::string s) {
    while(!s.empty() && (s.back()=='\r'||s.back()=='\n')) s.pop_back();
    return s;
}
static std::vector<std::string> split(const std::string& s,char sep) {
    std::vector<std::string> v; size_t pos=0;
    while(pos<s.size()) { auto end=s.find(sep,pos); v.push_back(s.substr(pos,end-pos)); if(end==s.npos) break; pos=end+1; }
    return v;
}
bool History::readChanges(const fs::path& dir) {
    auto status=git(dir,{"status","--porcelain=v1","-z","--untracked-files=all","--","."});
    if(status.code)return false;
    changes.clear();
    auto entries=split(status.output,'\0');
    for(size_t n=0;n<entries.size();++n) {
        auto& row=entries[n]; if(row.size()<4) continue;
        auto name=row.substr(3);
        if(name.rfind(prefix,0)==0) name.erase(0,prefix.size());
        changes.push_back({row.substr(0,2),fs::u8path(name)});
        if(row[0]=='R'||row[0]=='C'||row[1]=='R'||row[1]=='C') ++n;
    }
    return true;
}
// Poll the small Git metadata files instead of starting Git every few seconds.
// Linked worktrees have their own HEAD but share branch refs.
std::string History::headStamp() const {
    if(gitDir.empty()||commonDir.empty())return {};
    auto line=[](const fs::path& p){std::ifstream in(p);std::string s;std::getline(in,s);return s;};
    auto head=line(gitDir/"HEAD");
    if(head.rfind("ref: refs/",0)==0&&head.find("..")==head.npos)
        head+=line(commonDir/fs::u8path(head.substr(5)));
    // Git replaces loose refs by renaming lock files. A directory timestamp
    // catches newly created, moved and deleted tips even with a detached HEAD.
    std::error_code ec;
    for(const auto& path:refDirs)
        head+=":"+std::to_string(fs::last_write_time(path,ec).time_since_epoch().count());
    return head;
}
void History::read(const fs::path& dir) {
    *this={};
    loaded=true;
    auto paths=split(git(dir,{"rev-parse","--show-prefix","--path-format=absolute","--git-dir","--git-common-dir"}).output,'\n');
    if(!paths.empty())prefix=trim(paths[0]);
    if(paths.size()>=3){
        gitDir=fs::u8path(trim(paths[1]));commonDir=fs::u8path(trim(paths[2]));
        refDirs.push_back(commonDir/"packed-refs");
        for(auto kind:{"heads","remotes"}){
            auto root=commonDir/"refs"/kind;
            refDirs.push_back(root);
            std::error_code ec;
            for(fs::recursive_directory_iterator it(root,ec),end;!ec&&it!=end;it.increment(ec))
                if(it->is_directory(ec)&&!it->is_symlink(ec))refDirs.push_back(it->path());
        }
        lastHead=headStamp();
    }
    if(!readChanges(dir))return;
    repository=true;
    branch=trim(git(dir,{"branch","--show-current"}).output);
    if(branch.empty())branch="HEAD";
    remote=!trim(git(dir,{"remote"}).output).empty();
    auto localLog=git(dir,{"log","-100","--topo-order","--format=%H","HEAD","--branches","--not","--remotes"});
    auto hashes=split(localLog.output,'\n'); std::set<std::string> local(hashes.begin(),hashes.end());
    auto readLog=[&](bool allBranches,std::vector<Commit>& out){
        std::vector<wxString> args={"log","-100","--topo-order","--decorate=full",
            "--decorate-refs=refs/heads/*","--decorate-refs=refs/remotes/*",
            "--format=%H%x1f%h%x1f%P%x1f%D%x1f%s%x1f%an%x1f%ar","HEAD"};
        if(allBranches)args.insert(args.end(),{"--branches","--remotes"});
        for(const auto& row:split(git(dir,args).output,'\n')){
            auto v=split(trim(row),'\x1f');
            if(v.size()!=7)continue;
            Commit c{v[0],v[1],v[4],v[5],v[6],local.count(v[0])>0,split(v[2],' '),{}};
            // Ref names can contain commas, but never a comma followed by a space.
            for(size_t i=0;i<v[3].size();){
                auto next=v[3].find(", ",i);
                auto ref=v[3].substr(i,next-i);
                if(ref.rfind("refs/heads/",0)==0)ref.erase(0,11);
                else if(ref.rfind("refs/remotes/",0)==0){
                    ref.erase(0,13);
                    if(ref.size()>=5&&ref.compare(ref.size()-5,5,"/HEAD")==0)ref.clear();
                }else ref.clear();
                if(!ref.empty())c.branches+=(c.branches.empty()?"":", ")+ref;
                if(next==std::string::npos)break;
                i=next+2;
            }
            out.push_back(std::move(c));
        }
    };
    readLog(false,commits);
    if(commits.empty())return;
    readLog(true,graph);
    // A long unrelated history must never push the checked-out commit out of view.
    if(std::none_of(graph.begin(),graph.end(),[&](const Commit& c){return c.hash==commits.front().hash;}))
        graph=commits;
}
Project::Project(const fs::path& dir,const std::atomic_bool* cancel):folder(fs::canonical(dir)) {
    auto check=[&]{if(cancel&&cancel->load())throw std::runtime_error("Opening cancelled.");};
    do { temp=fs::temp_directory_path()/("goatex-"+std::to_string(std::random_device{}())); }
    while(!fs::create_directory(temp));
    try {
        fs::permissions(temp,fs::perms::owner_all,fs::perm_options::replace);
        mirror=temp/"project"; state=temp/"state"; fs::create_directory(mirror); fs::create_directory(state);
        // In a repository (a .git in the folder or above it): its files as Git lists them.
        // The rest of its history waits (History::loaded).
        for(auto p=folder;;p=p.parent_path()) {
            std::error_code ec;
            if(fs::exists(p/".git",ec)) {
                auto rel=folder.lexically_relative(p).generic_u8string();
                history.repository=true; history.prefix=rel=="."||rel.empty()?"":rel+"/";
                break;
            }
            if(p==p.root_path()||p.parent_path()==p) break;
        }
        std::vector<fs::path> paths;
        if(history.repository) {
            auto list=git(folder,{"ls-files","--cached","--others","--exclude-standard","-z","--","."});
            if(list.code) history.repository=false;   // (not one Git can read: as a folder)
            else for(auto& name:split(list.output,'\0')) paths.push_back(fs::u8path(name));
        }
        if(!history.repository) {
            for(fs::recursive_directory_iterator it(folder),end;it!=end;++it) {
                check();
                if(it->is_symlink()||it->path()==temp||it->path().filename()==".git") {it.disable_recursion_pending();continue;}
                if(it->is_regular_file()) paths.push_back(it->path().lexically_relative(folder));
            }
        }
        std::sort(paths.begin(),paths.end()); paths.erase(std::unique(paths.begin(),paths.end()),paths.end());
        for(auto& p:paths) {
            check();
            auto src=folder/p; if(!within(folder,src)||!fs::is_regular_file(src)||fs::is_symlink(src)) continue;
            fs::create_directories((mirror/p).parent_path()); fs::copy_file(src,mirror/p);
            files.push_back(p);
            if(isTex(p)){
                texTimes[p]=fs::last_write_time(src);
                if(bytes(src).find("\\documentclass")!=std::string::npos)documents.push_back(p);
            }
        }
        if(!documents.empty()) entry=std::find(documents.begin(),documents.end(),"main.tex")!=documents.end()?"main.tex":documents.front();
    } catch(...) { std::error_code e;fs::remove_all(temp,e); throw; }
}
Project::~Project(){std::error_code ec;fs::remove_all(temp,ec);}
void Project::save(const fs::path& f,const std::string& original,const std::string& data) {
    auto path=folder/f;
    if(!within(folder,path))throw std::runtime_error("File is outside the project.");
    auto current=bytes(path);
    if(current!=data){
        if(current!=original)throw std::runtime_error("Changed on disk: "+f.u8string()+". Reopen before overwriting.");
        // The frame reports save errors and may retry. A native error dialog here would steal typing focus.
        wxLogNull quiet;
        wxTempFile file(label(path));
        if(!file.IsOpened()||!file.Write(data.data(),data.size())||!file.Commit())
            throw SaveAccessError("Could not save "+f.u8string());
    }
}

// Preflight every linked source before the first write. On a write failure
// restore only snapshots that still contain the data written by this operation.
void saveSources(Project& project, const std::map<fs::path, std::string>& before,
                 const std::map<fs::path, std::string>& after, std::map<fs::path, std::string>& queued) {
    if (before.size() != after.size()) throw std::logic_error("Missing source snapshot");
    for (const auto& [path, content] : before) {
        if (!after.count(path)) throw std::logic_error("Missing source snapshot");
        const auto actual = project.folder / path;
        if (!within(project.folder, actual) || fs::is_symlink(actual) || bytes(actual) != content)
            throw std::runtime_error("Changed on disk: " + path.u8string() + ". Reopen before editing.");
    }
    std::vector<fs::path> written;
    written.reserve(after.size());
    try {
        for (const auto& [path, content] : after) {
            project.save(path, before.at(path), content);
            written.push_back(path);
        }
    } catch (...) {
        std::string failed;
        for (const auto& path : written) {
            try { project.save(path, after.at(path), before.at(path)); }
            catch (...) { failed += " " + path.u8string(); }
        }
        if (!failed.empty()) throw std::runtime_error("Review files that could not be restored:" + failed);
        throw;
    }
    for (const auto& [path, content] : after) queued[path] = content;
}

struct Token {int start,end; std::string_view text;};
static std::vector<Token> tokens(const std::string& s) {
    std::vector<Token> v;
    auto word=[](unsigned char c){return std::isalnum(c)||c>=128||c=='_';};
    for(size_t n=0;n<s.size();) {
        if(std::isspace(static_cast<unsigned char>(s[n]))) {++n;continue;}
        auto a=n++; if(word(s[a])) while(n<s.size()&&word(s[n])) ++n;
        v.push_back({int(a),int(n),std::string_view(s).substr(a,n-a)});
    } return v;
}
// Myers' shortest edit path, as in the web preview. Bound the trace for
// wholesale rewrites. A gap with no path in budget stays unmatched.
static void matchRun(const std::vector<Token>& a,int i,int ae,const std::vector<Token>& b,int j,int be,
                     std::vector<int>& matches) {
    while(i<ae&&j<be&&a[i].text==b[j].text)matches[i++]=j++;
    while(i<ae&&j<be&&a[ae-1].text==b[be-1].text)matches[--ae]=--be;
    const int n=ae-i,m=be-j,limit=std::min(n+m,1024);
    if(!n||!m||std::abs(n-m)>limit)return;
    const int mid=limit+1;
    std::vector<int> v(2*limit+3);
    std::vector<std::vector<int>> trace;
    for(int d=0;d<=limit;++d){
        trace.emplace_back(v.begin()+mid-d-1,v.begin()+mid+d+2);
        for(int k=-d;k<=d;k+=2){
            const int z=mid+k;
            int x=k==-d||(k!=d&&v[z-1]<v[z+1])?v[z+1]:v[z-1]+1;
            int y=x-k;
            while(x<n&&y<m&&a[i+x].text==b[j+y].text){++x;++y;}
            v[z]=x;
            if(x<n||y<m)continue;
            for(int step=d;step>0;--step){
                const auto& prev=trace[step];
                int diag=x-y,at=step+1+diag;
                bool down=diag==-step||(diag!=step&&prev[at-1]<prev[at+1]);
                int px=prev[at+(down?1:-1)],py=px-(diag+(down?1:-1));
                while(x>px&&y>py)matches[i+--x]=j+--y;
                x=px;y=py;
            }
            return;
        }
    }
}

// Keep blank lines as anchors too. Git counts physical source lines, while
// marks refer to byte offsets in the original (possibly CRLF) editor buffer.
static std::vector<Token> sourceLines(std::string_view text){
    std::vector<Token> lines;
    for(size_t start=0;start<text.size();){
        auto end=text.find('\n',start);
        if(end==text.npos)end=text.size();
        auto line=text.substr(start,end-start);
        if(!line.empty()&&line.back()=='\r')line.remove_suffix(1);
        lines.push_back({int(start),int(end),line});
        start=end+1;
    }
    return lines;
}

static std::vector<int> localLines(const std::vector<Token>& a,const std::vector<Token>& b){
    std::vector<int> map(a.size(),-1);
    matchRun(a,0,int(a.size()),b,0,int(b.size()),map);
    return map;
}

// Convert @@ -old,count +new,count @@ into unchanged anchors. For a zero
// count Git names the preceding line, otherwise it names the first changed line.
static bool gitAnchors(const std::string& patch,const std::vector<Token>& a,
                       const std::vector<Token>& b,std::vector<int>& map){
    int i=0,j=0;
    auto gap=[&](int x,int y){
        if(x<i||y<j||x>int(a.size())||y>int(b.size())||x-i!=y-j)return false;
        while(i<x){
            if(a[i].text!=b[j].text)return false;
            map[i++]=j++;
        }
        return true;
    };
    for(size_t at=0;at<patch.size();){
        auto end=patch.find('\n',at);
        if(end==patch.npos)end=patch.size();
        if(patch.compare(at,4,"@@ -")==0){
            std::istringstream in(patch.substr(at+4,end-at-4));
            auto range=[&](int& start,int& count,int limit){
                count=1;
                if(!(in>>start)||start<0)return false;
                if(in.peek()==','){
                    in.get();
                    if(!(in>>count)||count<0)return false;
                }
                if(count)--start;
                return start>=0&&start<=limit&&count<=limit-start;
            };
            int x,n,y,m;char sign;
            if(!range(x,n,int(a.size()))||!(in>>sign)||sign!='+'||
               !range(y,m,int(b.size()))||!gap(x,y))return false;
            i+=n;j+=m;
        }
        at=end+1;
    }
    return gap(int(a.size()),int(b.size()));
}

void GitLines::read(const fs::path& folder,const fs::path& file,const std::string& from,
                    const std::string& to,const std::string& before,const std::string& after){
    runs.clear();
    target=after;
    auto a=sourceLines(before),b=sourceLines(after);
    matches.assign(a.size(),-1);
    if(a.empty()||b.empty())return;
    if(before!=after&&!from.empty()){
        std::vector<wxString> args={"--literal-pathspecs","diff","--no-ext-diff","--no-textconv",
            "--no-renames","--no-color","--unified=0","--inter-hunk-context=0",wxString::FromUTF8(from)};
        if(!to.empty())args.push_back(wxString::FromUTF8(to));
        args.insert(args.end(),{"--",label(file)});
        auto result=git(folder,std::move(args));
        if(!result.code&&gitAnchors(result.output,a,b,matches))return;
    }
    // Git cannot see untracked files or unsaved buffers. Never use a patch
    // whose unchanged regions disagree with the snapshots being painted.
    matches=localLines(a,b);
}

static std::vector<int> align(const std::vector<Token>& a,const std::string& before,
                              const std::vector<Token>& b,const std::string& after,const GitLines& diff){
    auto left=sourceLines(before),right=sourceLines(after);
    auto lines=diff.matches;
    if(diff.target!=after){
        // While typing, carry Git's anchors through the local edits. No Git
        // process or disk I/O belongs on the prediction or typesetting path.
        auto live=localLines(sourceLines(diff.target),right);
        for(int& line:lines)if(line>=0)line=live[line];
    }
    std::vector<int> map(a.size(),-1);
    auto refine=[&](int ai,int i,int bj,int j){
        if(ai==i||bj==j)return;
        if(i-ai+j-bj<128){
            matchRun(a,ai,i,b,bj,j,map);
            return;
        }
        auto text=std::string_view(after).substr(b[bj].start,b[j-1].end-b[bj].start);
        auto& run=diff.runs[ai];
        if(int(run.offsets.size())==i-ai&&text==run.text){
            for(int k=ai;k<i;++k)if(run.offsets[k-ai]>=0)map[k]=bj+run.offsets[k-ai];
            return;
        }
        matchRun(a,ai,i,b,bj,j,map);
        run.text=text;
        run.offsets.assign(map.begin()+ai,map.begin()+i);
        for(int& offset:run.offsets)if(offset>=0)offset-=bj;
    };
    int i=0,j=0;
    for(size_t n=0;n<lines.size();++n)if(lines[n]>=0){
        const auto& x=left[n];const auto& y=right[lines[n]];
        int ai=i,bj=j;
        while(i<int(a.size())&&a[i].start<x.start)++i;
        while(j<int(b.size())&&b[j].start<y.start)++j;
        // Only the two sides of this hunk can explain each other's tokens.
        refine(ai,i,bj,j);
        while(i<int(a.size())&&a[i].start<x.end)map[i++]=j++;
    }
    refine(i,int(a.size()),j,int(b.size()));
    return map;
}
Marks compareText(const std::string& before,const std::string& after,const std::string& working,
                  const GitLines& diff,const GitLines& projection) {
    if(before==after)return {};
    auto a=tokens(before),b=tokens(after);
    auto matches=align(a,before,b,after,diff);
    // A historical range needs a second mapping from B to today's page.
    const bool range=after!=working;
    auto c=range?tokens(working):std::vector<Token>{};
    auto live=range?align(b,after,c,working,projection):std::vector<int>{};
    auto position=[&](int j){return range?live[j]:j;};
    const auto& current=range?c:b;
    std::vector<bool> same(b.size(),false);
    for(int j:matches) if(j>=0) same[j]=true;
    Marks r;
    for(size_t j=0;j<b.size();++j) if(!same[j]&&position(j)>=0) {
        auto& t=current[position(j)]; r.added.emplace_back(t.start,t.end);
    }
    for(size_t i=0;i<matches.size();) {
        if(matches[i]>=0){++i;continue;}
        auto first=i;
        int j=i?matches[i-1]+1:0;
        while(i<matches.size()&&matches[i]<0) ++i;
        // A common suffix can pair the period after a removed sentence with
        // the one before it. Keep the closing punctuation with its sentence.
        if(i<matches.size()&&matches[i]==j&&a[first].text==a[i].text&&
           (a[i].text=="."||a[i].text=="!"||a[i].text=="?")&&position(j)>=0){
            r.deleted.push_back({current[position(j)].end,before.substr(a[first+1].start,a[i].end-a[first+1].start)});
            continue;
        }
        while(j<int(b.size())&&position(j)<0)++j;
        int offset=j<int(b.size())?current[position(j)].start:int(working.size());
        r.deleted.push_back({offset,before.substr(a[first].start,a[i-1].end-a[first].start)});
    }
    return r;
}
bool Marks::addition(int off) const {
    auto it=std::upper_bound(added.begin(),added.end(),std::make_pair(off,INT_MAX));
    return it!=added.begin() && off < std::prev(it)->second;
}
