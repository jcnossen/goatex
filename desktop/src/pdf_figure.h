#pragma once
#include <wx/dynlib.h>
#include <wx/filename.h>
#include <wx/image.h>
#include <wx/stdpaths.h>
#include <algorithm>
#include <cmath>
#include <filesystem>
#include <fstream>
#include <memory>
#include <vector>

// Only for \includegraphics. TeX pages, source positions and editing continue
// to use the engine's display list. PDFium is loaded on the first PDF image.
class PdfFigures {
    wxDynamicLibrary library;
    template<typename T> T symbol(const char* name){
        return library.IsLoaded()?reinterpret_cast<T>(library.GetSymbol(name)):nullptr;
    }
    void (*destroy)()=nullptr;
    void* (*load)(const void*,size_t,const char*)=nullptr;
    void (*close)(void*)=nullptr;
    void* (*page)(void*,int)=nullptr;
    void (*closePage)(void*)=nullptr;
    float (*width)(void*)=nullptr;
    float (*height)(void*)=nullptr;
    void* (*bitmap)(int,int,int,void*,int)=nullptr;
    void (*release)(void*)=nullptr;
    void (*render)(void*,void*,int,int,int,int,int,int)=nullptr;
    bool ready=false;
public:
    PdfFigures(){
        wxFileName path(wxStandardPaths::Get().GetExecutablePath());
#ifdef __WXMSW__
        path.SetFullName("pdfium.dll");
#else
        path.SetFullName("libpdfium.so");
#endif
        if(!library.Load(path.GetFullPath(),wxDL_VERBATIM|wxDL_QUIET|wxDL_NOW))return;
        auto init=symbol<void(*)()>("FPDF_InitLibrary");
        destroy=symbol<decltype(destroy)>("FPDF_DestroyLibrary");
        load=symbol<decltype(load)>("FPDF_LoadMemDocument64");
        close=symbol<decltype(close)>("FPDF_CloseDocument");
        page=symbol<decltype(page)>("FPDF_LoadPage");
        closePage=symbol<decltype(closePage)>("FPDF_ClosePage");
        width=symbol<decltype(width)>("FPDF_GetPageWidthF");
        height=symbol<decltype(height)>("FPDF_GetPageHeightF");
        bitmap=symbol<decltype(bitmap)>("FPDFBitmap_CreateEx");
        release=symbol<decltype(release)>("FPDFBitmap_Destroy");
        render=symbol<decltype(render)>("FPDF_RenderPageBitmap");
        if(!init||!destroy||!load||!close||!page||!closePage||!width||!height||!bitmap||!release||!render)return;
        init();ready=true;
    }
    ~PdfFigures(){if(ready)destroy();}
    wxImage read(const std::filesystem::path& path,int number){
        if(!ready)return {};
        std::ifstream file(path,std::ios::binary|std::ios::ate);
        auto n=file.tellg();
        if(n<=0||n>256*1024*1024)return {};
        std::vector<char> data(static_cast<size_t>(n));
        if(!file.seekg(0).read(data.data(),n))return {};
        using Handle=std::unique_ptr<void,void(*)(void*)>;
        Handle doc(load(data.data(),data.size(),nullptr),close);
        if(!doc)return {};
        Handle pg(page(doc.get(),std::max(1,number)-1),closePage);
        if(!pg)return {};
        double w=width(pg.get()),h=height(pg.get());
        if(!(w>0&&h>0&&std::isfinite(w)&&std::isfinite(h)))return {};
        double scale=1600./std::max(w,h);
        int cols=std::max(1,int(std::round(w*scale))),rows=std::max(1,int(std::round(h*scale)));
        // PDFium format 3 is BGRx. Paint on white and convert to wxImage RGB.
        std::vector<unsigned char> pixels(size_t(cols)*rows*4,255);
        Handle target(bitmap(cols,rows,3,pixels.data(),cols*4),release);
        if(!target)return {};
        render(target.get(),pg.get(),0,0,cols,rows,0,0);
        wxImage result(cols,rows,false);
        if(!result.IsOk())return {};
        auto out=result.GetData();
        for(size_t j=0;j<pixels.size();j+=4){
            *out++=pixels[j+2];*out++=pixels[j+1];*out++=pixels[j];
        }
        return result;
    }
};
