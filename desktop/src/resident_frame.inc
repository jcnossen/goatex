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
            const char* command=previewPass.reruns?"full":"run";
            if(!resident->send(command)){stopResident();return startResident(args,env,state);}
            trace(std::string("resident ")+command);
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
