#pragma once
// The resident preview engine (Windows; desktop/tools/desktop-resident.h). One
// engine process typesets pass after pass: after an edit it goes on from the
// latest checkpoint the edit leaves as it was (a page before it) instead of
// from the start, so the edited page of a long paper ships in tens of
// milliseconds. The app talks to it over stdin and stdout:
//   run / full / stop / quit       commands
//   @gtx from <checkpoint> <pages> the pages it kept (the manifest's first lines)
//   @gtx page <n> <ms> <len> <manifest line>  a page shipped; its display list
//                                  follows (lines() gives it after the line's "\n")
//   @gtx done <code> <rerun> <ms>  the pass ended (-1: stopped); rerun 1: an
//                                  .aux-like file it read changed (send "full")
//   @gtx stale <file> <at> <read>  no checkpoint holds: it exits, start another
#include <wx/process.h>
#include <functional>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

class ResidentEngine {
public:
    // The engine started for `key` (what it typesets: entry, format, folders).
    // Its END_PROCESS event goes to `owner` with `exitId`; a wxEVT_THREAD event
    // with `lineId` whenever it wrote a line. Null if it did not start.
    // atDone: what to give after each "done" line, as a line "files\n<what it gives>", got on the
    // reader's thread (the files the pass wrote, read there and not on the UI thread: ~2-15 ms when
    // new on Windows) after the done line went.
    static ResidentEngine* start(wxEvtHandler* owner, int exitId, int lineId, const std::vector<wxString>& args,
                                 wxExecuteEnv& env, const std::string& key,
                                 std::function<std::string()> atDone = {});
    ~ResidentEngine();
    const std::string key;
    wxProcess* process() const { return proc; }
    long pid() const { return id; }
    bool running=true;     // until its END_PROCESS event
    bool send(const char* command);
    // The "@gtx" lines it wrote since the last call (without "@gtx ").
    std::vector<std::string> lines();
    // After its END_PROCESS event: wait for the reader to have read all it wrote.
    void drained();
    // Ends the process without waiting for its event (the object goes on its
    // own): for a project that closes, a new engine, or the app quitting.
    void abandon();
private:
    ResidentEngine(const std::string& k):key(k){}
    wxProcess* proc=nullptr;
    long id=0;
    // stdout is read by a thread of its own: a line reaches the app as soon as it
    // is written, not at the next timer tick (which Windows delivers last).
    std::thread reader;
    std::mutex lock;
    std::vector<std::string> pending;
};
// GOATEX_RESIDENT=0 turns it off (one process per pass, as before).
bool residentWanted();
