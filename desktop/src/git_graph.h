#pragma once
#include <algorithm>
#include <string>
#include <vector>

namespace ui {
struct GraphRow {
    int lane=-1;
    std::vector<int> incoming,through,outgoing;
};

// Walk the log from children to parents. Each active lane waits for one
// specific parent, so several lines can meet at the same commit, even if
// their children are many rows apart.
class GitGraph {
    std::vector<std::string> pending;
    int freeLane(){
        auto it=std::find(pending.begin(),pending.end(),"");
        if(it!=pending.end())return int(it-pending.begin());
        pending.emplace_back();
        return int(pending.size())-1;
    }
public:
    GraphRow add(const std::string& hash,const std::vector<std::string>& parents){
        GraphRow row;
        for(int i=0;i<int(pending.size());++i){
            if(pending[i]==hash){
                row.incoming.push_back(i);
                pending[i].clear();
            }else if(!pending[i].empty())row.through.push_back(i);
        }
        row.lane=row.incoming.empty()?freeLane():row.incoming.front();
        for(const auto& parent:parents){
            int lane=row.outgoing.empty()?row.lane:freeLane();
            pending[lane]=parent;
            row.outgoing.push_back(lane);
        }
        return row;
    }
    int width() const{return int(pending.size());}
};
}
