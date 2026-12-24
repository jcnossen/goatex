// The workers own their inputs. Only the frame timer consumes their results,
// so a closed window never receives a callback from a loader thread.
struct LoadedPaper {
    std::unique_ptr<Project> paper;
    Launch target;
    FormatMemo format;
};
struct LoadedHistory {
    History history;
    decltype(blobs) originals;
    decltype(comparisons) diffs;
};
wxTimer loaderTimer{this};
std::atomic_bool cancelLoad{false};
std::future<LoadedPaper> paperTask;
std::future<LoadedHistory> historyTask;
std::vector<std::future<void>> retired;
fs::path historyFor;

void startLoading(Launch target,bool resolveFile){
    if(paperTask.valid()||closing)return;
    auto task=std::async(std::launch::async,[target=std::move(target),resolveFile,
            app=bin,enginePath=executable("goatex-engine"),cancel=&cancelLoad]() mutable {
        LoadedPaper result;
        if(resolveFile&&fs::is_regular_file(target.folder)){
            target=launchTarget(target.folder);
            if(largeFolder(target.folder)){
                result.target=std::move(target); // ask on the GUI thread before copying
                return result;
            }
        }
        result.target=std::move(target);
        result.paper=std::make_unique<Project>(result.target.folder,cancel);
        auto& p=*result.paper;
        if(std::find(p.documents.begin(),p.documents.end(),result.target.file)!=p.documents.end())
            p.entry=result.target.file;
        if(!p.entry.empty()&&!cancel->load()){
            auto pre=readPreamble(p,p.entry,app,enginePath);
            result.format={p.entry,pre.text,preambleFormat(pre),pre.usable};
        }
        return result;
    });
    paperTask=std::move(task);
    opening=true;
    root->Disable();
    SetTitle("GOATeX - Opening...");
    loaderTimer.Start(25);
}

void startHistory(bool refresh=false){
    if(!project||!project->history.repository||(!refresh&&project->history.loaded)||opening||closing)return;
    if(historyTask.valid()){
        if(!refresh&&(historyFor!=project->state||!editedSources.empty()))gitTimer.StartOnce(500);
        return;
    }
    historyFor=project->state;
    historyTask=std::async(std::launch::async,[folder=project->folder,selected=file,
            files=project->files,cancel=&cancelLoad]{
        LoadedHistory result;
        auto& h=result.history;
        h.read(folder);
        if(!h.repository||h.commits.empty())return result;
        auto rev=h.commits.front().hash;
        std::set<fs::path> paths{selected};
        for(auto& change:h.changes)paths.insert(change.file);
        for(auto& path:paths){
            if(cancel->load())break;
            if(!isTex(path)||!std::binary_search(files.begin(),files.end(),path))continue;
            auto original=git(folder,{"show",utf(rev+":./"+path.generic_u8string())});
            auto& before=result.originals[{rev,path}];
            if(!original.code)before=std::move(original.output);
            std::string work;
            try{work=bytes(folder/path);}catch(const std::exception&){continue;}
            auto& c=result.diffs[path];c.from=rev;
            c.diff.read(folder,path,rev,{},before,work);
        }
        return result;
    });
    loaderTimer.Start(25);
}

void pollLoader(){
    auto ready=[](auto& task){
        return task.valid()&&task.wait_for(std::chrono::seconds(0))==std::future_status::ready;
    };
    retired.erase(std::remove_if(retired.begin(),retired.end(),ready),retired.end());
    if(closing){loaderTimer.Stop();return;}
    if(ready(paperTask)){
        try{
            auto loaded=paperTask.get();
            if(!loaded.paper){
                if(wxMessageBox("The folder "+utf(fs::path(loaded.target.folder).make_preferred().u8string())+
                        " holds many files, and GOATeX copies a project's files to typeset it. Open the folder anyway?",
                        "GOATeX",wxYES_NO|wxNO_DEFAULT|wxICON_QUESTION,this)==wxYES){
                    startLoading(std::move(loaded.target),false);
                    return;
                }
                finishLoading();
            }else{
                trace("project read");
                opening=false;root->Enable();
                activateProject(std::move(loaded));
            }
        }catch(const std::exception& e){
            finishLoading();
            wxMessageBox(utf(e.what()),"Could not open paper",wxOK|wxICON_ERROR,this);
        }
    }
    if(ready(historyTask)){
        auto result=historyTask.get();
        if(project&&project->state==historyFor&&result.history.repository){
            project->history=std::move(result.history);
            blobs=std::move(result.originals);comparisons=std::move(result.diffs);
            comments.setHead(head());drawHistory();compare();updateMenus();
            trace("git read");
        }
    }
    if(!paperTask.valid()&&!historyTask.valid()&&retired.empty())loaderTimer.Stop();
}

void finishLoading(){
    opening=false;root->Enable();
    if(!project&&!starting)showStart(true);
    SetTitle(starting?"GOATeX":"GOATeX - "+label(project->folder.filename()));
}
