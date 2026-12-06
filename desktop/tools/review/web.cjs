/* Capture original GOATeX web views against the deterministic Git fixture. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");

if (!process.argv[2]) throw Error("Usage: node tools/review/web.cjs SITE_CHECKOUT [OUTPUT_DIRECTORY]");
const app = path.resolve(process.argv[2], "goatex/app");
const out = path.resolve(process.argv[3] || "build/review");
const fixture = JSON.parse(fs.readFileSync(path.join(out, "web-data.json"), "utf8"));
const hashes = Object.keys(fixture.dls);

function revision(ref) {
    if (ref === "HEAD") return fixture.commits[0];
    const isParent = ref?.endsWith("^");
    const id = isParent ? ref.slice(0, -1) : ref;
    const idx = fixture.commits.findIndex(c => c.full === id);
    return idx === -1 ? null : fixture.commits[idx + Number(isParent)];
}

async function serve(route) {
    const url = new URL(route.request().url()), q = url.searchParams;
    const json = obj => route.fulfill({ json: obj });
    const file = q.get("path") || "main.tex";
    switch (url.pathname) {
    case "/":
        return route.fulfill({path: path.join(app, "index.html"), contentType: "text/html; charset=utf-8"});
    case "/api/me": return json({logged_in: true, login: "review"});
    case "/api/open":
        return json({files: Object.keys(fixture.texts), mains: ["main.tex"], branch: fixture.branch,
                     title: "paper", full_name: fixture.repo});
    case "/api/file":
    case "/api/file/version": return json({content: fixture.texts[file], hash: fixture.hashes[file]});
    case "/api/git/status": return json({changes: fixture.changes, commits: fixture.commits, branch: fixture.branch});
    case "/api/git/head": {
        const c = revision(q.get("rev"));
        return json({content: fixture.heads[c?.full]?.[file] ?? null,
                     commit: c ? {hash: c.full, short: c.hash, subject: c.subject, time: c.time} : null});
    }
    case "/api/doc/open": return json({hashes, view: 0, pages: hashes.length});
    case "/api/doc/dl": return route.fulfill({body: fixture.dls[q.get("h")], contentType: "text/plain"});
    case "/api/doc/font": return json(fixture.fonts[q.get("pfb")] || null);
    case "/api/doc/tfm": return json(fixture.tfms[q.get("name")] || null);
    case "/api/doc/views":
        await new Promise(resolve => setTimeout(resolve, 1500));
        return json({views: [], pages: hashes.length});
    case "/api/doc/hyph": return json(null);
    default:
        if (url.pathname.startsWith("/static/"))
            return route.fulfill({path: path.join(app, path.basename(url.pathname))});
        return route.fulfill({status: 404, body: ""});
    }
}

async function run() {
    const browser = await chromium.launch({executablePath: process.env.CHROME_PATH || undefined});
    try {
        const page = await browser.newPage({viewport: {width: 1440, height: 900}, deviceScaleFactor: 1});
        const errors = [];
        page.on("pageerror", e => errors.push(e.message));
        await page.addInitScript(() => { localStorage.setItem("gtxMode", "split"); });
        await page.route("http://goatex.test/**", serve);
        await page.goto("http://goatex.test/?tex=server#repo=local%2Fpaper&file=main.tex");
        await page.waitForFunction(() => document.querySelectorAll(".pg canvas").length === 2);
        await page.waitForFunction(() => PV.drawn[1]);
        const shot = name => page.screenshot({path: path.join(out, "web-" + name + ".png")});
        const select = file => page.locator('.side [data-f="' + file + '"]').click();
        const commits = page.locator("#glog .commit");
        const geometry = await page.locator(".ws").evaluate(ws =>
            [...ws.children].map(c => ({pane: c.className, width: c.getBoundingClientRect().width})));
        assert.deepEqual(geometry.map(x => x.width), [230, 470, 470, 270]);
        assert.equal(await commits.count(), fixture.commits.length);
        await shot("split");
        await select("notes.tex");
        await page.waitForFunction(() => S.file === "notes.tex" && S.view && PV.drawn[1]);
        assert.equal(await page.locator(".pg").count(), 2);
        await select("references.bib");
        assert.ok(await page.getByRole("button", {name: "Split", exact: true}).isDisabled());
        assert.equal(await page.locator(".pg").count(), 0);
        await shot("text");
        await select("main.tex");
        await page.locator("#vdoc").click();
        await page.waitForFunction(() => PV.drawn[1]);
        assert.ok(await page.locator(".ed").isHidden());
        await shot("document");
        await page.locator("#vsplit").click();
        await select("notes.tex");
        await commits.last().click();
        await page.waitForFunction(() => document.querySelector("#pbase")?.innerText.includes("Start the observing log"));
        await page.waitForFunction(() => document.querySelectorAll(".pg .marks i").length > 0);
        await shot("commit");
        await commits.first().click({modifiers:["Shift"]});
        await page.waitForFunction(() => document.querySelectorAll("#glog .base").length === 3);
        await page.waitForFunction(() => PV.head?.to && PV.chg?.hv === PV.head.v && document.querySelectorAll(".pg .marks i").length > 0);
        await shot("range");
        await page.locator("#pbase .x").click();
        assert.equal(await page.locator("#glog .base").count(), 0);
        assert.deepEqual(errors, []);
        console.log("Web reference verified: files, split, document, text-only, commit marks, range and clear.");
        console.log(geometry);
    } finally { await browser.close(); }
}

run().catch(err => { console.error(err); process.exitCode = 1; });
