% goatex.ch: GoaTeX's changes to pdfTeX (applied last, after TeX Live's change files; engine/regen.sh).
% The engine's hooks are still patches to the generated C (jit/build-wasm.sh step gtx); what is here
% are optimizations: the output is the same, to the byte.

% [24.365] Most |get_next| calls take the next token of a token list (a macro's body or argument),
% and in WebAssembly the time went to entering and leaving the whole procedure (its frame, the
% locals of its file-reading part), once per token. |get_token|, |get_x_token| and |pass_text|
% (almost every use of |get_next|), and |macro_call|'s and |scan_toks|'s loops instead of calling
% |get_token|, now do the common token-list cases themselves, as |get_next| does them, and call |get_next| for all
% else: a file, the end of a list, a parameter, an \.{\\outer} or \.{\\noexpand}-marked control
% sequence, an alignment entry's end, encTeX's \.{\\write} conversion.
@x [24.365] l.8913 - get_token: get_next's token-list case inline
@p procedure get_token; {sets |cur_cmd|, |cur_chr|, |cur_tok|}
begin no_new_control_sequence:=false; get_next; no_new_control_sequence:=true;
@^inner loop@>
if cur_cs=0 then cur_tok:=(cur_cmd*@'400)+cur_chr
else cur_tok:=cs_token_flag+cur_cs;
end;
@y
@ |get_next|'s token-list case, for the inner loops (GoaTeX). Exactly what |get_next| would do
when it takes a token from a token list and nothing more: a control sequence below |outer_call|,
or a character other than a parameter; not when an alignment entry ends. Token lists that are
used up are ended first, as |get_next| would end them. The procedure that uses
it declares |fast_t| and |fast_cmd|.
@^inner loop@>

@<Get the next token, the common token-list cases here@>=
while loc=null do end_token_list; {as |get_next| would: |loc=null| implies |state=token_list|}
if (state=token_list)and(not write_noexpanding) then
  begin fast_t:=info(loc);
  if fast_t>=cs_token_flag then
    begin fast_cmd:=eq_type(fast_t-cs_token_flag);
    if (fast_cmd<outer_call)and((fast_cmd<tab_mark)or(fast_cmd>car_ret)or(align_state<>0)) then
      begin loc:=link(loc); cur_cs:=fast_t-cs_token_flag;
      cur_cmd:=fast_cmd; cur_chr:=equiv(cur_cs);
      end
    else get_next;
    end
  else if fast_t>=0 then
    begin fast_cmd:=fast_t div @'400;
    if (fast_cmd<>out_param)and((fast_cmd<>tab_mark)or(align_state<>0)) then
      begin loc:=link(loc); cur_cs:=0;
      cur_cmd:=fast_cmd; cur_chr:=fast_t mod @'400;
      if fast_cmd=left_brace then incr(align_state)
      else if fast_cmd=right_brace then decr(align_state);
      end
    else get_next;
    end
  else get_next;
  end
else get_next

@ @<Get the next token and |cur_tok| via |get_next|@>=
begin no_new_control_sequence:=false; get_next; no_new_control_sequence:=true;
if cur_cs=0 then cur_tok:=(cur_cmd*@'400)+cur_chr
else cur_tok:=cs_token_flag+cur_cs;
end

@ And |get_token|'s whole job so, for |get_token|, |macro_call|'s and |scan_toks|'s inner loops
(GoaTeX). On the token-list fast path |id_lookup| is never called (so |no_new_control_sequence|
need not be toggled) and |fast_t| is already |cur_tok|.

@<Get the next token and |cur_tok|, the common token-list cases here@>=
begin while loc=null do end_token_list;
if (state=token_list)and(not write_noexpanding) then
  begin fast_t:=info(loc);
  if fast_t>=cs_token_flag then
    begin fast_cmd:=eq_type(fast_t-cs_token_flag);
    if (fast_cmd<outer_call)and((fast_cmd<tab_mark)or(fast_cmd>car_ret)or(align_state<>0)) then
      begin loc:=link(loc); cur_cs:=fast_t-cs_token_flag;
      cur_cmd:=fast_cmd; cur_chr:=equiv(cur_cs); cur_tok:=fast_t;
      end
    else @<Get the next token and |cur_tok| via |get_next|@>;
    end
  else if fast_t>=0 then
    begin fast_cmd:=fast_t div @'400;
    if (fast_cmd<>out_param)and((fast_cmd<>tab_mark)or(align_state<>0)) then
      begin loc:=link(loc); cur_cs:=0;
      cur_cmd:=fast_cmd; cur_chr:=fast_t mod @'400; cur_tok:=fast_t;
      if fast_cmd=left_brace then incr(align_state)
      else if fast_cmd=right_brace then decr(align_state);
      end
    else @<Get the next token and |cur_tok| via |get_next|@>;
    end
  else @<Get the next token and |cur_tok| via |get_next|@>;
  end
else @<Get the next token and |cur_tok| via |get_next|@>;
end

@ @p procedure get_token; {sets |cur_cmd|, |cur_chr|, |cur_tok|}
var @!fast_t,@!fast_cmd:halfword; {for the token-list cases}
begin @<Get the next token and |cur_tok|, the common token-list cases here@>;
end;
@z

@x [25.380] l.9195 - get_x_token: get_next's token-list case inline
label restart,done;
begin restart: get_next;
@y
label restart,done;
var @!fast_t,@!fast_cmd:halfword; {for the token-list cases}
begin restart: @<Get the next token, the common token-list cases here@>;
@z

@x [25.389] l.9341 - macro_call: get_token inline
@!match_chr:ASCII_code; {character used in parameter}
@y
@!match_chr:ASCII_code; {character used in parameter}
@!fast_t,@!fast_cmd:halfword; {for the token-list cases}
@z

@x [25.392] l.9403 - macro_call: get_token inline
continue: get_token; {set |cur_tok| to the next token of input}
@y
continue: @<Get the next token and |cur_tok|, the common token-list cases here@>;
@z

@x [25.399] l.9522 - macro_call: get_token inline
loop@+  begin fast_store_new_token(cur_tok); get_token;
@y
loop@+  begin fast_store_new_token(cur_tok);
  @<Get the next token and |cur_tok|, the common token-list cases here@>;
@z

@x [27.473] l.11462 - scan_toks: get_token inline
@!hash_brace:halfword; {possible `\.{\#\{}' token}
@y
@!hash_brace:halfword; {possible `\.{\#\{}' token}
@!fast_t,@!fast_cmd:halfword; {for the token-list cases}
@z

@x [27.477] l.11522 - scan_toks: get_token inline
loop@+  begin if xpand then @<Expand the next part of the input@>
  else get_token;
@y
loop@+  begin if xpand then @<Expand the next part of the input@>
  else @<Get the next token and |cur_tok|, the common token-list cases here@>;
@z

@x [28.494] l.11812 - pass_text: get_next's token-list case inline
@p procedure pass_text;
label done;
var l:integer; {level of $\.{\\if}\ldots\.{\\fi}$ nesting}
@!save_scanner_status:small_number; {|scanner_status| upon entry}
begin save_scanner_status:=scanner_status; scanner_status:=skipping; l:=0;
skip_line:=line;
loop@+  begin get_next;
@y
@p procedure pass_text;
label done;
var l:integer; {level of $\.{\\if}\ldots\.{\\fi}$ nesting}
@!save_scanner_status:small_number; {|scanner_status| upon entry}
@!fast_t,@!fast_cmd:halfword; {for the token-list cases}
begin save_scanner_status:=scanner_status; scanner_status:=skipping; l:=0;
skip_line:=line;
loop@+  begin @<Get the next token, the common token-list cases here@>;
@z
