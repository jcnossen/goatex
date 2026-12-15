#include "resident.h"
#include <sstream>
#include <wx/stream.h>
#include <wx/utils.h>

bool residentWanted(){
#ifdef __WXMSW__
    static const bool on=[]{wxString v;return !(wxGetEnv("GOATEX_RESIDENT",&v)&&v=="0");}();
    return on;
#else
    return false;   // (the engine's resident mode is Windows' only)
#endif
}

ResidentEngine* ResidentEngine::start(wxEvtHandler* owner,int exitId,int lineId,const std::vector<wxString>& args,
                                      wxExecuteEnv& env,const std::string& key,
                                      std::function<std::string()> atDone){
    env.env["GTX_RESIDENT"]="1";
    std::vector<const wchar_t*> argv;for(auto& arg:args)argv.push_back(arg.wc_str());argv.push_back(nullptr);
    auto engine=new ResidentEngine(key);
    engine->proc=new wxProcess(owner,exitId);
    engine->proc->Redirect();
    engine->id=wxExecute(argv.data(),wxEXEC_ASYNC|wxEXEC_HIDE_CONSOLE,engine->proc,&env);
    if(engine->id<=0){delete engine->proc;engine->proc=nullptr;delete engine;return nullptr;}
    // (only this thread reads the stream; it ends when the process has gone: end of file)
    wxInputStream* in=engine->proc->GetInputStream();
    engine->reader=std::thread([engine,in,owner,lineId,atDone]{
        std::string partial;char buffer[4096];
        while(in){
            in->Read(buffer,sizeof buffer);
            size_t got=in->LastRead();
            if(!got)break;
            partial.append(buffer,got);
            std::vector<std::string> found;
            size_t start=0,end;
            while((end=partial.find('\n',start))!=std::string::npos){
                std::string s=partial.substr(start,end-start);
                if(!s.empty()&&s.back()=='\r')s.pop_back();
                if(s.rfind("@gtx page ",0)==0){
                    // ("page <n> <ms> <len> ...": the <len> bytes after the line, then a newline, are
                    // the page's display list; the line is given with them after its own newline)
                    std::istringstream fields(s.substr(10));int n=0;double ms=0;size_t len=0;
                    if(fields>>n>>ms>>len&&len){
                        if(partial.size()<end+1+len+1)break;   // (the rest still to come)
                        found.push_back(s.substr(5)+"\n"+partial.substr(end+1,len));
                        start=end+1+len+1;
                        continue;
                    }
                }
                if(s.rfind("@gtx ",0)==0)found.push_back(s.substr(5));
                if(s.rfind("@gtx done ",0)==0&&atDone){
                    // (the done line at once; then "files\n" and what atDone gives, read meanwhile)
                    {std::lock_guard<std::mutex> hold(engine->lock);for(auto& f:found)engine->pending.push_back(std::move(f));}
                    found.clear();
                    wxQueueEvent(owner,new wxThreadEvent(wxEVT_THREAD,lineId));
                    found.push_back("files\n"+atDone());
                }
                start=end+1;
            }
            partial.erase(0,start);
            if(found.empty())continue;
            {std::lock_guard<std::mutex> hold(engine->lock);for(auto& s:found)engine->pending.push_back(std::move(s));}
            wxQueueEvent(owner,new wxThreadEvent(wxEVT_THREAD,lineId));
        }
    });
    return engine;
}

ResidentEngine::~ResidentEngine(){
    // (after its END_PROCESS event, or abandon(): the process is gone)
    if(reader.joinable())reader.join();
    delete proc;
}

void ResidentEngine::drained(){
    if(reader.joinable())reader.join();
}

bool ResidentEngine::send(const char* command){
    if(!proc||!running)return false;
    auto out=proc->GetOutputStream();
    if(!out)return false;
    std::string line=std::string(command)+"\n";
    out->Write(line.data(),line.size());
    return out->LastWrite()==line.size();
}

std::vector<std::string> ResidentEngine::lines(){
    // (stderr: TeX writes nothing there in batch mode; drained so the pipe never fills)
    if(proc){
        auto err=proc->GetErrorStream();char buffer[4096];
        while(err&&proc->IsErrorAvailable()){err->Read(buffer,sizeof buffer);if(!err->LastRead())break;}
    }
    std::lock_guard<std::mutex> hold(lock);
    std::vector<std::string> result;result.swap(pending);
    return result;
}

void ResidentEngine::abandon(){
    if(!proc)return;
    long pid=id;
    if(running&&pid>0){
        wxProcess::Kill(pid,wxSIGKILL);
        // The project's folders may go next: wait for the process to let go of its files.
        for(int i=0;i<100&&wxProcess::Exists(pid);++i)wxMilliSleep(20);
    }
    // The reader ends at the pipe's end, before the wxProcess (and its stream) can go.
    if(reader.joinable())reader.join();
    // (no event to us any more: the wxProcess deletes itself on the process's end)
    proc->Detach();proc=nullptr;
    running=false;
}
