#include "elements.h"
#include <algorithm>
#include <cctype>
#include <set>
#include <regex>

namespace {
int groupEnd(const std::string& s,int i,char open,char close){
    if(i>=int(s.size()) || s[i]!=open)return i;
    int depth=0;
    for(int j=i;j<int(s.size());++j){
        if(s[j]=='\\'){++j;continue;}
        if(s[j]==open)++depth;
        else if(s[j]==close && --depth==0)return j+1;
    }
    return i;
}
}

std::vector<Element> findElements(const std::string& s,BodyBounds* bounds){
    static const std::set<std::string> environments={"equation","equation*","align","align*","alignat","alignat*",
        "flalign","flalign*","gather","gather*","multline","multline*","displaymath","math","eqnarray","eqnarray*"};
    static const std::set<std::string> literals={"verbatim","verbatim*","Verbatim","Verbatim*","alltt","alltt*","lstlisting","lstlisting*","minted","minted*","comment"};
    static const std::set<std::string> fields={"ref","cref","Cref","eqref","autoref","pageref","nameref"};
    std::vector<Element> result;
    std::string closing;
    int begin=0,body=0,depth=0,n=int(s.size());
    int bodyStart=-1,bodyEnd=-1;
    for(int i=0;i<n;){
        if(s[i]=='%'){
            auto nl=s.find('\n',i);i=nl==s.npos?n:int(nl)+1;continue;
        }
        if(!closing.empty()&&s[i]=='\n'&&closing.rfind("\\end{",0)!=0){
            int j=i+1;while(j<n&&(s[j]==' '||s[j]=='\t'||s[j]=='\r'))++j;
            if(j<n&&s[j]=='\n'){result.push_back({begin,body,i,i,false});closing.clear();i=j+1;continue;}
        }
        if(!closing.empty()&&s[i]=='{'){++depth;++i;continue;}
        if(!closing.empty()&&s[i]=='}'){depth=std::max(0,depth-1);++i;continue;}
        if(!closing.empty() && !depth && s.compare(i,closing.size(),closing)==0){
            int end=i+int(closing.size());
            result.push_back({begin,body,i,end});closing.clear();i=end;continue;
        }
        int start=i++;
        std::string delimiter;
        if(s[start]=='$'){
            if(i<n && s[i]=='$')++i;
            delimiter=s.substr(start,i-start);
        }else if(s[start]=='\\' && i<n){
            if(!std::isalpha(static_cast<unsigned char>(s[i]))){
                char symbol=s[i++];
                if(symbol=='(')delimiter="\\)";
                if(symbol=='[')delimiter="\\]";
            }else{
                while(i<n && (std::isalpha(static_cast<unsigned char>(s[i]))||s[i]=='@'))++i;
                auto name=s.substr(start+1,i-start-1);
                if(i<n && s[i]=='*')++i;
                if(name=="verb" && i<n && !std::isspace(static_cast<unsigned char>(s[i]))){
                    auto end=s.find(s[i],i+1),nl=s.find('\n',i);
                    i=int(std::min({end==s.npos?s.size():end+1,nl,s.size()}));continue;
                }
                if(name=="begin"||name=="end"){
                    int brace=i;while(brace<n&&std::isspace(static_cast<unsigned char>(s[brace])))++brace;
                    int end=groupEnd(s,brace,'{','}');
                    if(end>brace){
                        auto env=s.substr(brace+1,end-brace-2);i=end;
                        if(env=="document"){
                            if(name=="begin"&&bodyStart<0)bodyStart=end;
                            if(name=="end"&&bodyStart>=0&&bodyEnd<0)bodyEnd=start;
                        }
                        if(name=="end")continue;
                        if(literals.count(env)){
                            auto tag="\\end{"+env+"}";auto stop=s.find(tag,end);
                            i=stop==s.npos?n:int(stop+tag.size());continue;
                        }
                        if(environments.count(env)){delimiter="\\end{"+env+"}";i=end;}
                    }
                }else if(closing.empty() && (fields.count(name)||name.rfind("cite",0)==0)){
                    int end=i;
                    while(end<n && s[end]=='['){
                        int next=groupEnd(s,end,'[',']');if(next==end)break;end=next;
                    }
                    int arg=groupEnd(s,end,'{','}');
                    if(arg>end){result.push_back({start,start,arg,arg});i=arg;}
                }else if(closing.empty() && (name=="LaTeX"||name=="TeX"||name=="LaTeXe")){
                    if(s.compare(i,2,"{}")==0)i+=2;
                    result.push_back({start,start,i,i});
                }
            }
        }
        if(closing.empty() && !delimiter.empty()){begin=start;body=i;depth=0;closing=delimiter;}
    }
    if(!closing.empty())result.push_back({begin,body,n,n,false});
    if(bounds){
        if(bodyStart<0)bodyStart=0;
        else{
            if(bodyStart<n&&s[bodyStart]=='\r')++bodyStart;
            if(bodyStart<n&&s[bodyStart]=='\n')++bodyStart;
        }
        if(bodyEnd<0)bodyEnd=n;
        else while(bodyEnd>bodyStart&&(s[bodyEnd-1]=='\n'||s[bodyEnd-1]=='\r'))--bodyEnd;
        *bounds={bodyStart,std::max(bodyStart,bodyEnd)};
    }
    return result;
}

const Element* elementAt(const std::vector<Element>& ranges,int offset){
    auto it=std::upper_bound(ranges.begin(),ranges.end(),offset,[](int p,const Element& e){return p<e.start;});
    if(it==ranges.begin())return nullptr;
    --it;
    return offset<it->end?&*it:nullptr;
}

std::map<int,int> encodedLetters(const std::string& text){
    // A TeX accent, its braces and the accented glyph form one printed letter.
    static const std::regex letter(
        R"(\\(?:ss|ae|AE|oe|OE|aa|AA|o|O|l|L|i|j|textbackslash|textasciicircum|textasciitilde|textbar|textless|textgreater|textbraceleft|textbraceright|textunderscore)(?![A-Za-z@])(?:\{\}|[ \t](?=[A-Za-z\x80-\xFF]))?)"
        R"(|\\(?:['"^\x60~]|[uvHc](?=[{ \t])|[rkdb](?=\{))[ \t]*(?:\{[ \t]*(?:\\['"^\x60~][ \t]*)?(?:[A-Za-z]|\\[ij](?:\{\})?)[ \t]*\}|[A-Za-z]|\\[ij](?![A-Za-z@])(?:\{\}|[ \t](?=[A-Za-z\x80-\xFF]))?))");
    std::map<int,int> result;
    for(std::sregex_iterator it(text.begin(),text.end(),letter),end;it!=end;++it){
        int start=int(it->position()),escape=start;
        while(escape>0&&text[escape-1]=='\\')--escape;
        if((start-escape)%2==0)result.emplace(start,start+int(it->length()));
    }
    // pdfTeX may report only the first byte of a UTF-8 input character.
    // Its trailing bytes cannot be independent caret or deletion stops.
    for(size_t i=0;i<text.size();++i){
        if(static_cast<unsigned char>(text[i])<0xc0)continue;
        size_t start=i;
        while(i+1<text.size()&&(text[i+1]&0xc0)==0x80)++i;
        if(i>start)result.emplace(int(start),int(i+1));
    }
    return result;
}
void normalizeLetter(const std::map<int,int>& letters,int& offset,int& length){
    auto it=letters.upper_bound(offset);
    if(it==letters.begin())return;
    --it;
    if(offset>=it->second)return;
    offset=it->first;length=it->second-offset;
}
