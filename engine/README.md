# engine/: pdfTeX's C source, for GoaTeX

GoaTeX maintains pdfTeX (based on TeX Live 2026 / pdfTeX 1.40.29) directly in **C** under `engine/c/`,
eliminating the `tie` / `tangle` / `web2c` Pascal-to-C pipeline and regex-based hook patching from
normal builds (`build/build-wasm.sh` and `build/build-prof.sh`).

- `c/`: permanent, hand-maintained C engine source (`pdftex0.c`, `pdftexini.c`, `pdftexd.h`,
  `pdftexcoerce.h`, `pdftex-pool.c`). ABI-compatible with TeX Live's `libpdftex.a`, `pdftexextra.c`,
  `synctex.c`, and stock `pdflatex.fmt`.
  - Compile-time flags in `c/pdftex0.c`:
    - Default (no `-DGTX_*`): stock-compatible `pdftex` with byte-identical PDF output.
    - `-DGTX_SERVE`: enables native preview server & display-list hooks (`gtx_before_shipout`,
      `gtx_after_shipout`, `gtx_os_begin`/`end`, `gtx_dl_*`, `gtx_dl_par`).
    - `-DGTX_WASM`: implies `-DGTX_SERVE`, plus checkpoint/resume hooks (`gtx_big_switch`,
      `gtx_resuming`, `gtx_para_done`).
    - `-DGTX_RESIDENT`: the same main-loop hook (`gtx_big_switch`, `gtx_resuming`) for the Windows
      desktop's resident engine, which keeps checkpoints of its own memory
      (`desktop/tools/desktop-resident.h`; `prepare-engine.py` sets it for Windows).
    - `-DGTX_DISCARD_PDF`: skips dead PDF content-stream formatting, `dividescaled` glyph spacing,
      zlib compression (`writezip`), and `fseek` stream-length patching when `.pdf` is `/dev/null`
      and pages are rendered exclusively from `gtxdl.c` display lists (as in `pdftex-gtx.wasm`).
  - Formats dumped with source positions on (`GTX_SERVE` with `GTX_DL=1`, as for the desktop's
    preamble format) also keep the source-position table, the user files' names and pdfTeX's color
    stacks (`gtx_fmt_dump`/`gtx_fmt_undump`, behind a `GTX_FMT_SP` marker before 69069). Other
    formats, `pdflatex.fmt` included, are dumped and loaded as before.
  - Core C optimizations in `c/pdftex0.c`:
    - Consolidated `static inline` token scanners (`gtx_get_next`, `gtx_get_token`), inline token
      allocator (`gtx_get_avail`), hoisted `dynused` list flush (`gtx_flush_list`), inline
      `gtx_delete_token_ref`, `gtx_eq_destroy`, `gtx_end_token_list`, `gtx_back_input`, inline
      encTeX `gtx_read_buffer` bypass, and inline `gtx_get_auto_kern` / `gtx_effective_char` /
      `gtx_effective_char_info`.
    - Zero-copy 1..4 undelimited-arg selector & 0-arg macro fast paths and tight token-list burst
      copy loops in `macrocall()`.
    - Stack-buffered zero-alloc `\csname ... \endcsname` + `memcmp` hash lookup (`gtx_id_lookup_bytes`
      / `zidlookup`), direct `macrocall()` dispatch bypassing `expand()`'s 5-global save/restore,
      and direct integer-to-token formatting in `thetoks()` / `convtoks()` (`\number`).
    - Small-node LIFO freelists (`sizes 2..9`) in `zgetnode()`/`zfreenode()` (auto-flushed on
      compaction/growth so `.fmt` dumps and `gtx_chunk_hashes` stay exact) and cached `fmemoryword`
      base pointers in `zhpack()`.
- `texlive/`, `goatex.ch`, `regen.sh`: archived upstream WEB + change-file sources from which
  `engine/c/` was originally generated.

pdfTeX's supporting libraries (PDF writing, fonts, images: `texk/web2c/pdftexdir/*.c`, `*.cc`) are
hand-written C/C++ and continue to be compiled from TeX Live's sources as before.
