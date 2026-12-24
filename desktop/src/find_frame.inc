// Frame members. Search the editable Scintilla document so hit positions stay
// in the same UTF-8 byte coordinates as the typesetter and the undo history.
struct Search {
    wxPanel *bar=nullptr,*replaceRow=nullptr;
    wxTextCtrl *query=nullptr,*replacement=nullptr;
    wxStaticText *count=nullptr,*scope=nullptr,*result=nullptr;
    Button *toggle=nullptr,*next=nullptr,*prev=nullptr,*one=nullptr,*all=nullptr;
    Button *matchCase=nullptr,*whole=nullptr;
    bool exact=false,words=false,fromPage=false,replacing=false,justReplaced=false;
    int index=-1,origin=0;
    std::vector<std::pair<int,int>> hits;
} findBar;
wxTimer findTimer{this};
static constexpr int FindShade=10;

void makeFindBar(wxSizer* main){
    auto& f=findBar;
    f.bar=panel(root,card);
    auto stack=new wxBoxSizer(wxVERTICAL);f.bar->SetSizer(stack);
    auto row=new wxBoxSizer(wxHORIZONTAL);
    stack->Add(row,0,wxEXPAND|wxLEFT|wxRIGHT|wxTOP,8);
    auto add=[&](wxWindow* w,int stretch=0){
        row->Add(w,stretch,wxALIGN_CENTER_VERTICAL|wxRIGHT,6);
    };
    auto input=[&](wxWindow* parent,const wxString& name){
        auto t=new wxTextCtrl(parent,wxID_ANY,"",wxDefaultPosition,{100,28},wxTE_PROCESS_ENTER);
        t->SetFont(font(14));t->SetName(name);
        t->SetForegroundColour(ink);t->SetBackgroundColour(paper);
        t->SetMaxSize({430,-1});add(t,2);return t;
    };
    auto button=[&](wxWindow* parent,const wxString& title,int w,auto action){
        auto b=new Button(parent,title,w,[this,action]{safely(action);});
        add(b);return b;
    };
    auto labelCell=[&](wxWindow* parent,const wxString& name){
        auto l=text(parent,name,13,true,ink);l->SetMinSize({62,22});add(l);
    };
    labelCell(f.bar,"Find");
    f.query=input(f.bar,"Find in file");
    f.count=text(f.bar,"",13,false,muted);f.count->SetMinSize({94,22});add(f.count);
    f.prev=button(f.bar,"Previous",78,[this]{stepFind(-1);findBar.query->SetFocus();});
    f.prev->SetToolTip("Previous match (Shift+Enter or Shift+F3)");
    f.next=button(f.bar,"Next",54,[this]{stepFind(1);findBar.query->SetFocus();});
    f.next->SetToolTip("Next match (Enter or F3)");
    f.matchCase=button(f.bar,"Aa",40,[this]{
        findBar.exact=!findBar.exact;findBar.matchCase->on(findBar.exact);scanFind(findBar.origin);findBar.query->SetFocus();
    });
    f.matchCase->SetToolTip("Match case");
    f.whole=button(f.bar,"Whole word",94,[this]{
        findBar.words=!findBar.words;findBar.whole->on(findBar.words);scanFind(findBar.origin);findBar.query->SetFocus();
    });
    f.scope=new wxStaticText(f.bar,wxID_ANY,"",wxDefaultPosition,wxDefaultSize,wxST_ELLIPSIZE_MIDDLE|wxST_NO_AUTORESIZE);
    f.scope->SetFont(font(13));f.scope->SetForegroundColour(muted);f.scope->SetMinSize({0,22});add(f.scope,1);
    f.toggle=button(f.bar,"Replace...",83,[this]{openFind(!findBar.replaceRow->IsShown());});
    f.toggle->SetToolTip("Show or hide replacement options (Ctrl+H)");
    button(f.bar,"Close",55,[this]{closeFind(true);})->SetToolTip("Close (Esc)");
    f.replaceRow=panel(f.bar,card);row=new wxBoxSizer(wxHORIZONTAL);f.replaceRow->SetSizer(row);
    stack->Add(f.replaceRow,0,wxEXPAND|wxLEFT|wxRIGHT|wxTOP,8);
    labelCell(f.replaceRow,"With");
    f.replacement=input(f.replaceRow,"Replace with");
    f.one=button(f.replaceRow,"Replace",78,[this]{replaceFind(false);});
    f.all=button(f.replaceRow,"Replace all",94,[this]{replaceFind(true);});
    f.result=text(f.replaceRow,"",13,false,muted);add(f.result,1);
    stack->AddSpacer(8);
    auto rule=panel(f.bar,line);rule->SetMinSize({-1,1});stack->Add(rule,0,wxEXPAND);
    main->Add(f.bar,0,wxEXPAND);f.bar->Hide();f.replaceRow->Hide();
    f.query->Bind(wxEVT_TEXT,[this](wxCommandEvent&){scanFind(findBar.origin);});
    f.replacement->Bind(wxEVT_TEXT,[this](wxCommandEvent&){
        findBar.justReplaced=false;findBar.result->SetLabel("");
    });
    auto searchKey=[this](wxKeyEvent& e){
        int key=e.GetKeyCode();
        if(key==WXK_ESCAPE){closeFind(true);return;}
        if(e.ControlDown()&&key=='A'){
            if(auto input=wxDynamicCast(wxWindow::FindFocus(),wxTextCtrl)){input->SelectAll();return;}
        }
        if(key==WXK_RETURN||key==WXK_NUMPAD_ENTER){
            if(wxWindow::FindFocus()==findBar.replacement)replaceFind(false);
            else stepFind(e.ShiftDown()?-1:1);
            return;
        }
        if(e.ControlDown()&&key=='Z'&&findBar.justReplaced){
            undoEdit(false);scanFind(source->GetSelectionStart());return;
        }
        e.Skip();
    };
    for(auto field:{f.query,f.replacement}){
        field->Bind(wxEVT_CHAR_HOOK,searchKey);
        field->Bind(wxEVT_KEY_DOWN,searchKey);
    }
    f.bar->Bind(wxEVT_CHAR_HOOK,searchKey);
    Bind(wxEVT_TIMER,[this](wxTimerEvent&){
        if(findBar.bar->IsShown())scanFind(source->GetCurrentPos(),false);
    },findTimer.GetId());
}

void clearFindMarks(){
    findTimer.Stop();
    findBar.hits.clear();findBar.index=-1;
    source->SetIndicatorCurrent(FindShade);
    source->IndicatorClearRange(0,source->GetTextLength());
}
void closeFind(bool focus){
    auto& f=findBar;
    if(!f.bar->IsShown())return;
    clearFindMarks();f.bar->Hide();root->Layout();canvas->Refresh(false);
    if(!focus)return;
    if(pagesShown()&&(f.fromPage||!sourceShown())){
        pageFocus=true;caret=Span{file,source->GetCurrentPos(),0};
        inputClip->Show();ime->SetFocus();
    }else source->SetFocus();
}
void openFind(bool replace,bool resume=false){
    if(starting||!project||file.empty())return;
    endGesture();hideElement();generated=false;generatedPosition.reset();
    auto& f=findBar;
    if(!f.bar->IsShown()){
        f.fromPage=pageFocus||!sourceShown();
        f.origin=source->GetSelectionStart();
        auto value=source->GetSelectedText();
        if((!resume||f.query->IsEmpty())&&!value.empty()&&value.size()<1024&&!value.Contains("\n")&&!value.Contains("\r"))
            f.query->ChangeValue(value);
    }
    f.bar->Show();f.replaceRow->Show(replace);f.toggle->on(replace);
    f.scope->SetLabel(label(file.filename()));f.scope->SetToolTip(label(file));
    root->Layout();f.bar->Layout();
    scanFind(f.index>=0?f.hits[f.index].first:f.origin,!resume);
    f.query->SetFocus();f.query->SelectAll();
}
void showFindHit(bool select){
    auto& f=findBar;
    int count=int(f.hits.size());
    f.count->SetLabel(count?wxString::Format("%d of %d",f.index+1,count):
                      f.query->IsEmpty()?wxString():"No matches");
    for(auto button:{f.prev,f.next,f.one,f.all})button->Enable(count!=0);
    f.scope->SetLabel(label(file.filename()));
    if(!count&&select&&source->GetSelectionStart()!=source->GetSelectionEnd()){
        int pos=std::min(f.origin,source->GetTextLength());
        selectOnPage(pos,pos);
    }
    if(count&&select){
        auto [a,b]=f.hits[f.index];
        selectOnPage(a,b);
        source->EnsureCaretVisible();
        if(pagesShown()){
            if(auto box=placeOf(a,b,false))scrollToBox(*box);
            else f.scope->SetLabel("Source only - "+label(file.filename()));
        }
    }
    f.bar->Layout();canvas->Refresh(false);
}
void scanFind(int origin,bool select=true){
    auto& f=findBar;
    clearFindMarks();f.result->SetLabel("");f.justReplaced=false;
    const auto query=f.query->GetValue();
    if(!query.empty()){
        int length=source->GetTextLength();
        int flags=(f.exact?wxSTC_FIND_MATCHCASE:0)|(f.words?wxSTC_FIND_WHOLEWORD:0);
        for(int p=0;p<length;){
            int end=0;
            int start=source->FindText(p,length,query,flags,&end);
            if(start<0||end<=start)break;
            f.hits.emplace_back(start,end);
            source->IndicatorFillRange(start,end-start);
            p=end;
        }
    }
    auto it=std::lower_bound(f.hits.begin(),f.hits.end(),std::make_pair(origin,0));
    if(!f.hits.empty())f.index=it==f.hits.end()?0:int(it-f.hits.begin());
    showFindHit(select);
}
void stepFind(int direction){
    auto& f=findBar;
    if(!f.bar->IsShown())openFind(false,true);
    if(findTimer.IsRunning())scanFind(source->GetCurrentPos(),false);
    int n=int(f.hits.size());if(!n)return;
    int start=source->GetSelectionStart();
    auto it=std::lower_bound(f.hits.begin(),f.hits.end(),std::make_pair(start,0));
    if(direction>0&&it!=f.hits.end()&&*it==std::make_pair(start,source->GetSelectionEnd()))++it;
    f.index=(int(it-f.hits.begin())+(direction<0?n-1:0))%n;
    showFindHit(true);
}
void replaceFind(bool all){
    auto& f=findBar;
    if(findTimer.IsRunning())scanFind(source->GetSelectionStart(),false);
    if(f.index<0||source->GetReadOnly())return;
    const auto value=f.replacement->GetValue();
    auto [a,b]=f.hits[f.index];
    if(!all&&(a!=source->GetSelectionStart()||b!=source->GetSelectionEnd())){
        showFindHit(true);return;
    }
    // Keep keyboard focus in the bar even if this removes the final match
    // and Windows disables the button that was clicked.
    f.replacement->SetFocus();
    endGesture();undoList.reset();hideElement();
    int count=all?int(f.hits.size()):1;
    f.replacing=true;
    source->BeginUndoAction();
    // Work backwards so replacements containing the query cannot be
    // searched again and earlier UTF-8 offsets stay valid.
    for(int i=all?count-1:f.index;i>=(all?0:f.index);--i){
        auto [start,end]=f.hits[i];
        source->SetTargetStart(start);source->SetTargetEnd(end);source->ReplaceTarget(value);
    }
    source->EndUndoAction();f.replacing=false;
    int next=all?f.hits.front().first:a+int(str(value).size());
    selectOnPage(next,next);f.origin=next;scanFind(next);
    f.result->SetLabel(wxString::Format("Replaced %d",count));
    f.justReplaced=true;f.replaceRow->Layout();
}
