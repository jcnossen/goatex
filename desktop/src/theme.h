#pragma once
#include "widgets.h"
#include <wx/settings.h>
#include <wx/scrolwin.h>
#include <wx/vlbox.h>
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

#ifdef __WXMSW__
inline COLORREF ref(const wxColour& c){return RGB(c.Red(),c.Green(),c.Blue());}
inline void fill(HDC dc,const RECT& r,const wxColour& c){
    auto brush=CreateSolidBrush(ref(c));FillRect(dc,&r,brush);DeleteObject(brush);
}
// Popup menus and scrollbars in the app's theme. uxtheme's ordinals (undocumented, stable since
// Windows 10 1903, as Notepad++ and Explorer's own windows use them): 135 SetPreferredAppMode
// (2 dark, 3 light), 136 FlushMenuThemes; SetWindowTheme "DarkMode_Explorer" for scrollbars.
inline HMODULE uxtheme(){static auto library=LoadLibraryExW(L"uxtheme.dll",nullptr,LOAD_LIBRARY_SEARCH_SYSTEM32);return library;}
inline void menuTheme(){
    using Mode=int (WINAPI*)(int);using Flush=void (WINAPI*)();
    static auto mode=uxtheme()?reinterpret_cast<Mode>(GetProcAddress(uxtheme(),MAKEINTRESOURCEA(135))):nullptr;
    static auto flush=uxtheme()?reinterpret_cast<Flush>(GetProcAddress(uxtheme(),MAKEINTRESOURCEA(136))):nullptr;
    if(mode&&flush){mode(dark?2:3);flush();}
}
inline void scrollbarTheme(wxWindow* w){
    using Set=HRESULT (WINAPI*)(HWND,LPCWSTR,LPCWSTR);
    static auto set=uxtheme()?reinterpret_cast<Set>(GetProcAddress(uxtheme(),"SetWindowTheme")):nullptr;
    if(set)set((HWND)w->GetHandle(),dark?L"DarkMode_Explorer":L"Explorer",nullptr);
}
// The menu bar, which Windows always draws light: in the dark theme the frame draws it on
// WM_UAHDRAWMENU (the bar) and WM_UAHDRAWMENUITEM (each item), and the line under it after
// WM_NCPAINT and WM_NCACTIVATE. menuBar() handles a message (true: result is the answer).
struct UahMenu{HMENU menu;HDC dc;DWORD flags;};
struct UahDrawMenuItem{DRAWITEMSTRUCT dis;UahMenu um;int position;DWORD metrics[8];DWORD popup[5];};
inline bool menuBar(HWND hwnd,UINT message,LPARAM lParam,LRESULT& result){
    if(!dark||!GetMenu(hwnd))return false;
    if(message==0x0091){  // WM_UAHDRAWMENU
        MENUBARINFO bar{};bar.cbSize=sizeof(bar);RECT window;
        if(!GetMenuBarInfo(hwnd,OBJID_MENU,0,&bar)||!GetWindowRect(hwnd,&window))return false;
        OffsetRect(&bar.rcBar,-window.left,-window.top);
        fill(reinterpret_cast<UahMenu*>(lParam)->dc,bar.rcBar,paper);
        result=0;return true;
    }
    if(message==0x0092){  // WM_UAHDRAWMENUITEM
        auto item=reinterpret_cast<UahDrawMenuItem*>(lParam);
        wchar_t text[256]={};
        MENUITEMINFOW info{};info.cbSize=sizeof(info);info.fMask=MIIM_STRING;info.dwTypeData=text;info.cch=255;
        GetMenuItemInfoW(item->um.menu,item->position,TRUE,&info);
        UINT state=item->dis.itemState;
        bool open=state&(ODS_HOTLIGHT|ODS_SELECTED),off=state&(ODS_GRAYED|ODS_DISABLED);
        fill(item->um.dc,item->dis.rcItem,open?wxColour("#373b42"):paper);
        SetBkMode(item->um.dc,TRANSPARENT);
        SetTextColor(item->um.dc,ref(off||(state&ODS_INACTIVE)?muted:ink));
        DrawTextW(item->um.dc,text,-1,&item->dis.rcItem,
                  DT_CENTER|DT_SINGLELINE|DT_VCENTER|(state&ODS_NOACCEL?DT_HIDEPREFIX:0));
        result=0;return true;
    }
    return false;
}
inline void menuBarLine(HWND hwnd,UINT message){
    if(!dark||!GetMenu(hwnd)||(message!=WM_NCPAINT&&message!=WM_NCACTIVATE))return;
    RECT client,window;
    GetClientRect(hwnd,&client);MapWindowPoints(hwnd,nullptr,reinterpret_cast<POINT*>(&client),2);
    GetWindowRect(hwnd,&window);OffsetRect(&client,-window.left,-window.top);
    RECT below=client;below.bottom=client.top;below.top=client.top-1;
    HDC dc=GetWindowDC(hwnd);fill(dc,below,paper);ReleaseDC(hwnd,dc);
}
#endif

inline void titleBar(wxWindow* window){
#ifdef __WXMSW__
    using SetAttribute=HRESULT (WINAPI*)(HWND,DWORD,LPCVOID,DWORD);
    static auto library=LoadLibraryExW(L"dwmapi.dll",nullptr,LOAD_LIBRARY_SEARCH_SYSTEM32);
    static auto set=library?reinterpret_cast<SetAttribute>(GetProcAddress(library,"DwmSetWindowAttribute")):nullptr;
    BOOL enabled=dark;
    if(set && FAILED(set((HWND)window->GetHandle(),20,&enabled,sizeof(enabled))))
        set((HWND)window->GetHandle(),19,&enabled,sizeof(enabled));
    menuTheme();
    if(GetMenu((HWND)window->GetHandle()))DrawMenuBar((HWND)window->GetHandle());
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
#ifdef __WXMSW__
        if(dynamic_cast<wxScrolledWindow*>(w)||dynamic_cast<wxVListBox*>(w))scrollbarTheme(w);
#endif
        for(auto child:w->GetChildren())self(self,child);
    };
    visit(visit,root);
    titleBar(root);
    root->Refresh();
}
}
