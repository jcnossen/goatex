# servehooks.py <pdftex0.c> <out.c>: the engine's hooks in web2c's generated C, as both the native
# preview server (build-prof.sh serve) and the WebAssembly engine (build-wasm.sh gtx) have them:
# ship_out's (gtx_before_shipout, gtx_after_shipout), the object-stream flushes (gtx_os_begin/end),
# the display lists' (gtxdl.c) at the output routines, and the paragraph parameters at post_line_break.
import sys
s = open(sys.argv[1]).read()
a = s.index('zshipout ( halfword p ) \n{')
b = s.index('else dvishipout ( p ) ;', a) + len('else dvishipout ( p ) ;')
s = s[:b] + '\n  { extern void gtx_after_shipout(void); gtx_after_shipout(); }' + s[b:]
c = s.index('fixpdfoutput () ;', a) + len('fixpdfoutput () ;')
s = s[:c] + '\n  { extern void gtx_before_shipout(halfword); gtx_before_shipout(p); }' + s[c:]
# object-stream flushes inside write_png are not image streams (gtxzipcache.c)
d = s.index('pdfoswriteobjstream ( void ) \n{')
s = s[:d] + 'real_' + s[d:]
s += ('\nvoid pdfoswriteobjstream ( void ) { extern void gtx_os_begin(void), gtx_os_end(void);'
      ' gtx_os_begin(); real_pdfoswriteobjstream(); gtx_os_end(); }\n')
s = s.replace('#include "pdftexd.h"', '#include "pdftexd.h"\nvoid real_pdfoswriteobjstream(void);', 1)
# display lists (gtxdl.c): hooks at the start of the output routines
for sig, call in [('zpdfprintchar ( internalfontnumber f , integer c ) \n{\n  pdfprintchar_regmem ', 'gtx_dl_char(f, c);'),
                  ('zpdfsetrule ( scaled x , scaled y , scaled w , scaled h ) \n{\n  pdfsetrule_regmem ', 'gtx_dl_rule(x, y, w, h);'),
                  ('zliteral ( strnumber s , integer literalmode , boolean warn ) \n{\n  literal_regmem ', 'gtx_dl_literal(s, literalmode);'),
                  ('zoutimage ( halfword p ) \n{\n  outimage_regmem \n  integer image, groupref  ;\n  integer imgw, imgh  ;', 'gtx_dl_image(p);')]:
    assert s.count(sig) == 1, sig
    s = s.replace(sig, sig + '\n  ' + call)
# the paragraph parameters in force when a paragraph is broken (the output routine changes some)
sig = 'zpostlinebreak ( boolean d ) \n{\n  /* 30 31 */ postlinebreak_regmem \n  halfword q, r, s  ;'
assert s.count(sig) == 1, 'post_line_break moved'
s = s.replace(sig, sig + '\n  { extern void gtx_dl_par(void); gtx_dl_par(); }')
# the TeX-level character of a virtual font, before do_vf_packet expands it (pdf_hlist_out)
h = s.index('\npdfhlistout ( void )')
sig = 'if ( pdffonttype [f ]== 1 ) \n\t  dovfpacket ( f , c ) ;'
k = s.index(sig, h)
assert k - h < 8000, 'pdf_hlist_out char output moved'
s = s[:k] + 'gtx_dl_tchar(f, c);\n\t  ' + s[k:]
s = s.replace('#include "pdftexd.h"', '#include "pdftexd.h"\nvoid gtx_dl_char(int, int), gtx_dl_tchar(int, int), gtx_dl_rule(int, int, int, int), gtx_dl_literal(int, int), gtx_dl_image(int);', 1)
open(sys.argv[2], 'w').write(s)
