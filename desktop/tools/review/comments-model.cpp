// Link with src/comments.cpp, src/project.cpp, wxWidgets core/base and Boost headers.
// Run with one argument naming a new disposable directory.
#include "comments.h"
#include <boost/json.hpp>
#include <iostream>
#include <stdexcept>

namespace json=boost::json;
using std::string;
static void check(bool ok,const char* what) {
    if (!ok) throw std::runtime_error(what);
}
template<class Test> void mustFail(Test fn) {
    try {fn();} catch (const std::exception&) {return;}
    throw std::runtime_error("An unsafe save unexpectedly succeeded");
}
int main(int argc,char** argv) {
    if (argc!=2) return 2;
    auto root=fs::absolute(fs::u8path(argv[1]));
    check(fs::create_directory(root),"Use a fresh empty directory");
    auto file=root/"main.tex",metadata=root/".goatex/comments.json";
    string text=u8"\xef\xbb\xbfIntro 😊\r\nCafé 炎 target phrase, also target phrase.\r\nLast line.";
    int pos=int(text.find("target phrase"));
    put(file,text);
    Comments local;
    local.open(root,"head-1");
    local.reanchor("main.tex",text);
    local.save();
    check(!fs::exists(root/".goatex"),"Opening the paper created metadata");
    auto caret=captureComment("main.tex",text,pos+2,pos+2);
    check(caret.quote=="target" && caret.from==pos,"Caret word expansion");
    auto anchor=captureComment("main.tex",text,pos+13,pos);
    check(anchor.from==pos && anchor.webFrom==16 && anchor.webTo==29,"UTF-16 or byte range");
    check(anchor.startLine==2 && anchor.startCol==7 && anchor.endCol==20,"Line and column");
    check(anchor.prefix==u8"Intro 😊\nCafé 炎 " && anchor.quote=="target phrase","Normalized context");
    auto id=local.create(anchor," Alice "," Review this ");
    local.reply(id,"Bob","Important");
    local.save();
    auto first=bytes(metadata);
    auto doc=json::parse(first);
    auto& list=doc.at("comments").as_array();
    check(doc.at("version")==1 && doc.at("commit")=="head-1" && list.size()==2,"Document schema");
    check(list[0].at("parent_id").is_null() && list[1].at("parent_id").as_string()==id &&
          list[0].at("from")==16 && list[0].at("to")==29 && list[0].at("user")=="Alice","Root and reply schema");
    check(list[0].at("commit")=="head-1" && list[0].at("status")=="open","Root metadata");
    Comments other;
    other.open(root,"head-1");
    check(other.openCount()==1 && other.find(id)->from==pos && other.find(id)->replies.size()==1,"Reopen");
    string prefix="% line 1\r\n% line 2\r\n% line 3\r\n";
    string shifted=text.substr(0,3)+prefix+text.substr(3);
    check(local.edit("main.tex",shifted,3,0,int(prefix.size())) && local.find(id)->startLine==5,"Insert three lines");
    check(local.sync("main.tex",text) && local.find(id)->from==pos && local.find(id)->startLine==2,"Undo");
    auto edge=anchor;
    mapComment(edge,text.substr(0,pos)+"X"+text.substr(pos),pos,0,1);
    check(edge.from==pos+1 && edge.to==pos+14 && edge.quote==anchor.quote,"Left boundary association");
    edge=anchor;
    mapComment(edge,text.substr(0,pos+13)+"Y"+text.substr(pos+13),pos+13,0,1);
    check(edge.from==pos && edge.to==pos+13 && edge.quote==anchor.quote,"Right boundary association");
    edge=anchor;
    mapComment(edge,text.substr(0,pos)+u8"🦆"+text.substr(pos+13),pos,13,4);
    check(edge.from==pos && edge.to==pos+4 && edge.webTo==18 && edge.quote==u8"🦆","Replace selection");
    edge=anchor;
    mapComment(edge,text.substr(0,pos)+text.substr(pos+13),pos,13,0);
    check(edge.from==edge.to && edge.quote=="target phrase","Delete preserves quote");
    local.status(id,true);
    local.setHead("head-2");
    other.reply(id,"Other","Incoming");
    other.save();
    local.save();
    check(local.find(id)->resolved && local.find(id)->replies.size()==2,"Concurrent reply and status");
    check(other.refresh() && other.openCount()==0,"External refresh");
    auto saved=json::parse(bytes(metadata));
    check(saved.at("commit")=="head-2" && saved.at("comments").as_array()[0].at("commit")=="head-1","Commit update");
    json::object extra{{"flag",true},{"n",17},{"sub",json::array{nullptr,"v"}}};
    saved.at("comments").as_array()[0].as_object()["extra"]=extra;
    saved.as_object()["project"]=false;
    put(metadata,json::serialize(saved));
    local.status(id,false);
    local.save();
    auto merged=json::parse(bytes(metadata));
    check(merged.at("project")==false && merged.at("comments").as_array()[0].at("extra").as_object()==extra,
          "Unknown JSON fields or their types changed");
    auto disk=bytes(metadata);
    string moved=text.substr(0,3)+"target phrase\n"+string(60,'_')+text.substr(3);
    put(file,moved);
    Comments reopened;
    reopened.open(root,"head-2");
    check(reopened.find(id)->from==pos+74 && !reopened.dirty(),"Context preferred over closer dupe");
    reopened.save();
    check(disk==bytes(metadata),"Reanchor on open rewrote JSON");
    reopened.remove(reopened.find(id)->replies[0].id);
    reopened.save();
    check(reopened.find(id)->replies.size()==1,"Delete single reply");
    local.refresh();
    local.remove(id);
    reopened.reply(id,"Other","Racing reply");
    reopened.save();
    auto incoming=bytes(metadata);
    mustFail([&]{local.save();});
    check(bytes(metadata)==incoming && local.dirty(),"Lost outside edit");
    reopened.remove(id);
    reopened.save();
    check(json::parse(bytes(metadata)).at("comments").as_array().empty(),"Delete root and replies");
    reopened.create(anchor,"Author","New thread");
    put(metadata,"{bad-json");
    mustFail([&]{reopened.save();});
    check(bytes(metadata)=="{bad-json","Overwrote malformed file");
    mustFail([&]{other.open(root,"");});
#ifndef _WIN32
    auto links=root/"links";
    fs::create_directory(links);
    fs::create_directory_symlink(root/".goatex",links/".goatex");
    mustFail([&]{other.open(links,"");});
#endif
    std::cout<<"PASS comment storage, Unicode, context, mapping, undo, external merge and overwrite protection\n";
}
