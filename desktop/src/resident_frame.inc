    // ---- The resident preview engine (resident.h), inside Frame ----
    // While it holds, preview passes are commands to one engine process: "run"
    // after an edit (it goes on from a checkpoint before the edit), "full" for a
    // rerun (cross-references, a bibliography). `engine` points at its process
    // while it typesets, as at a one-shot pass's.
    std::unique_ptr<ResidentEngine> resident;
    // The manifest's lines as the engine sent them (its file, the same; ok: all of them seen since it
    // started), and the display lists it sent with them, by hash: read without opening the files
    struct {std::vector<std::string> lines;size_t count=0;bool ok=true;std::map<std::string,std::string> lists;} residentManifest;
    bool residentPass=false,residentStop=false,residentRerun=false;
    bool passResident=false;   // (the last preview pass ran in it: its pages as it sent them, to its end)
    int residentFailures=0;   // (after two crashes: one process per pass again)
    bool residentDeferred=false;   // (its lines waiting for keys, since residentDeferredSince)
    std::chrono::steady_clock::time_point residentDeferredSince;
    bool residentIdle=false;  // (its lines to read when the app is next idle)
    // (its last pass's .aux and .log, read as it ended; pass: the count of done lines then)
    struct {bool ok=false;std::string aux,log;int pass=0;} residentFiles;
    int residentDone=0,residentRecheck=0;   // (done lines; the one whose rerun check waits for its files)
    bool residentUsable(){return residentWanted()&&residentFailures<2;}
    // A preview pass in the resident engine: the running one if it was started for
    // this document, format and folders, else a new one. False: use a process of its own.
    // (So a new engine when the preamble format comes or goes, -fmt=: one that
    // typesets the preamble itself goes back to the start for an edit on the first
    // pages; one that loads the format has its first checkpoint after the preamble.)
    bool startResident(const std::vector<wxString>& args,wxExecuteEnv& env,const fs::path& state){
        std::string key=str(env.cwd);
        for(auto& arg:args)key+="\n"+str(arg);
        residentRerun=false;residentStop=false;published=0;
        if(resident&&resident->running&&resident->key==key){
            // (the engine cuts the manifest back to the pages it keeps: they stay as shown)
            std::string command=previewPass.reruns?"full":"run";
            // (the edit: its paragraph's lines at once, a checkpoint at its start; desktop-para.h)
            if(!paraEdit.file.empty()){
                auto rel=(project->mirror/paraEdit.file).lexically_relative(project->mirror/runEntry.parent_path()).generic_u8string();
                if(!rel.empty()&&rel.rfind("..",0)!=0)
                    command+=" "+std::to_string(paraEdit.id)+" "+std::to_string(paraEdit.at)+" "+std::to_string(paraEdit.hint)+" "+rel;
                paraEdit.file.clear();
            }
            if(!resident->send(command.c_str())){stopResident();return startResident(args,env,state);}
            trace("resident "+command);
        }else{
            stopResident();
            std::error_code ec;fs::remove(state/"pages",ec);
            // (at each pass's end its .aux and .log, for needsPass: "<aux>\0<log>")
            const auto base=state/runEntry.stem();
            resident.reset(ResidentEngine::start(this,ResidentExit,ResidentLine,args,env,key,[base]{
                auto read=[](const fs::path& p){std::ifstream in(p,std::ios::binary);return std::string(std::istreambuf_iterator<char>(in),{});};
                return read(fs::path(base).concat(".aux"))+'\0'+read(fs::path(base).concat(".log"));
            }));
            residentManifest={};
            if(!resident)return false;
            trace(std::string("spawn resident engine")+(fastPass?" (preamble format)":""));
        }
        engine=resident->process();pid=resident->pid();residentPass=true;passResident=true;
        passWatch.Start();
        return true;
    }
    // Ends the resident engine (another project, another document or format, closing).
    void stopResident(){
        if(!resident)return;
        if(residentPass){engine=nullptr;pid=0;residentPass=false;}
        resident->abandon();resident.reset();residentBacklog.clear();residentPublish=false;
    }
    // What the engine wrote: pages as they ship, the end of the pass.
    // A key waiting: it first (its edit makes this run stale, its paragraph is what to show; the
    // web supersedes a stale run likewise). The lines wait meanwhile, till the app is idle: the input
    // handled (wx runs a CallAfter before the next message, and a timer's ~15 ms tick is too late).
    // (at most 100 ms behind keys: then the lines, keys or not)
    bool keyWaiting(){
#ifdef __WXMSW__
        MSG m;
        if(!PeekMessageW(&m,nullptr,WM_KEYFIRST,WM_KEYLAST,PM_NOREMOVE|PM_NOYIELD))return false;
        const auto now=std::chrono::steady_clock::now();
        if(!residentDeferred)residentDeferredSince=now;
        else if(now-residentDeferredSince>std::chrono::milliseconds(100))return false;
        residentDeferred=true;residentIdle=true;wxWakeUpIdle();
        trace("key first");
        return true;
#else
        return false;
#endif
    }
    std::deque<std::string> residentBacklog;   // (lines read, not handled yet: a key went first)
    bool residentPublish=false;                // (pages read, not published yet: likewise)
    void pollResident(){
        if(!resident)return;
        for(auto& line:resident->lines())residentBacklog.push_back(std::move(line));
        // (the pages that came together: published and painted once, after them, as the web paints
        // what has come by its next frame; after a key that waits, they wait too)
        bool& publish=residentPublish;
        auto published_=[&]{
            if(!publish)return;
            publish=false;
            try{publishPages(false);}catch(const std::exception&){}   // (again at the end)
        };
        while(!residentBacklog.empty()||publish){
            if(keyWaiting())return;
            if(residentBacklog.empty())break;
            const auto line=std::move(residentBacklog.front());residentBacklog.pop_front();
            std::istringstream in(line);std::string what;in>>what;
            if(what=="done")publish=false;   // (its pages at its end, once)
            else if(what!="page")published_();
            if(what=="page"){
                // ("page <n> <ms> <len> <manifest line>", then after "\n" its display list)
                const auto eol=line.find('\n');
                trace("resident "+line.substr(0,std::min(eol,line.find(' ',line.find(' ',5)+1))));
                {
                    int n=0;double ms=0;size_t len=0;in>>n>>ms>>len;
                    std::string rest;std::getline(in,rest);
                    if(!rest.empty()&&rest[0]==' ')rest.erase(0,1);
                    auto& m=residentManifest;
                    if(n>=1&&!rest.empty()){
                        if(m.lines.size()<size_t(n))m.lines.resize(n);
                        m.lines[n-1]=rest;m.count=n;
                        if(eol!=std::string::npos&&len)m.lists[rest.substr(0,16)]=line.substr(eol+1);
                    }else m.ok=false;   // (an engine that sends no manifest line)
                }
                if(!residentPass||closing||runEntry!=project->entry)continue;
                // (a run a newer edit has made stale: its pages only at its end, unpainted till then)
                if(revision!=runRevision)continue;
                publish=true;
            }else if(what=="para"){
                // ("para <id> <ms> <message>": its line ends as \x1f; desktop-para.h)
                long id=0;double ms=0;in>>id>>ms;
                trace("resident para "+std::to_string(id)+" "+std::to_string(ms));
                std::string text;
                if(in.get()==' '){
                    text="p "+std::to_string(id)+"\n"+std::string(std::istreambuf_iterator<char>(in),{});
                    std::replace(text.begin(),text.end(),'\x1f','\n');
                }
                if(residentPass&&!closing&&runEntry==project->entry)safely([&]{spliceParagraph(id,text);});
            }else if(what=="from"||what=="stale"){
                trace("resident "+line);
                if(what=="from"){
                    // (the pages it keeps: the manifest's first lines, as sent before; the rest go)
                    int ck=0;size_t kept=0;in>>ck>>kept;auto& m=residentManifest;
                    if(m.lines.size()<kept)m.ok=false;
                    m.lines.resize(kept);m.count=kept;
                    std::set<std::string> live;for(const auto& l:m.lines)live.insert(l.substr(0,16));
                    for(const auto& l:pageLines)live.insert(l.substr(0,16));
                    for(auto it=m.lists.begin();it!=m.lists.end();)it=live.count(it->first)?std::next(it):m.lists.erase(it);
                }
            }
            else if(what=="done"&&residentPass){
                trace("resident "+line.substr(0,line.find('\n')));
                int code=0,rerun=0;in>>code>>rerun;
                residentRerun=rerun!=0;
                residentFiles={};residentFiles.pass=++residentDone;
                engine=nullptr;pid=0;residentPass=false;
                finishedPass(code);
                if(!resident)return;
            }else if(what=="files"){
                // (the .aux and .log of the pass that ended last, "files\n<aux>\0<log>": its rerun
                // check now if it was left for them)
                const auto eol=line.find('\n'),zero=line.find('\0',eol);
                if(eol==std::string::npos||zero==std::string::npos)continue;
                residentFiles={true,line.substr(eol+1,zero-eol-1),line.substr(zero+1),residentDone};
                if(residentRecheck==residentDone){
                    residentRecheck=0;
                    if(!engine&&!closing&&revision==runRevision&&runEntry==project->entry&&needsPass(false)){
                        trace("rerun");arrangePages();startPass(false);
                    }
                }
            }
        }
        published_();
        residentDeferred=false;
    }
    // The edited paragraph's lines (TeX broke them; its page is still to come): on the page that
    // shows that paragraph, in place of the lines it shows, at once (the web's texParaPage).
    void spliceParagraph(long id,std::string text){
        if(id!=runRevision||revision!=runRevision)return;
        if(text.empty()){   // (an engine that writes it to a file instead)
            std::ifstream in(project->state/"para",std::ios::binary|std::ios::ate);
            const auto size=in.tellg();if(size<=0)return;
            text.resize(size_t(size));in.seekg(0).read(text.data(),size);
        }
        if(text.rfind("p "+std::to_string(id)+"\n",0)!=0)return;
        const auto root=runEntry.parent_path();
        std::string why,reason="not shown";
        for(size_t n=0;n<pages.size()&&n<pageChanges.size();++n){
            // (a page item's offset in the text TeX typeset: the edits up to this pass's. Paths compared
            // as strings: std::filesystem compares them part by part, ~1 us each)
            std::vector<std::pair<fs::path::string_type,std::pair<int,int>>> changes;
            for(size_t i=pageChanges[n];i<runChangeCount&&i<pendingChanges.size();++i)
                changes.push_back({pendingChanges[i].file.native(),{pendingChanges[i].position,pendingChanges[i].delta}});
            auto live=[&](const Span& span){
                int offset=span.offset;
                for(const auto& [f,change]:changes){
                    if(f!=span.file.native())continue;
                    const auto [at,delta]=change;
                    if(delta>0){if(at<=offset)offset+=delta;}
                    else if(offset>=at){
                        if(offset<at-delta)return -1; // deleted, not the next surviving letter
                        offset+=delta;
                    }
                }
                return offset;
            };
            auto page=::spliceParagraph(pages[n],text,root,live,&why);
            if(!page){if(why!="not on this page")reason=why;continue;}
            pages[n]=std::move(*page);
            if(currentPredictionForPass(n))predicted.reset();
            stopsReady=false;
            // (its positions are this pass's text's now: the edits since, for clicks and the next splice)
            pageChanges[n]=runChangeCount;
            // (its own raster, drawn from the last; and not the page TeX ships next, whatever its line)
            pageKeys[n]+="~"+std::to_string(id);
            if(n<pageLines.size())pageLines[n].clear();
            trace("spliced page "+std::to_string(n+1));
            canvas->Refresh(false);canvas->Update();
            return;
        }
        trace("no splice: "+reason);
    }
    // The engine process ended: "stale" (no checkpoint holds), a crash, or killed.
    void residentExited(wxProcessEvent& e){
        if(!resident||e.GetPid()!=resident->pid())return;   // (one abandoned before)
        resident->running=false;
        // (a last "done" still in the pipe: now, keys or not)
        resident->drained();residentDeferred=true;residentDeferredSince={};pollResident();
        if(!resident)return;
        bool wasPass=residentPass;
        if(residentPass){engine=nullptr;pid=0;residentPass=false;}
        resident.reset();residentBacklog.clear();residentPublish=false;
        trace("resident engine exit "+std::to_string(e.GetExitCode()));
        if(closing){if(!engine&&!exporter&&!preambler)Destroy();return;}
        if(!wasPass)return;
        if(e.GetExitCode()!=3)++residentFailures;
        // The pass again, in a new process (or, after failures, one of its own).
        if(revision==runRevision&&runEntry==project->entry)startPass(false);else if(!dirty)compile();
    }
