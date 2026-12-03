// JavaScript side of gtxwasm.c (emscripten --js-library): pages, checkpoints, pauses, files.
// The host's callbacks may pause TeX by throwing 'unwind' (emscripten's own "stop here, the runtime
// stays"): TeX goes on later with Module._gtx_resume(0) (memory untouched) or from a snapshot with
// _gtx_resume(1).
addToLibrary({
  // a page has shipped: its display list is in the file system (gtxdl.c)
  gtx_js_page: (n) => { if (Module.gtxPage) Module.gtxPage(n); },
  // the run is over (exit code)
  gtx_js_done: (code) => { if (Module.gtxDone) Module.gtxDone(code); },
  // a checkpoint at TeX's main loop: the host takes its snapshot (and may pause)
  gtx_js_checkpoint: (pages) => { if (Module.gtxCheckpoint) Module.gtxCheckpoint(pages); },
  // the edited paragraph's lines, as soon as TeX broke them (gtxwasm.c gtx_para_done)
  gtx_js_para__deps: ['$UTF8ToString'],
  gtx_js_para: (p, n) => { if (Module.gtxPara) Module.gtxPara(UTF8ToString(p, n)); },
  // now and then at the main loop: the host may pause (to let messages in)
  gtx_js_yield: () => { if (Module.gtxYield) Module.gtxYield(); },
  // the file system's generation: counts the files and directories created, removed or renamed
  // (not the engine's own display lists in /gtx): gtxwasm.c's cache of kpathsea's answers holds
  // while it stays the same
  gtx_js_fsgen__deps: ['$FS'],
  gtx_js_fsgen: () => {
    if (!FS.gtxGen) {
      FS.gtxGen = 1;
      const own = (node) => { for (let n = node; n && n.parent !== n; n = n.parent) if (n.name === 'gtx' && n.parent && n.parent.parent === n.parent) return true; return false; };
      const cn = FS.createNode, dn = FS.destroyNode, rn = FS.rename;
      FS.createNode = function (parent, ...a) { if (!own(parent)) FS.gtxGen++; return cn.call(this, parent, ...a); };
      FS.destroyNode = function (node) { if (!own(node.parent)) FS.gtxGen++; return dn.call(this, node); };
      FS.rename = function (...a) { FS.gtxGen++; return rn.apply(this, a); };
    }
    return FS.gtxGen;
  },
  // a file kpathsea did not find: Module.gtxFind(type, name) -> path | null (synchronous)
  gtx_js_find__deps: ['$UTF8ToString', '$stringToUTF8'],
  gtx_js_find: (type, name, out, outlen) => {
    const p = Module.gtxFind ? Module.gtxFind(UTF8ToString(type), UTF8ToString(name)) : null;
    if (!p) return 0;
    stringToUTF8(p, out, outlen);
    return 1;
  },
});
