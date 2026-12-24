#pragma once
#include "git_graph.h"
#include <wx/wx.h>
#include <wx/dcbuffer.h>
#include <wx/graphics.h>
#include <wx/vlbox.h>
#include <functional>
#include <memory>
#include <vector>

namespace ui {
inline bool dark=false;
inline wxColour paper("#fafafa"), card("#ffffff"), ink("#1d1d1f"), muted("#6e6e73"),
    line("#e3e3e8"), accent("#2f6feb"), select("#e6eeff"), desk("#e9e9ee");
inline wxFont font(int px,bool bold=false,bool mono=false) {
    wxFont f(wxFontInfo(10).Family(mono?wxFONTFAMILY_TELETYPE:wxFONTFAMILY_SWISS)
             .FaceName(mono?"Consolas":"Segoe UI").Bold(bold));
    f.SetPixelSize({0,px});return f;
}
inline wxStaticText* text(wxWindow* p,const wxString& s,int px=13,bool bold=false,wxColour color=ink) {
    auto t=new wxStaticText(p,wxID_ANY,s,wxDefaultPosition,wxDefaultSize,0);
    t->SetFont(font(px,bold)); t->SetForegroundColour(color);return t;
}
inline wxPanel* panel(wxWindow* p,const wxColour& c) {
    auto w=new wxPanel(p,wxID_ANY);w->SetBackgroundColour(c);return w;
}
inline void rule(wxWindow* p,wxSizer* s,bool vertical=false) {
    auto r=panel(p,line);r->SetMinSize(vertical?wxSize(1,-1):wxSize(-1,1));s->Add(r,0,wxEXPAND);
}
class CommitEntry : public wxTextCtrl {
    bool showingHint=false;
public:
    explicit CommitEntry(wxWindow* p):wxTextCtrl(p,wxID_ANY,"",wxDefaultPosition,wxDefaultSize,
            wxTE_MULTILINE|wxTE_NO_VSCROLL|wxBORDER_NONE) {
        SetBackgroundColour(card);SetFont(font(13));SetName("Commit message");reset();
        Bind(wxEVT_SET_FOCUS,[this](wxFocusEvent& e){
            if(showingHint){showingHint=false;ChangeValue("");SetForegroundColour(ink);}e.Skip();});
        Bind(wxEVT_KILL_FOCUS,[this](wxFocusEvent& e){if(IsEmpty())hint();e.Skip();});
        Bind(wxEVT_TEXT,[this](wxCommandEvent& e){
            if(showingHint && GetValue()!="Commit message"){showingHint=false;SetForegroundColour(ink);}e.Skip();});
    }
    void hint(){showingHint=true;SetForegroundColour(muted);ChangeValue("Commit message");}
    void reset(){if(!HasFocus())hint();else{showingHint=false;ChangeValue("");SetForegroundColour(ink);}}
    wxString content() const{return showingHint?wxString():GetValue();}
};
class EntryBox : public wxPanel {
public:
    CommitEntry* input;
    EntryBox(wxWindow* p):wxPanel(p,wxID_ANY,wxDefaultPosition,{-1,64},wxBORDER_NONE) {
        SetBackgroundColour(paper);SetBackgroundStyle(wxBG_STYLE_PAINT);SetMinSize({-1,64});
        input=new CommitEntry(this);
        auto locate=[this]{auto s=GetClientSize();input->SetSize(9,7,std::max(1,s.x-18),std::max(1,s.y-14));};
        Bind(wxEVT_SIZE,[locate](wxSizeEvent& e){locate();e.Skip();});locate();
        Bind(wxEVT_LEFT_DOWN,[this](wxMouseEvent&){input->SetFocus();});
        Bind(wxEVT_PAINT,[this](wxPaintEvent&){wxAutoBufferedPaintDC dc(this);dc.SetBackground(wxBrush(paper));dc.Clear();
            dc.SetBrush(wxBrush(card));dc.SetPen(wxPen(line));auto s=GetClientSize();dc.DrawRoundedRectangle(0,0,s.x,s.y,7);});
    }
};
class Button:public wxControl {
    bool toggle=false,hover=false,primary=false;
    int icon=0;
    std::function<void()> action;
    void paint(wxPaintEvent&) {
        wxAutoBufferedPaintDC dc(this);
        dc.SetBackground(wxBrush(GetParent()->GetBackgroundColour()));dc.Clear();
        wxSize s=GetClientSize();
        std::unique_ptr<wxGraphicsContext> gc(wxGraphicsContext::Create(dc));if(!gc)return;
        auto fg=!IsEnabled()?wxColour("#a1a1a6"):toggle?accent:primary?card:ink;
        auto bg=toggle?select:primary&&IsEnabled()?ink:hover?wxColour(dark?"#373b42":"#f0f0f4"):card;
        gc->SetBrush(wxBrush(bg));gc->SetPen(wxPen(toggle?accent:icon&&!hover?card:line));
        gc->DrawRoundedRectangle(.5,.5,s.x-1.,s.y-1.,7);
        if(icon) {
            double x=s.x/2.-12,y=7; gc->SetBrush(*wxTRANSPARENT_BRUSH);gc->SetPen(wxPen(fg,1.5));
            if(icon==1) {
                gc->DrawRoundedRectangle(x+4,y,17,25,1.5);
                for(int n=0;n<4;++n)gc->StrokeLine(x+7,y+6+4*n,x+(n==3?14:18),y+6+4*n);
            } else if(icon==4){
                // LaTeX source: a sheet with </> on it.
                gc->DrawRoundedRectangle(x+2,y,21,25,1.5);
                wxPoint2DDouble open[]={{x+9,y+8},{x+6,y+12.5},{x+9,y+17}},close[]={{x+16,y+8},{x+19,y+12.5},{x+16,y+17}};
                gc->StrokeLines(3,open);gc->StrokeLines(3,close);
                gc->StrokeLine(x+14,y+7,x+11,y+18);
            } else if(icon==3){
                wxPoint2DDouble folder[]={{x-1,y+5},{x+8,y+5},{x+11,y+9},{x+24,y+9},{x+24,y+24},{x-1,y+24},{x-1,y+5}};
                gc->StrokeLines(7,folder);
                gc->StrokeLine(x,y+12,x+24,y+12);
            } else {
                gc->DrawRoundedRectangle(x-1,y+1,26,23,2);
                gc->StrokeLine(x+12,y+1,x+12,y+24);
                gc->StrokeLine(x+2,y+7,x+5,y+10);gc->StrokeLine(x+5,y+10,x+2,y+13);
                for(int n=0;n<3;++n)gc->StrokeLine(x+15,y+7+n*4,x+22,y+7+n*4);
            }
        }
        gc.reset(); dc.SetFont(GetFont()); dc.SetTextForeground(fg); dc.SetBackgroundMode(wxTRANSPARENT);
        auto extent=dc.GetTextExtent(GetLabel());int w=extent.x,h=extent.y;
        dc.DrawText(GetLabel(),(s.x-w)/2,icon?s.y-h-4:(s.y-h)/2);

    }
public:
    Button(wxWindow* p,wxString name,int width,std::function<void()> fn,int viewIcon=0,bool dark=false):
        wxControl(p,wxID_ANY,wxDefaultPosition,{width,viewIcon?58:28},wxBORDER_NONE),primary(dark),icon(viewIcon),action(std::move(fn)){
        SetFont(font(13,primary));SetName(name);SetLabel(name);SetMinSize({width,viewIcon?58:28});SetBackgroundStyle(wxBG_STYLE_PAINT);
        SetCursor(wxCursor(wxCURSOR_HAND));
        Bind(wxEVT_PAINT,&Button::paint,this);
        Bind(wxEVT_ENTER_WINDOW,[this](wxMouseEvent&){hover=true;Refresh();});
        Bind(wxEVT_LEAVE_WINDOW,[this](wxMouseEvent&){hover=false;Refresh();});
        Bind(wxEVT_LEFT_UP,[this](wxMouseEvent&){if(IsEnabled())action();});
        Bind(wxEVT_CHAR_HOOK,[this](wxKeyEvent& e){if(e.GetKeyCode()==WXK_RETURN||e.GetKeyCode()==WXK_SPACE)action();else e.Skip();});
    }
    void on(bool b){toggle=b;Refresh();}
};
struct Row {
    wxString title,sub;bool heading=false,bold=false,disabled=false,dot=false;
    // A folder in the files tree: its depth, whether it is open, and whether it holds the open file.
    int depth=0;bool folder=false,open=false,current=false;
    GraphRow graph;
    wxString branches;
};
class List:public wxVListBox {
    bool gitList;
    std::function<void(int,bool)> pick;
    int dragging=-1,drop=-1;
    int textLeft()const{return 20+std::min(74,14*(lanes-1));}
    int endpoint(bool end)const{
        if(dragging==int(end)&&drop>=0)return drop;
        return end?to:from;
    }
    wxRect badge(const wxRect& r,int row,bool end)const{
        if(row!=endpoint(end))return {};
        int left=r.x+textLeft();
        if(end&&row==endpoint(false))left+=47;
        return {left,r.y+23,end?29:43,19};
    }
    int handleAt(wxPoint p)const{
        int i=VirtualHitTest(p.y);
        if(i==wxNOT_FOUND)return -1;
        auto r=GetItemRect(i);
        for(int end:{0,1})if(badge(r,i,end).Contains(p))return end;
        return -1;
    }
    void cancelDrag(){
        if(dragging<0)return;
        dragging=drop=-1;
        if(HasCapture())ReleaseMouse();
        SetCursor(wxNullCursor);Refresh();
    }
    wxColour background(int n)const{
        if(!gitList)return selected==n?select:paper;
        if(n==endpoint(false))return select;
        if(n==endpoint(true))return wxColour(dark?"#17443f":"#d9f4ed");
        return rows[n].bold?wxColour(dark?"#222f43":"#eff4fc"):paper;
    }
    static wxColour laneColour(int lane){
        static const wxColour light[]={"#2866ce","#078473","#9951bf","#bf5a20","#bc4167","#587925"};
        static const wxColour night[]={"#80b3ff","#50d6be","#cf9cff","#ffad78","#ff91b3","#b2d880"};
        return (dark?night:light)[lane%6];
    }
    int drawGraph(wxDC& dc,const wxRect& r,const Row& row,const wxColour& bg)const{
        const auto& g=row.graph;
        const double pitch=std::min(14.,74./std::max(1,lanes-1));
        auto x=[&](int lane){return r.x+9+pitch*lane;};
        const double top=r.y,bottom=r.y+r.height,mid=top+16,cx=x(g.lane);
        std::unique_ptr<wxGraphicsContext> gc(wxGraphicsContext::CreateFromUnknownDC(dc));
        if(gc){
            auto edge=[&](int lane,double y1,double y2,double end){
                gc->SetPen(wxPen(laneColour(lane),2));
                if(x(lane)==end){gc->StrokeLine(end,y1,end,y2);return;}
                auto path=gc->CreatePath();
                path.MoveToPoint(x(lane),y1);
                path.AddCurveToPoint(x(lane),(y1+y2)/2,end,(y1+y2)/2,end,y2);
                gc->StrokePath(path);
            };
            for(int i:g.through)edge(i,top,bottom,x(i));
            for(int i:g.incoming)edge(i,top,mid,cx);
            for(int i:g.outgoing)edge(i,bottom,mid,cx);
            auto colour=laneColour(g.lane);
            gc->SetPen(wxPen(colour,2));
            gc->SetBrush(wxBrush(row.dot?colour:bg));
            gc->DrawEllipse(cx-4,mid-4,8,8);
        }
        return r.x+textLeft();
    }
    void OnDrawItem(wxDC& dc,const wxRect& r,size_t n) const override {
        const auto& row=rows[n];
        auto x=r.x+(gitList?4:8)+row.depth*14,y=r.y+(row.heading?9:4);
        dc.SetTextForeground(row.heading||row.disabled||gitList?muted:row.folder&&row.current&&!row.open?accent:ink);
        dc.SetFont(font(row.heading?12:13,row.heading||(!gitList&&(row.bold||(row.folder&&row.current&&!row.open))),!gitList&&!row.heading));
        if(row.folder){
            // A disclosure triangle: pointing right when closed, down when open.
            dc.SetPen(*wxTRANSPARENT_PEN);dc.SetBrush(wxBrush(muted));
            int cx=x+4,cy=y+9;
            wxPoint closed[]={{cx-2,cy-4},{cx+3,cy},{cx-2,cy+4}},opened[]={{cx-4,cy-2},{cx+4,cy-2},{cx,cy+3}};
            dc.DrawPolygon(3,row.open?opened:closed);
            x+=14;
            if(!row.sub.empty()){
                dc.SetFont(font(11));dc.SetTextForeground(muted);
                auto w=dc.GetTextExtent(row.sub).x;dc.DrawText(row.sub,r.GetRight()-w-8,y+2);
                dc.SetFont(font(13,row.current&&!row.open,true));
                dc.SetTextForeground(row.current&&!row.open?accent:ink);
                dc.DrawText(wxControl::Ellipsize(row.title,dc,wxELLIPSIZE_END,std::max(5,r.GetRight()-x-w-14)),x,y);
                return;
            }
        }
        int left=x;
        if(row.graph.lane>=0){
            left=x=drawGraph(dc,r,row,background(int(n)));
            if(!row.branches.empty()){
                dc.SetFont(font(12,true));
                dc.SetTextForeground(laneColour(row.graph.lane));
                auto name=wxControl::Ellipsize(row.branches,dc,wxELLIPSIZE_END,std::max(5,(r.GetRight()-x)/2));
                dc.DrawText(name,x,y+1);
                x+=dc.GetTextExtent(name).x+7;
            }
            dc.SetFont(font(13,row.bold||int(n)==drop));dc.SetTextForeground(ink);
        }
        dc.DrawText(wxControl::Ellipsize(row.title,dc,wxELLIPSIZE_END,std::max(5,r.GetRight()-x-4)),x,y);
        if(gitList) {
            const int ruleStart=left;
            for(bool end:{false,true}){
                auto box=badge(r,int(n),end);
                if(box.IsEmpty())continue;
                dc.SetPen(*wxTRANSPARENT_PEN);dc.SetBrush(wxBrush(endpointColor(end)));
                dc.DrawRoundedRectangle(box,4);
                dc.SetTextForeground(dark?paper:*wxWHITE);dc.SetFont(font(12,true));
                dc.DrawLabel(end?"To":"From",box,wxALIGN_CENTER);
                left=box.GetRight()+7;
            }
            dc.SetFont(font(12));dc.SetTextForeground(muted);dc.DrawText(wxControl::Ellipsize(row.sub,dc,wxELLIPSIZE_END,std::max(5,r.GetRight()-left-4)),left,y+19);
            dc.SetPen(wxPen(line));dc.DrawLine(ruleStart,r.GetBottom(),r.GetRight(),r.GetBottom());
        }
    }
    wxCoord OnMeasureItem(size_t n) const override{return gitList?50:rows[n].heading?31:27;}
    void OnDrawBackground(wxDC& dc,const wxRect& r,size_t n)const override{
        dc.SetPen(*wxTRANSPARENT_PEN);dc.SetBrush(wxBrush(background(int(n))));
        if(gitList)dc.DrawRectangle(r);else dc.DrawRoundedRectangle(r,5);
    }
public:
    std::vector<Row> rows;
    static wxColour endpointColor(bool end){
        return end?wxColour(dark?"#62d9c2":"#087566"):wxColour(dark?"#90bbff":"#245ec7");
    }
    std::function<void(int,bool)> moveEndpoint;
    int selected=-1,from=-1,to=-1,lanes=0;
    List(wxWindow* p,bool commits,std::function<void(int,bool)> cb):wxVListBox(p,wxID_ANY,wxDefaultPosition,wxDefaultSize,wxBORDER_NONE),
        gitList(commits),pick(std::move(cb)){
        SetBackgroundColour(paper);SetName(commits?"Commits":"Project files");
        if(gitList)Bind(wxEVT_MOTION,[this](wxMouseEvent& e){
            if(dragging>=0){
                int i=GetClientRect().Contains(e.GetPosition())?VirtualHitTest(e.GetY()):-1;
                if(i!=drop){drop=i;Refresh();}
                return;
            }
            int i=VirtualHitTest(e.GetY());
            wxString tip;
            int handle=handleAt(e.GetPosition());
            SetCursor(handle>=0?wxCursor(wxCURSOR_SIZENS):wxNullCursor);
            if(handle>=0)tip=handle?"Drag to change the end commit":"Drag to change the start commit";
            else if(i!=wxNOT_FOUND&&rows[i].graph.lane>=0){
                const auto& row=rows[i];
                if(!row.branches.empty())tip=row.branches+"\n";
                tip+=row.title+"\n"+row.sub+(row.dot?" · Local":" · Pushed");
            }
            if(tip!=GetToolTipText())SetToolTip(tip);
            e.Skip();
        });
        Bind(wxEVT_LEFT_DOWN,[this](wxMouseEvent& e){
            int i=VirtualHitTest(e.GetY());
            if(i==wxNOT_FOUND||rows[i].heading||rows[i].disabled)return;
            SetFocus();
            if(gitList&&moveEndpoint&&(dragging=handleAt(e.GetPosition()))>=0){
                SetToolTip("");CaptureMouse();return;
            }
            pick(i,e.ShiftDown());
        });
        if(gitList){
            Bind(wxEVT_LEFT_UP,[this](wxMouseEvent& e){
                if(dragging<0)return;
                bool end=dragging==1;
                int i=GetClientRect().Contains(e.GetPosition())?VirtualHitTest(e.GetY()):-1;
                cancelDrag();
                if(i>=0&&i!=(end?to:from))moveEndpoint(i,end);
            });
            Bind(wxEVT_MOUSE_CAPTURE_LOST,[this](wxMouseCaptureLostEvent&){cancelDrag();});
            Bind(wxEVT_CHAR_HOOK,[this](wxKeyEvent& e){
                if(dragging>=0&&e.GetKeyCode()==WXK_ESCAPE)cancelDrag();else e.Skip();
            });
        }
        Bind(wxEVT_KEY_DOWN,[this](wxKeyEvent& e){
            int dir=e.GetKeyCode()==WXK_DOWN?1:e.GetKeyCode()==WXK_UP?-1:0;
            if(!dir){e.Skip();return;}
            for(int i=selected+dir;i>=0&&i<int(rows.size());i+=dir)
                if(!rows[i].heading&&!rows[i].disabled){pick(i,e.ShiftDown());ScrollToRow(i);break;}
        });
    }
    void update(std::vector<Row> data,int sel){cancelDrag();rows=std::move(data);selected=sel;SetItemCount(rows.size());Refresh();}
};
}
