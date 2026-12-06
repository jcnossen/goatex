#pragma once
#include "widgets.h"
#include <wx/settings.h>
#include <array>

namespace ui {
inline bool systemDark(){
#ifdef __WXMSW__
    DWORD light=1, size=sizeof(light);
    if(RegGetValueW(HKEY_CURRENT_USER,L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize",
                     L"AppsUseLightTheme",RRF_RT_REG_DWORD,nullptr,&light,&size)==ERROR_SUCCESS)
        return !light;
#endif
    return wxSystemSettings::GetAppearance().IsDark();
}

inline void titleBar(wxWindow* window){
#ifdef __WXMSW__
    using SetAttribute=HRESULT (WINAPI*)(HWND,DWORD,LPCVOID,DWORD);
    static auto library=LoadLibraryExW(L"dwmapi.dll",nullptr,LOAD_LIBRARY_SEARCH_SYSTEM32);
    static auto set=library?reinterpret_cast<SetAttribute>(GetProcAddress(library,"DwmSetWindowAttribute")):nullptr;
    BOOL enabled=dark;
    if(set && FAILED(set((HWND)window->GetHandle(),20,&enabled,sizeof(enabled))))
        set((HWND)window->GetHandle(),19,&enabled,sizeof(enabled));
#else
    (void)window;
#endif
}

inline void themeWindow(wxWindow* root,bool next){
    std::array<wxColour*,8> slots={&paper,&card,&ink,&muted,&line,&accent,&select,&desk};
    std::array<wxColour,8> previous;
    const char* lightColors[]={"#fafafa","#ffffff","#1d1d1f","#6e6e73","#e3e3e8","#2f6feb","#e6eeff","#e9e9ee"};
    const char* darkColors[]={"#1d2025","#272b32","#e9ecf1","#abb3c0","#3b414b","#8db8ff","#263e62","#121418"};
    for(size_t i=0;i<slots.size();++i){
        previous[i]=*slots[i];
        *slots[i]=wxColour(next?darkColors[i]:lightColors[i]);
    }
    dark=next;
    auto color=[&](const wxColour& original,const wxColour& fallback){
        for(size_t i=0;i<slots.size();++i)if(original==previous[i])return *slots[i];
        return fallback;
    };
    auto visit=[&](auto& self,wxWindow* w)->void{
        if(w!=root&&w->IsTopLevel())return;
        bool entry=dynamic_cast<wxTextCtrl*>(w)||dynamic_cast<wxListBox*>(w);
        if(!dynamic_cast<wxChoice*>(w)){
            w->SetForegroundColour(color(w->GetForegroundColour(),ink));
            if(dynamic_cast<wxStaticText*>(w)&&w->GetParent())
                w->SetBackgroundColour(w->GetParent()->GetBackgroundColour());
            else w->SetBackgroundColour(color(w->GetBackgroundColour(),entry?card:paper));
        }
        for(auto child:w->GetChildren())self(self,child);
    };
    visit(visit,root);
    titleBar(root);
    root->Refresh();
}
}
