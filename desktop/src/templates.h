#pragma once
#include "project.h"
#include <wx/wx.h>
#include <wx/filepicker.h>
#include <fstream>
#include <sstream>

inline fs::path newPaperDialog(wxWindow* parent,const fs::path& templates,const fs::path& destination){
    struct Starter {fs::path folder; wxString note;};
    std::vector<Starter> starters;
    wxArrayString names;
    std::ifstream catalog(templates/"catalog.tsv");
    std::string line;
    while(std::getline(catalog,line)){
        std::istringstream row(line);
        std::string key,title,note;
        if(!std::getline(row,key,'\t')||!std::getline(row,title,'\t')||!std::getline(row,note))continue;
        if(key.empty()||key.find_first_not_of("abcdefghijklmnopqrstuvwxyz0123456789_-")!=key.npos)continue;
        if(!fs::is_regular_file(templates/key/"main.tex"))continue;
        names.Add(wxString::FromUTF8(title));
        starters.push_back({templates/key,wxString::FromUTF8(note)});
    }
    if(starters.empty())throw std::runtime_error("No paper templates found in "+templates.u8string());
    wxDialog dialog(parent,wxID_ANY,"New paper");
    auto layout=new wxBoxSizer(wxVERTICAL);
    auto add=[&](wxWindow* w){layout->Add(w,0,wxEXPAND|wxLEFT|wxRIGHT|wxTOP,dialog.FromDIP(8));};
    auto caption=[&](const wxString& s){add(new wxStaticText(&dialog,wxID_ANY,s));};
    caption("Paper folder name");
    auto name=new wxTextCtrl(&dialog,wxID_ANY,"Untitled paper");add(name);
    caption("Create in");
    auto folder=new wxDirPickerCtrl(&dialog,wxID_ANY,label(destination),"Choose a parent folder",
        wxDefaultPosition,dialog.FromDIP(wxSize(480,-1)),wxDIRP_USE_TEXTCTRL|wxDIRP_DIR_MUST_EXIST);
    add(folder);
    caption("Template");
    auto choice=new wxChoice(&dialog,wxID_ANY,wxDefaultPosition,wxDefaultSize,names);
    choice->SetSelection(0);add(choice);
    auto note=new wxStaticText(&dialog,wxID_ANY,"",wxDefaultPosition,dialog.FromDIP(wxSize(480,50)),wxST_NO_AUTORESIZE);
    add(note);
    auto describe=[&]{note->SetLabel(starters.at(choice->GetSelection()).note);note->Wrap(dialog.FromDIP(468));};
    choice->Bind(wxEVT_CHOICE,[&](wxCommandEvent&){describe();});describe();
    auto error=new wxStaticText(&dialog,wxID_ANY,"",wxDefaultPosition,dialog.FromDIP(wxSize(480,38)),wxST_NO_AUTORESIZE);
    error->SetForegroundColour(wxColour(172,44,40));add(error);
    name->Bind(wxEVT_TEXT,[error](wxCommandEvent& e){error->SetLabel("");e.Skip();});
    folder->Bind(wxEVT_DIRPICKER_CHANGED,[error](wxFileDirPickerEvent& e){error->SetLabel("");e.Skip();});
    layout->Add(dialog.CreateSeparatedButtonSizer(wxOK|wxCANCEL),0,wxEXPAND|wxALL,dialog.FromDIP(8));
    dialog.FindWindow(wxID_OK)->SetLabel("Create paper");
    dialog.SetSizerAndFit(layout);dialog.CentreOnParent();
    name->SelectAll();name->SetFocus();
    fs::path result;
    dialog.Bind(wxEVT_BUTTON,[&](wxCommandEvent&){
        try{
            auto value=name->GetValue().Trim().Trim(false);
            if(value.empty()||value=="."||value==".."||value.find_first_of("\\/:*?\"<>|")!=wxString::npos)
                throw std::runtime_error("Enter a folder name without path separators or reserved characters.");
            auto base=pathOf(folder->GetPath());
            if(!base.is_absolute()||!fs::is_directory(base))throw std::runtime_error("Choose an existing parent folder.");
            auto target=base/pathOf(value);
            const auto& starter=starters.at(choice->GetSelection());
            std::map<fs::path,std::string> contents;
            for(auto& file:fs::directory_iterator(starter.folder)){
                auto ext=file.path().extension();
                if((ext==".tex"||ext==".bib")&&file.is_regular_file()&&!file.is_symlink())
                    contents.emplace(file.path().filename(),bytes(file.path()));
            }
            if(!contents.count("main.tex"))throw std::runtime_error("This starter is missing main.tex.");
            if(!fs::create_directory(target))throw std::runtime_error("This folder already exists. Choose a different paper name.");
            for(const auto& [file,data]:contents)put(target/file,data);
            result=target;dialog.EndModal(wxID_OK);
        }catch(const std::exception& e){error->SetLabel(wxString::FromUTF8(e.what()));error->Wrap(dialog.FromDIP(468));}
    },wxID_OK);
    return dialog.ShowModal()==wxID_OK?result:fs::path{};
}
