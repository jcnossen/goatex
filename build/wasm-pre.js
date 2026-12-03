// Node: the process environment (TEXMFCNF, TEXINPUTS, ...) for kpathsea inside the wasm module.
if (typeof process !== 'undefined' && process.env) {
  Module.preRun = Module.preRun || [];
  Module.preRun.push(() => { for (const k in process.env) ENV[k] = process.env[k]; });
}
