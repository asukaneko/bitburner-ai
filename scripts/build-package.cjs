"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const root = path.resolve(__dirname, "..");
const pkg = require(path.join(root, "package.json"));
const tool = path.join(root, "package", "Bitburner-AI-Patch");
const payload = path.join(tool, "payload");
const app = path.join(payload, "resources", "app");
const manifestPath = path.join(tool, "manifest.json");
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const hash = file => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

function copy(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}
const assets = [];
function copyAsset(from, relative) {
  const target = path.join(app, relative);
  copy(from, target);
  assets.push(target);
}
for (const name of ["main.cjs", "provider.cjs", "sessions.cjs"]) copyAsset(path.join(root, "src", name), "bb-ai/" + name);
for (const name of ["integration.js", "agent.js", "assistant.js"]) copyAsset(path.join(root, "src", name), "dist/bb-ai/" + name);
// Only distribute assistant assets. Game entry files are patched in place by the installer.
for (const name of ["index.html", "main.js", "preload.js"]) fs.rmSync(path.join(app, name), { force: true });
copyAsset(path.join(root, "node_modules", "marked", "lib", "marked.umd.js"), "dist/bb-ai/vendor/marked.umd.js");
copyAsset(path.join(root, "node_modules", "dompurify", "dist", "purify.min.js"), "dist/bb-ai/vendor/purify.min.js");
for (const name of ["marked", "dompurify"]) copy(path.join(root, "node_modules", name, "LICENSE"), path.join(tool, "third-party-licenses", name + "-LICENSE.txt"));
copy(path.join(root, "node_modules", "dompurify", "LICENSE-MPL"), path.join(tool, "third-party-licenses", "dompurify-LICENSE-MPL.txt"));

function files(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const target = path.join(directory, entry.name);
    return entry.isDirectory() ? files(target) : [target];
  });
}
for (const file of files(payload)) {
  if (!assets.includes(file)) throw new Error("Unexpected payload file; remove it before packaging: " + path.relative(payload, file));
}
manifest.files = assets.sort().map(file => {
  const relative = path.relative(payload, file).split(path.sep).join("/");
  const sha256 = hash(file);
  return { path: relative, sha256 };
});
manifest.schemaVersion = 2;
manifest.patches = [
  ["resources/app/index.html", "renderer-head", "renderer.html"],
  ["resources/app/main.js", "main-entry", "main-entry.js"],
  ["resources/app/preload.js", "preload-entry", "preload-entry.js"],
].map(([target, kind, name]) => {
  const snippet = "patches/" + name;
  const file = path.join(tool, snippet);
  copy(path.join(root, "src", "patches", name), file);
  return { path: target, kind, snippet, sha256: hash(file) };
});
manifest.source = pkg.repository.url;
manifest.commit = "v" + pkg.version;
manifest.dependencies = Object.fromEntries(["marked", "dompurify"].map(name => [name, JSON.parse(fs.readFileSync(path.join(root, "node_modules", name, "package.json"), "utf8")).version]));
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
console.log(`Prepared ${manifest.files.length} files for Bitburner ${manifest.gameVersion}, assistant ${pkg.version}.`);
