    // ---- The resident preview engine (resident.h), inside Frame ----
    // While it holds, preview passes are commands to one engine process: "run"
    // after an edit (it goes on from a checkpoint before the edit), "full" for a
    // rerun (cross-references, a bibliography). `engine` points at its process
    // while it typesets, as at a one-shot pass's.
    std::unique_ptr<ResidentEngine> resident;
    bool residentPass=false,residentStop=false,residentRerun=false;
    int residentFailures=0;   // (after two crashes: one process per pass again)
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
            resident.reset(ResidentEngine::start(this,ResidentExit,ResidentLine,args,env,key));
            if(!resident)return false;
            trace(std::string("spawn resident engine")+(fastPass?" (preamble format)":""));
        }
        engine=resident->process();pid=resident->pid();residentPass=true;
        passWatch.Start();
        return true;
    }
    // Ends the resident engine (another project, another document or format, closing).
    void stopResident(){
        if(!resident)return;
        if(residentPass){engine=nullptr;pid=0;residentPass=false;}
        resident->abandon();resident.reset();
    }
    // What the engine wrote: pages as they ship, the end of the pass.
    void pollResident(){
        if(!resident)return;
        for(const auto& line:resident->lines()){
            std::istringstream in(line);std::string what;in>>what;
            if(what=="page"){
                trace("resident "+line);
                if(!residentPass||closing||runEntry!=project->entry)continue;
                try{publishPages(false);}catch(const std::exception&){}   // (again at the end)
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
            }else if(what=="from"||what=="stale")trace("resident "+line);
            else if(what=="done"&&residentPass){
                int code=0,rerun=0;in>>code>>rerun;
                residentRerun=rerun!=0;
                engine=nullptr;pid=0;residentPass=false;
                finishedPass(code);
                return;
            }
        }
    }
    // The edited paragraph's lines (TeX broke them; its page is still to come): on the page that
    // shows that paragraph, in place of the lines it shows, at once (the web's texParaPage).
    void spliceParagraph(long id,std::string text){
        if(id!=runRevision)return;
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
                    else if(offset>at)offset=std::max(at,offset+delta);
                }
                return offset;
            };
            auto page=::spliceParagraph(pages[n],text,root,live,&why);
            if(!page){if(why!="not on this page")reason=why;continue;}
            pages[n]=std::move(*page);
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
        resident->drained();pollResident();   // (a last "done" still in the pipe)
        if(!resident)return;
        bool wasPass=residentPass;
        if(residentPass){engine=nullptr;pid=0;residentPass=false;}
        resident.reset();
        trace("resident engine exit "+std::to_string(e.GetExitCode()));
        if(closing){if(!engine&&!exporter&&!preambler)Destroy();return;}
        if(!wasPass)return;
        if(e.GetExitCode()!=3)++residentFailures;
        // The pass again, in a new process (or, after failures, one of its own).
        if(revision==runRevision&&runEntry==project->entry)startPass(false);else if(!dirty)compile();
    }
