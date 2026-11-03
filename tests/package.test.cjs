const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

test("distributable checksums, source copies and script references match", () => {
  const root = path.resolve(__dirname, "..");
  const tool = path.join(root, "package", "Bitburner-AI-Patch");
  const payload = path.join(tool, "payload");
  const manifest = JSON.parse(fs.readFileSync(path.join(tool, "manifest.json"), "utf8"));
  for (const entry of manifest.files) {
    const file = path.resolve(payload, entry.path);
    assert.ok(file.startsWith(payload + path.sep));
    assert.equal(crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex"), entry.sha256, entry.path);
    assert.equal(Object.hasOwn(entry, "originalSha256"), false, "local original hashes must not be distributed");
  }
  assert.equal(manifest.schemaVersion, 2);
  assert.equal(manifest.source, "https://github.com/asukaneko/bitburner-ai.git");
  assert.equal(manifest.files.length, 8);
  const packaged = fs.readdirSync(payload, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => path.relative(payload, path.join(entry.parentPath, entry.name)).split(path.sep).join("/")).sort();
  assert.deepEqual(packaged, manifest.files.map(entry => entry.path).sort(), "payload must contain only declared assistant assets");
  for (const name of ["index.html", "main.js", "preload.js"]) assert.equal(fs.existsSync(path.join(payload, "resources", "app", name)), false);
  for (const entry of manifest.patches) {
    const file = path.resolve(tool, entry.snippet);
    assert.ok(file.startsWith(tool + path.sep));
    assert.equal(crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex"), entry.sha256, entry.snippet);
    assert.deepEqual(fs.readFileSync(file), fs.readFileSync(path.join(root, "src", entry.snippet)));
  }
  for (const name of ["main.cjs", "provider.cjs", "sessions.cjs", "agent.js", "integration.js", "assistant.js"]) {
    const target = name.endsWith(".cjs") ? path.join(payload, "resources", "app", "bb-ai", name) : path.join(payload, "resources", "app", "dist", "bb-ai", name);
    assert.deepEqual(fs.readFileSync(target), fs.readFileSync(path.join(root, "src", name)), name);
  }
  const html = fs.readFileSync(path.join(tool, "patches", "renderer.html"), "utf8");
  for (const match of html.matchAll(/<script[^>]+src="([^"]+)"/g)) {
    if (match[1].startsWith("dist/bb-ai/")) assert.ok(fs.existsSync(path.join(payload, "resources", "app", match[1])), match[1]);
  }
});
