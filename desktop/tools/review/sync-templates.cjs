// Export the web starters, including the native-only REVTeX, IEEE and Elsevier entries.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const [, , web, ...targets] = process.argv;
if (!web || !targets.length) throw Error('Usage: node sync-templates.cjs app/templates.js OUTPUT_DIR ...');
const source = fs.readFileSync(web, 'utf8');
const templates = vm.runInNewContext(source + '\nLP_TEMPLATES', {}, { timeout: 2000 });
const catalog = [];
for (const [key, template] of Object.entries(templates)) {
    if (template.hidden && !['aps','aip','ieee','elsevier'].includes(key)) continue;
    if (!/^[a-z0-9_-]+$/i.test(key) || !template.files['main.tex']) throw Error(key);
    catalog.push([key, template.label, template.note].join('\t'));
    for (const root of targets) {
        const dir = path.join(root, key);
        fs.mkdirSync(dir, {recursive: true});
        for (const [name, text] of Object.entries(template.files)) {
            if (!/^[a-z0-9_-]+\.(tex|bib)$/i.test(name)) throw Error(name);
            fs.writeFileSync(path.join(dir, name), text);
        }
    }
}
for (const root of targets) fs.writeFileSync(path.join(root, 'catalog.tsv'), catalog.join('\n') + '\n');
console.log('Exported', catalog.length, 'starters per distribution');
