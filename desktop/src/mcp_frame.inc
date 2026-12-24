// The local MCP server's tools, as members of Frame (included in its class body
// in main.cpp). They run on the UI thread against the live editor: the open
// buffer with its unsaved typing, the caret and selection, and the typeset pages.
// Edits go through Scintilla like typing, so they show at once, are saved and
// typeset by the usual timers, and undo with Ctrl+Z as one step each.
    mcp::Server agentServer;

    using AgentEdit = std::tuple<int,int,std::string>;   // [from,to) in UTF-8 bytes, replacement
    static std::string agentCap(const std::string& s,size_t n){
        if(s.size()<=n)return mcp::validUtf8(s);
        while(n>0&&(static_cast<unsigned char>(s[n])&0xC0)==0x80)--n;
        return mcp::validUtf8(s.substr(0,n))+"\n[... cut]";
    }
    void startAgent(){
        if(!settings.ReadBool("agent",true)){agentServer.stop();return;}
        std::string error;
        if(!agentServer.start(this,[this](const std::string& name,const json::Object& args){return agentTool(name,args);},error))
            report("Agent connection: "+utf(error));
    }
    wxWindow* agentButton(wxWindow* parent){
        auto b=new Button(parent,"Agent",58,[this]{safely([&]{agentDialog();});});
        b->SetToolTip("Connect an agent (Claude Code, Claude desktop) to GOATeX on this computer");
        return b;
    }
    void agentDialog(){
        wxDialog dialog(this,wxID_ANY,"Connect an agent",wxDefaultPosition,wxDefaultSize,wxDEFAULT_DIALOG_STYLE|wxRESIZE_BORDER);
        auto sizer=new wxBoxSizer(wxVERTICAL);
        auto add=[&](wxWindow* w,int flags=wxEXPAND,int border=4){sizer->Add(w,0,flags|wxLEFT|wxRIGHT|wxTOP,dialog.FromDIP(border==4?12:border));return w;};
        auto intro=new wxStaticText(&dialog,wxID_ANY,
            "Agents such as Claude Code and Claude desktop can then read this project, see what you selected, "
            "and edit it here while you watch. Each edit is one Ctrl+Z step. The connection accepts only programs "
            "on this computer that present the key below; web pages cannot reach it.");
        intro->Wrap(dialog.FromDIP(620));add(intro);
        auto toggle=new wxCheckBox(&dialog,wxID_ANY,"Allow agents on this computer to connect");
        add(toggle);
        auto status=new wxStaticText(&dialog,wxID_ANY,"");add(status);
        auto heading=[&](const wxString& s){auto t=new wxStaticText(&dialog,wxID_ANY,s);t->SetFont(t->GetFont().Bold());add(t);};
        auto native=[](fs::path p){return utf(p.make_preferred().u8string());};
        auto words=[&](const wxString& s){auto t=new wxStaticText(&dialog,wxID_ANY,s);t->Wrap(dialog.FromDIP(620));add(t);};
        // One command per box, each with its own Copy button.
        auto box=[&](int lines){
            auto row=new wxBoxSizer(wxHORIZONTAL);
            auto t=new wxTextCtrl(&dialog,wxID_ANY,"",wxDefaultPosition,wxSize(dialog.FromDIP(560),lines>1?dialog.FromDIP(18*lines+12):-1),
                                  wxTE_READONLY|(lines>1?wxTE_MULTILINE|wxTE_DONTWRAP:0));
            t->SetFont(wxFont(wxFontInfo(9).Family(wxFONTFAMILY_TELETYPE)));
            auto b=new wxButton(&dialog,wxID_ANY,"Copy");
            b->Bind(wxEVT_BUTTON,[t](wxCommandEvent&){
                if(wxTheClipboard->Open()){wxTheClipboard->SetData(new wxTextDataObject(t->GetValue()));wxTheClipboard->Close();}
            });
            row->Add(t,1,wxEXPAND|wxRIGHT,dialog.FromDIP(6));row->Add(b,0,wxALIGN_TOP);
            sizer->Add(row,0,wxEXPAND|wxLEFT|wxRIGHT|wxTOP,dialog.FromDIP(12));
            return t;
        };
        heading("Claude Code");
        words("Run this in a terminal:");
        auto code=box(1);
        words("Or use the stdio bridge, which keeps working when GOATeX has to take another port:");
        auto bridge=box(1);
        heading("Claude desktop");
        words("Add this to "+native(mcp::claudeDesktopConfigFile())+" (merge it with any mcpServers already there), then restart Claude desktop:");
        auto desk=box(8);
        const auto exe=pathOf(wxStandardPaths::Get().GetExecutablePath());
        auto fill=[&,exe]{
            bool on=agentServer.running();
            toggle->SetValue(on);
            status->SetLabel(on?"On at "+utf(agentServer.url())+". The key is kept in "+native(mcp::settingsFile())+".":wxString("Off"));
            code->SetValue(on?utf(mcp::claudeCodeCommand(agentServer.url(),agentServer.token())):wxString("Turn the connection on first."));
            bridge->SetValue(utf(mcp::claudeCodeBridgeCommand(exe)));
            desk->SetValue(utf(mcp::claudeDesktopConfig(exe)));
            dialog.Layout();
        };
        toggle->Bind(wxEVT_CHECKBOX,[&](wxCommandEvent& e){
            settings.Write("agent",e.IsChecked());settings.Flush();startAgent();fill();
        });
        auto buttons=new wxBoxSizer(wxHORIZONTAL);
        auto renew=new wxButton(&dialog,wxID_ANY,"New key");
        renew->SetToolTip("Make a new key. Agents set up with the old one must be set up again.");
        renew->Bind(wxEVT_BUTTON,[&](wxCommandEvent&){
            if(wxMessageBox("Agents set up with the current key will have to be set up again.","New key",wxOK|wxCANCEL,&dialog)!=wxOK)return;
            safely([&]{mcp::installToken(true);startAgent();fill();});
        });
        buttons->Add(renew);buttons->AddStretchSpacer();
        buttons->Add(new wxButton(&dialog,wxID_OK,"Close"));
        sizer->Add(buttons,0,wxEXPAND|wxALL,dialog.FromDIP(12));
        fill();
        dialog.SetSizerAndFit(sizer);dialog.CentreOnParent();dialog.ShowModal();
    }

    // --- helpers -----------------------------------------------------------------------------------
    std::string agentLive(){auto raw=source->GetTextRaw();return std::string(raw.data(),raw.length());}
    bool agentCrlf(){return source->GetEOLMode()==wxSTC_EOL_CRLF;}
    std::string agentName(const fs::path& p) const {return p.generic_u8string();}
    fs::path agentPath(const json::Object& a,const char* key="path"){
        auto value=mcp::stringArg(a,key);
        if(value.empty())throw mcp::Failure(std::string(key)+" is empty");
        std::replace(value.begin(),value.end(),'\\','/');
        auto p=fs::u8path(value).lexically_normal();
        if(p.has_root_name()||p.has_root_directory()){
            p=p.lexically_relative(project->folder);
            if(p.empty())throw mcp::Failure(value+" is outside the project");
        }
        p.make_preferred();
        if(p.empty()||p==".")throw mcp::Failure("path names no file");
        auto first=*p.begin();
        if(first==".."||first==".git")throw mcp::Failure(value+" is outside the project");
        if(!within(project->folder,project->folder/p))throw mcp::Failure(value+" is outside the project");
        return p;
    }
    bool agentKnown(const fs::path& p){return std::find(project->files.begin(),project->files.end(),p)!=project->files.end();}
    std::string agentRead(const fs::path& p){
        if(p==file)return agentLive();
        auto full=project->folder/p;
        if(!fs::is_regular_file(full))throw mcp::Failure("no such file: "+agentName(p));
        if(!isText(p))throw mcp::Failure("not a text file: "+agentName(p));
        return bytes(full);
    }
    void agentCheckVersion(const json::Object& a,const std::string& text){
        if(auto v=mcp::optionalString(a,"base_version");v&&!v->empty()&&*v!=mcp::sha1(text))
            throw mcp::Failure("The file was changed meanwhile (by the user?): read it again and redo the change.");
    }
    void agentRequireFile(){if(file.empty())throw mcp::Failure("No file is open in GOATeX.");}
    // Show p in the editor, as the comment jump does: an edit to another file happens there.
    void agentOpen(const fs::path& p){
        if(p==file)return;
        if(!fs::is_regular_file(project->folder/p))throw mcp::Failure("no such file: "+agentName(p));
        selectFile(p,false);
        if(file!=p)throw mcp::Failure("GOATeX could not open "+agentName(p)+" (an edit to "+agentName(file)+" may not be saved yet).");
    }
    void agentApply(std::vector<AgentEdit> edits){
        if(source->GetReadOnly())throw mcp::Failure("The editor is read-only now.");
        endGesture();hideElement();undoList.reset();generated=false;generatedPosition.reset();preferredX.reset();
        if(picking)closePicker();
        std::sort(edits.begin(),edits.end(),[](const AgentEdit& x,const AgentEdit& y){return std::get<0>(x)>std::get<0>(y);});
        source->BeginUndoAction();
        for(auto& [a,b,t]:edits){
            if(a==b&&t.empty())continue;
            source->SetTargetStart(a);source->SetTargetEnd(b);
            source->ReplaceTarget(wxString::FromUTF8(t.data(),t.size()));
        }
        source->EndUndoAction();
        canvas->Refresh(false);
    }
    std::optional<size_t> agentPageOf(int offset){
        if(!showingDoc()||!valid||pages.empty())return {};
        prepareStops();
        if(stops.empty())return {};
        auto it=std::lower_bound(stops.begin(),stops.end(),offset,[](const Stop& s,int n){return s.offset<n;});
        if(it==stops.end())--it;
        return it->page;
    }
    // Scroll the source and the page to [a,b) and select it, as a comment jump does.
    void agentShow(int a,int b){
        endGesture();hideElement();generated=false;generatedPosition.reset();preferredX.reset();
        selectOnPage(a,b);source->EnsureCaretVisible();
        int first=source->LineFromPosition(a);
        if(first<source->GetFirstVisibleLine()||first>source->GetFirstVisibleLine()+source->LinesOnScreen()-1)
            source->SetFirstVisibleLine(std::max(0,first-source->LinesOnScreen()/3));
        bool onPage=false;
        if(showingDoc()&&valid){
            prepareStops();
            auto it=std::lower_bound(stops.begin(),stops.end(),a,[](const Stop& s,int n){return s.offset<n;});
            if(it!=stops.end()&&(it->offset<=b||a==b)){revealStop(*it);onPage=true;}
        }
        if(view==View::Document&&onPage){
            pageFocus=true;caret=Span{file,a,b-a};inputClip->Show();
            if(IsActive())ime->SetFocus();   // (never pull the window in front of the agent's)
        }else if(view==View::Document&&(!showingDoc()||valid))mode(View::Split);
        canvas->Refresh(false);
    }

    const char* agentView() const {return view==View::Latex?"LaTeX":view==View::Split?"Split":"Document";}

    // --- tools ---------------------------------------------------------------------------------------
    json::Value agentTool(const std::string& name,const json::Object& a){
        if(opening)throw mcp::Failure("GOATeX is opening a project.");
        if(!project)throw mcp::Failure("No project is open in GOATeX.");
        if(name!="build_status")trace("tool "+name);
        if(name=="get_selection")return agentSelection();
        if(name=="replace_selection")return agentReplaceSelection(a);
        if(name=="insert_at_caret")return agentInsert(a);
        if(name=="select")return agentSelect(a);
        if(name=="build_status")return agentBuild();
        if(name=="list_files")return agentFiles();
        if(name=="read_file")return agentReadFile(a);
        if(name=="edit_file")return agentEditFile(a);
        if(name=="write_file")return agentWriteFile(a);
        if(name=="search")return agentSearch(a);
        if(name=="page_image")return agentPageImage(a);
        if(name=="list_comments")return agentComments(a);
        if(name=="add_comment")return agentAddComment(a);
        if(name=="resolve_comment")return agentResolve(a);
        if(name=="git_status")return agentGitStatus();
        if(name=="commit")return agentCommit(a);
        if(name=="push"||name=="pull")return agentSync(name=="push");
        throw mcp::Failure("unknown tool "+name);
    }
    json::Value agentSelection(){
        agentRequireFile();
        auto text=agentLive();
        int a=source->GetSelectionStart(),b=source->GetSelectionEnd(),pos=source->GetCurrentPos();
        auto [pa,pb]=mcp::paragraphAround(text,a,b);
        json::Object r{
            {"file",agentName(file)},
            {"view",agentView()},
            {"made_on",pageFocus?"page":"source"},
            {"caret",mcp::placeJson(text,pos)},
            {"selection",json::Object{{"text",agentCap(text.substr(a,b-a),60000)},{"empty",a==b},
                                      {"start",mcp::placeJson(text,a)},{"end",mcp::placeJson(text,b)}}},
            {"paragraph",json::Object{{"text",agentCap(text.substr(pa,pb-pa),20000)},
                                      {"start_line",mcp::placeOf(text,pa).line},{"end_line",mcp::placeOf(text,pb).line}}},
            {"version",mcp::sha1(text)},
            {"unsaved",dirty},
            {"document",agentName(project->entry)},
        };
        if(auto page=agentPageOf(a))r["page"]=int(*page+1);
        if(pageFocus)r["note"]="The user selected on the typeset page: selection.text is the LaTeX behind what they selected.";
        return mcp::jsonResult(r);
    }
    json::Value agentReplaceSelection(const json::Object& args){
        agentRequireFile();
        auto text=agentLive();
        int a=source->GetSelectionStart(),b=source->GetSelectionEnd();
        agentCheckVersion(args,text);
        if(a==b){
            auto p=mcp::placeOf(text,a);
            throw mcp::Failure("Nothing is selected in GOATeX (the caret is at line "+std::to_string(p.line)+", column "+
                               std::to_string(p.column)+"): use insert_at_caret, or select first.");
        }
        auto current=text.substr(a,b-a);
        if(auto expected=mcp::optionalString(args,"selected_text");expected&&mcp::withEol(*expected,false)!=mcp::withEol(current,false))
            throw mcp::Failure("The selection changed meanwhile. It is now: "+agentCap(current,400)+"\nCall get_selection again.");
        auto t=mcp::withEol(mcp::stringArg(args,"text"),agentCrlf());
        bool onPage=pageFocus;
        agentApply({{a,b,t}});
        int end=a+int(t.size());
        selectOnPage(a,end);
        if(onPage){pageFocus=true;caret=Span{file,a,end-a};}
        source->EnsureCaretVisible();canvas->Refresh(false);
        auto now=agentLive();
        return mcp::jsonResult(json::Object{{"file",agentName(file)},{"start",mcp::placeJson(now,a)},{"end",mcp::placeJson(now,end)},
                                            {"version",mcp::sha1(now)},{"replaced",agentCap(current,2000)}});
    }
    json::Value agentInsert(const json::Object& args){
        agentRequireFile();
        auto text=agentLive();
        agentCheckVersion(args,text);
        int pos=source->GetCurrentPos();
        auto t=mcp::withEol(mcp::stringArg(args,"text"),agentCrlf());
        agentApply({{pos,pos,t}});
        int end=pos+int(t.size());
        source->GotoPos(end);anchor=end;
        if(pageFocus)caret=Span{file,end,0};
        source->EnsureCaretVisible();canvas->Refresh(false);
        auto now=agentLive();
        return mcp::jsonResult(json::Object{{"file",agentName(file)},{"start",mcp::placeJson(now,pos)},{"end",mcp::placeJson(now,end)},
                                            {"version",mcp::sha1(now)}});
    }
    json::Value agentSelect(const json::Object& args){
        if(args.count("path"))agentOpen(agentPath(args));
        agentRequireFile();
        auto text=agentLive();
        int a,b;
        if(auto needle=mcp::optionalString(args,"text")){
            auto wanted=*needle;
            auto at=mcp::occurrences(text,wanted);
            if(at.empty()&&agentCrlf()){wanted=mcp::withEol(*needle,true);at=mcp::occurrences(text,wanted);}
            if(at.empty())throw mcp::Failure("The text does not occur in "+agentName(file)+" (whitespace and line breaks must match).");
            auto n=mcp::intArg(args,"occurrence").value_or(1);
            if(n<1||n>int64_t(at.size()))throw mcp::Failure("occurrence must be 1.."+std::to_string(at.size()));
            a=at[size_t(n-1)];b=a+int(wanted.size());
            auto shown=agentShowResult(text,a,b);shown["occurrences"]=int(at.size());
            agentShow(a,b);return mcp::jsonResult(shown);
        }
        auto line=mcp::intArg(args,"line");
        if(!line)throw mcp::Failure("give text, or line");
        a=mcp::offsetOf(text,int(*line),int(mcp::intArg(args,"column").value_or(0)));
        if(a<0)throw mcp::Failure(agentName(file)+" has only "+std::to_string(mcp::placeOf(text,int(text.size())).line)+" lines");
        b=a;
        if(auto end=mcp::intArg(args,"end_line")){
            if(auto col=mcp::intArg(args,"end_column"))b=mcp::offsetOf(text,int(*end),int(*col));
            else{b=mcp::offsetOf(text,int(*end),0);if(b>=0)b=mcp::lineEnd(text,b);}
            if(b<0)b=int(text.size());
            if(b<a)std::swap(a,b);
        }
        agentShow(a,b);
        return mcp::jsonResult(agentShowResult(text,a,b));
    }
    json::Object agentShowResult(const std::string& text,int a,int b){
        json::Object r{{"file",agentName(file)},{"view",agentView()},
                       {"start",mcp::placeJson(text,a)},{"end",mcp::placeJson(text,b)},{"selected",agentCap(text.substr(a,b-a),2000)}};
        if(auto page=agentPageOf(a))r["page"]=int(*page+1);
        return r;
    }
    json::Value agentBuild(){
        json::Object r;
        if(project->entry.empty()){
            r["state"]="no document";r["up_to_date"]=false;
            r["note"]="The project has no main .tex file (one with \\documentclass).";
            return mcp::jsonResult(r);
        }
        // (a run that is due but not started yet, as while a project opens, counts as typesetting)
        std::string state=dirty?"editing":engine||revision!=runRevision?"typesetting":valid?"up to date":"stale";
        std::string log;   // (none before the first run)
        try{log=bytes(project->state/(project->entry.stem().u8string()+".log"));}catch(const std::exception&){}
        auto parsed=mcp::parseTexLog(log);
        for(auto& e:parsed["errors"].asArray()){   // (TeX names files relative to the document's folder)
            auto& o=e.asObject();
            if(auto f=o.find("file");f!=o.end()&&f->second.isString()&&!f->second.asString().empty())
                f->second=agentName((project->entry.parent_path()/fs::u8path(f->second.asString())).lexically_normal());
        }
        if(state=="stale"&&!parsed["errors"].asArray().empty())state="failed";
        r=parsed;
        r["state"]=state;
        r["up_to_date"]=state=="up to date";
        r["pages"]=int(pages.size());
        r["document"]=agentName(project->entry);
        r["status"]=str(stat->GetLabel());
        if(!saveStat->GetLabel().empty())r["message"]=str(saveStat->GetLabel());
        if(state=="stale")r["note"]="The pages do not show the latest text yet and no TeX run is going on: see message.";
        return mcp::jsonResult(r);
    }
    json::Value agentFiles(){
        json::Array files,mains;
        for(auto& f:project->files)files.push_back(agentName(f));
        for(auto& f:project->documents)mains.push_back(agentName(f));
        return mcp::jsonResult(json::Object{{"project",project->folder.filename().u8string()},
            {"folder",project->folder.u8string()},{"mains",mains},{"document",agentName(project->entry)},
            {"open_file",agentName(file)},{"unsaved",dirty},{"files",files}});
    }
    json::Value agentReadFile(const json::Object& args){
        auto p=agentPath(args);
        auto t=agentRead(p);
        std::vector<std::string> lines;
        for(size_t s=0;;){auto e=t.find('\n',s);lines.push_back(t.substr(s,e==std::string::npos?std::string::npos:e-s));if(e==std::string::npos)break;s=e+1;}
        int n=int(lines.size());
        int a=std::max(1,int(mcp::intArg(args,"start_line").value_or(1)));
        int b=std::min(n,int(mcp::intArg(args,"end_line").value_or(n)));
        std::string part;
        for(int i=a;i<=b;++i){if(i>a)part+='\n';part+=lines[i-1];}
        size_t cap=400000;
        bool cut=part.size()>cap;
        if(cut){
            while(cap>0&&(static_cast<unsigned char>(part[cap])&0xC0)==0x80)--cap;
            part.resize(cap);b=a+int(std::count(part.begin(),part.end(),'\n'));
        }
        auto head=agentName(p)+": lines "+std::to_string(a)+"-"+std::to_string(b)+" of "+std::to_string(n)+"; version "+mcp::sha1(t);
        if(p==file&&dirty)head+=" (as open in the editor, with unsaved typing)";
        if(cut)head+=" (cut off: read on with start_line="+std::to_string(b+1)+")";
        return json::Object{{"content",json::Array{json::Object{{"type","text"},{"text",head}},
                                                   json::Object{{"type","text"},{"text",mcp::validUtf8(part)}}}},{"isError",false}};
    }
    json::Value agentEditFile(const json::Object& args){
        auto p=agentPath(args);
        if(agentName(p).rfind(".goatex/",0)==0)throw mcp::Failure("Use the comment tools for .goatex files.");
        auto t=agentRead(p);
        agentCheckVersion(args,t);
        auto old=mcp::stringArg(args,"old_text"),neu=mcp::stringArg(args,"new_text");
        if(old.empty())throw mcp::Failure("old_text is empty");
        bool crlf=t.find("\r\n")!=std::string::npos;
        if(t.find(old)==std::string::npos)old=mcp::withEol(old,crlf);
        auto at=mcp::occurrences(t,old);
        if(at.empty())throw mcp::Failure("old_text does not occur in the file (read it again: whitespace and line breaks must match)");
        bool all=mcp::boolArg(args,"replace_all");
        if(at.size()>1&&!all)throw mcp::Failure("old_text occurs "+std::to_string(at.size())+" times: give more context, or replace_all");
        agentOpen(p);
        if(agentLive()!=t)throw mcp::Failure("The file was changed meanwhile (by the user?): read it again and redo the change.");
        neu=mcp::withEol(neu,agentCrlf());
        std::vector<AgentEdit> edits;
        for(size_t i=0;i<(all?at.size():1);++i)edits.emplace_back(at[i],at[i]+int(old.size()),neu);
        agentApply(edits);
        return mcp::textResult("replaced "+std::to_string(edits.size())+" occurrence(s) in "+agentName(p)+" (version "+mcp::sha1(agentLive())+")");
    }
    json::Value agentWriteFile(const json::Object& args){
        auto p=agentPath(args);
        auto name=agentName(p);
        if(name.rfind(".goatex/",0)==0)throw mcp::Failure("Use the comment tools for .goatex files.");
        if(!isText(p))throw mcp::Failure("not a text file: "+name);
        auto content=mcp::stringArg(args,"content");
        if(content.size()>32*1024*1024)throw mcp::Failure("content too large");
        auto full=project->folder/p;
        if(fs::exists(full)){
            auto t=agentRead(p);
            agentCheckVersion(args,t);
            agentOpen(p);
            t=agentLive();
            size_t pre=0,maxPre=std::min(t.size(),content.size());
            while(pre<maxPre&&t[pre]==content[pre])++pre;
            while(pre>0&&(static_cast<unsigned char>(t[pre])&0xC0)==0x80)--pre;
            size_t post=0;
            while(post<t.size()-pre&&post<content.size()-pre&&t[t.size()-1-post]==content[content.size()-1-post])++post;
            while(post>0&&(static_cast<unsigned char>(t[t.size()-post])&0xC0)==0x80)--post;
            agentApply({{int(pre),int(t.size()-post),content.substr(pre,content.size()-pre-post)}});
        }else{
            if(mcp::optionalString(args,"base_version"))throw mcp::Failure("no such file: "+name+" (it was removed?)");
            if(!flush())throw mcp::Failure("GOATeX could not save "+agentName(file)+" first.");
            fs::create_directories(full.parent_path());
            put(full,content);put(project->mirror/p,content);
            project->files.push_back(p);std::sort(project->files.begin(),project->files.end());
            if(isTex(p)&&content.find("\\documentclass")!=std::string::npos)project->documents.push_back(p);
            drawFiles();selectFile(p,false);gitTimer.StartOnce(350);
            if(!project->entry.empty())compile();
        }
        return mcp::textResult("saved "+name+" (version "+mcp::sha1(agentRead(p))+")");
    }
    json::Value agentSearch(const json::Object& args){
        std::regex rx;
        try{
            auto flags=std::regex::ECMAScript;
            if(mcp::boolArg(args,"ignore_case"))flags|=std::regex::icase;
            rx=std::regex(mcp::stringArg(args,"pattern"),flags);
        }catch(const std::regex_error& e){throw mcp::Failure(std::string("bad pattern: ")+e.what());}
        std::string out;int found=0;
        auto until=std::chrono::steady_clock::now()+std::chrono::seconds(20);
        for(auto& f:project->files){
            if(!isText(f)||found>=200||std::chrono::steady_clock::now()>until)continue;
            std::string t;
            if(f==file)t=agentLive();
            else{std::error_code ec;auto size=fs::file_size(project->folder/f,ec);if(ec||size>8*1024*1024)continue;t=bytes(project->folder/f);}
            if(t.find('\0')!=std::string::npos)continue;
            int line=0;
            for(size_t s=0;s<=t.size()&&found<200;){
                auto e=t.find('\n',s);auto row=t.substr(s,e==std::string::npos?std::string::npos:e-s);++line;
                if(!row.empty()&&row.back()=='\r')row.pop_back();
                try{
                    if(std::regex_search(row.substr(0,2000),rx)){out+=agentName(f)+":"+std::to_string(line)+": "+agentCap(row,300)+"\n";++found;}
                }catch(const std::regex_error&){throw mcp::Failure("the pattern is too complex for this text");}
                if(e==std::string::npos)break;
                s=e+1;
            }
        }
        if(!out.empty())out.pop_back();
        return mcp::textResult(out.empty()?"no matches":out);
    }
    json::Value agentPageImage(const json::Object& args){
        if(project->entry.empty())throw mcp::Failure("The project has no main .tex file to typeset.");
        if(pages.empty())throw mcp::Failure(engine?"GOATeX is still typesetting the first page: call again with wait.":"There is no typeset page: see build_status.");
        size_t n=0;
        if(auto p=mcp::intArg(args,"page")){
            if(*p<1||*p>int64_t(pages.size()))throw mcp::Failure("page counts from 1; the document has "+std::to_string(pages.size())+" page(s)");
            n=size_t(*p-1);
        }else if(auto at=agentPageOf(source->GetSelectionStart()))n=*at;
        else{int y=canvas->GetViewStart().y;while(n+1<sheets.size()&&sheets[n+1].y<=y)++n;}
        const auto& page=pages.at(n);
        int width=int(std::clamp<int64_t>(mcp::intArg(args,"width").value_or(1100),200,2400));
        double k=width/page.width;
        int height=std::max(1,int(std::ceil(page.height*k)));
        wxBitmap bitmap(width,height,24);
        {
            wxMemoryDC mem(bitmap);
            mem.SetBackground(*wxWHITE_BRUSH);mem.Clear();
            std::unique_ptr<wxGraphicsContext> gc(wxGraphicsContext::Create(mem));
            if(!gc)throw mcp::Failure("could not draw the page");
            gc->Scale(k,k);
            painter->draw(*gc,page,project->mirror);
            int a=source->GetSelectionStart(),b=source->GetSelectionEnd();
            if(a<b){
                gc->SetPen(*wxTRANSPARENT_PEN);gc->SetBrush(wxBrush(wxColour(47,111,235,65)));
                for(auto& i:page.items){
                    if(i.source.file!=file||i.source.offset<a||i.source.offset>=b)continue;
                    auto f=page.fonts.find(i.font);if(f==page.fonts.end())continue;
                    gc->DrawRectangle(i.x,i.y-f->second.size*.8,painter->advance(page,i),f->second.size);
                }
            }
            gc.reset();mem.SelectObject(wxNullBitmap);
        }
        wxMemoryOutputStream out;
        if(!bitmap.ConvertToImage().SaveFile(out,wxBITMAP_TYPE_PNG))throw mcp::Failure("could not encode the page");
        std::string png(out.GetSize(),'\0');out.CopyTo(&png[0],png.size());
        bool current=valid&&!dirty&&!engine;
        return mcp::imageResult(png,"Page "+std::to_string(n+1)+" of "+std::to_string(pages.size())+" of "+agentName(project->entry)+
            ", as GOATeX shows it now"+(current?".":" (still being typeset: it may change)."));
    }
    json::Value agentComments(const json::Object& args){
        auto status=mcp::stringArg(args,"status","open");
        if(status!="open"&&status!="resolved"&&status!="all")throw mcp::Failure("status must be open, resolved or all");
        std::optional<fs::path> only;
        if(args.count("path"))only=agentPath(args);
        auto from=mcp::intArg(args,"start_line"),to=mcp::intArg(args,"end_line");
        std::map<fs::path,std::string> texts;
        json::Array out;
        for(const auto& t:comments.threads()){
            if(status=="open"&&t.resolved)continue;
            if(status=="resolved"&&!t.resolved)continue;
            if(only&&t.file!=*only)continue;
            auto it=texts.find(t.file);
            if(it==texts.end()){std::string s;try{s=agentRead(t.file);}catch(const std::exception&){}it=texts.emplace(t.file,std::move(s)).first;}
            const auto& text=it->second;
            int a=std::clamp(t.from,0,int(text.size())),b=std::clamp(t.to,a,int(text.size()));
            int la=mcp::placeOf(text,a).line,lb=mcp::placeOf(text,b).line;
            if(from&&lb<*from)continue;
            if(to&&la>*to)continue;
            json::Array replies;
            for(const auto& r:t.replies)replies.push_back(json::Object{{"id",r.id},{"user",r.user},{"text",r.text},{"created_at",r.createdAt}});
            out.push_back(json::Object{{"id",t.id},{"path",agentName(t.file)},{"start_line",la},{"end_line",lb},
                {"quote",t.quote},{"current_text",agentCap(text.substr(a,b-a),2000)},{"user",t.user},{"text",t.text},
                {"created_at",t.createdAt},{"resolved",t.resolved},{"replies",replies}});
        }
        return mcp::jsonResult(json::Object{{"comments",out},{"count",int(out.size())}});
    }
    void agentCommentsChanged(){
        saveComments();if(commentCard){commentCard->refresh();markSource();}updateComments();canvas->Refresh(false);
    }
    json::Value agentAddComment(const json::Object& args){
        auto body=mcp::stringArg(args,"text");
        if(body.empty())throw mcp::Failure("text is empty");
        auto user=mcp::stringArg(args,"user");
        if(user.find_first_not_of(" \t")==std::string::npos)user="assistant";
        if(auto parent=mcp::optionalString(args,"parent_id")){
            if(!comments.find(*parent))throw mcp::Failure("no comment thread "+*parent);
            comments.reply(*parent,user,body);
            agentCommentsChanged();
            return mcp::jsonResult(json::Object{{"replied_to",*parent}});
        }
        fs::path p;int a,b;
        if(args.count("path")){
            p=agentPath(args);
            if(p==file&&!flush())throw mcp::Failure("GOATeX could not save "+agentName(file)+" first.");
            auto text=agentRead(p);
            auto line=int(mcp::intArg(args,"start_line").value_or(0));
            if(auto quote=mcp::optionalString(args,"quote")){
                auto at=mcp::occurrences(text,*quote);
                auto q=*quote;
                if(at.empty()){q=mcp::withEol(*quote,true);at=mcp::occurrences(text,q);}
                if(at.empty())throw mcp::Failure("quote does not occur in "+agentName(p));
                auto pick=std::find_if(at.begin(),at.end(),[&](int o){return mcp::placeOf(text,o).line>=line;});
                a=pick==at.end()?at.front():*pick;b=a+int(q.size());
            }else if(line>0){
                a=mcp::offsetOf(text,line);
                if(a<0)throw mcp::Failure(agentName(p)+" has fewer lines");
                int last=mcp::offsetOf(text,int(mcp::intArg(args,"end_line").value_or(line)));
                b=mcp::lineEnd(text,last<0?int(text.size()):last);
            }else throw mcp::Failure("give quote or start_line with path (or no path, for the user's selection)");
            auto anchor=captureComment(p,text,a,b);
            auto id=comments.create(anchor,user,body);
            agentCommentsChanged();
            return mcp::jsonResult(json::Object{{"id",id},{"path",agentName(p)},{"start_line",mcp::placeOf(text,a).line},
                                                {"end_line",mcp::placeOf(text,b).line},{"quote",agentCap(text.substr(a,b-a),2000)}});
        }
        agentRequireFile();
        a=source->GetSelectionStart();b=source->GetSelectionEnd();
        if(a==b)throw mcp::Failure("Nothing is selected in GOATeX: give path with quote or start_line.");
        if(!flush())throw mcp::Failure("GOATeX could not save "+agentName(file)+" first.");
        auto text=agentLive();
        auto id=comments.create(captureComment(file,text,a,b),user,body);
        agentCommentsChanged();
        return mcp::jsonResult(json::Object{{"id",id},{"path",agentName(file)},{"start_line",mcp::placeOf(text,a).line},
                                            {"end_line",mcp::placeOf(text,b).line},{"quote",agentCap(text.substr(a,b-a),2000)}});
    }
    json::Value agentResolve(const json::Object& args){
        auto id=mcp::stringArg(args,"comment_id");
        if(!comments.find(id))throw mcp::Failure("no comment thread "+id);
        bool resolved=mcp::boolArg(args,"resolved",true);
        comments.status(id,resolved,"assistant");
        agentCommentsChanged();
        return mcp::jsonResult(json::Object{{"id",id},{"resolved",resolved}});
    }
    json::Value agentGitStatus(){
        if(!project->history.repository)throw mcp::Failure("The project is not a Git repository.");
        flush();refreshGit();project->history.readChanges(project->folder);drawHistory();
        const auto& h=project->history;
        json::Array changes,commits;
        for(auto& c:h.changes)changes.push_back(json::Object{{"status",c.code},{"path",agentName(c.file)}});
        int unpushed=0;
        for(auto& c:h.commits)if(c.local)++unpushed;
        for(size_t i=0;i<h.commits.size()&&i<15;++i){
            auto& c=h.commits[i];
            commits.push_back(json::Object{{"id",c.shortId},{"subject",c.subject},{"author",c.author},{"age",c.age},{"pushed",!c.local}});
        }
        return mcp::jsonResult(json::Object{{"branch",h.branch},{"remote",h.remote},{"changes",changes},
                                            {"unpushed",unpushed},{"commits",commits}});
    }
    json::Value agentCommit(const json::Object& args){
        if(!project->history.repository)throw mcp::Failure("The project is not a Git repository.");
        auto msg=mcp::stringArg(args,"message");
        if(msg.find_first_not_of(" \t\r\n")==std::string::npos)throw mcp::Failure("message is empty");
        if(!flush())throw mcp::Failure("GOATeX could not save "+agentName(file)+" first.");
        auto add=git(project->folder,{"add","-A","--","."});
        auto result=add.code?add:git(project->folder,{"commit","-m",utf(msg),"--","."});
        refreshGit();
        if(result.code)throw mcp::Failure("git: "+(result.error.empty()?result.output:result.error));
        note(project->history.remote?"Committed locally. Push to publish.":"Committed.");
        return mcp::jsonResult(json::Object{{"committed",true},{"commit",head().substr(0,12)},{"output",agentCap(result.output,4000)}});
    }
    json::Value agentSync(bool send){
        if(!project->history.repository)throw mcp::Failure("The project is not a Git repository.");
        if(!flush())throw mcp::Failure("GOATeX could not save "+agentName(file)+" first.");
        if(!send&&(engine||exporter))throw mcp::Failure("GOATeX is typesetting: try again in a moment.");
        auto r=syncRepository(this,project->folder,send);
        if(!r.code&&!send){auto dir=project->folder;open(dir);}
        note(r.code?utf(r.error):send?"Pushed.":"Pulled.");refreshGit();
        if(r.code)throw mcp::Failure("git: "+(r.error.empty()?r.output:r.error));
        return mcp::jsonResult(json::Object{{send?"pushed":"pulled",true},{"output",agentCap(r.output+r.error,4000)}});
    }
