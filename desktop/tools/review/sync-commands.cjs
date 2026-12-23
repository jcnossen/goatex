// Regenerate the native picker's command names, glyphs and kinds from the web editor.
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(process.argv[2], 'utf8');
const env = vm.createContext({
  window: { matchMedia: () => ({ matches: false, addEventListener() {} }) },
  document: { addEventListener() {} }, // preview.js registers a pointer listener on load.
  navigator: { platform: 'Win32' },
});
vm.runInContext(source, env);
const commands = vm.runInContext('[...CMDS]', env);
const entries = commands.map(([name,[glyph,kind]]) =>
  '    {' + JSON.stringify(name) + ', ' + JSON.stringify(glyph) + ", '" + kind + "'},");
const table = '// Generated from the GOATeX web command table by tools/review/sync-commands.cjs.\n' + entries.join('\n') + '\n';
if (process.argv.includes('--check')) {
  if (fs.readFileSync('src/commands.inc','utf8') !== table) throw Error('Native command catalog differs from the web editor');
} else fs.writeFileSync('src/commands.inc', table);
