"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const vm = require("node:vm");
const { spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const distribution = path.join(root, "package", "Bitburner-AI-Patch");
const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const windowsTest = process.platform === "win32" ? test : test.skip;
const shell = process.env.BB_AI_POWERSHELL || "powershell.exe";

function setup(t, variant = "zh") {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bb-ai-installer-"));
  const game = path.join(directory, "游戏 with spaces");
  assert.ok(directory.startsWith(os.tmpdir() + path.sep));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const tool = path.join(game, "Bitburner-AI-Patch");
  fs.cpSync(distribution, tool, { recursive: true });
  const originals = new Map();
  const write = (relative, bytes) => {
    const file = path.join(game, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    return file;
  };
  write("bitburner.exe", "");
  write("resources/app/package.json", JSON.stringify({ version: "3.0.1" }));
  const bundle = Buffer.from("// test game bundle; production guard stays unchanged\n");
  write("resources/app/dist/main.bundle.js", bundle);
  const manifestPath = path.join(tool, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath));
  manifest.guardFiles[0].sha256 = hash(bundle);
  const saveManifest = () => fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  saveManifest();
  for (const [name, fixture] of [["index.html", "zh-cn-v1.2/index.html"], ["main.js", "zh-cn-v1.2/main.js"], ["preload.js", "preload-3.0.1.js"]]) {
    let bytes = fs.readFileSync(path.join(__dirname, "fixtures", fixture));
    if (variant === "custom") {
      let text = bytes.toString("utf8").replace(/\r\n/g, "\n");
      text = name === "index.html" ? text.replace("</head>", '<script defer src="my-locale.js"></script>\n</head>') : text + "\n// installer owner's customization\n";
      bytes = Buffer.concat([Buffer.from([239, 187, 191]), Buffer.from(text.replace(/\n/g, "\r\n"))]);
    } else if (variant === "english" && name === "index.html") {
      bytes = Buffer.from('<!doctype html><html lang="en"><head><script defer src="dist/main.bundle.js"></script></head><body><div id="root"></div></body></html>\n');
    }
    const relative = "resources/app/" + name;
    originals.set(relative, bytes);
    write(relative, bytes);
  }
  const run = (mode = "Install", success = true) => {
    const result = spawnSync(shell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(tool, "Patch.ps1"), "-Mode", mode, "-GameDir", game], { encoding: "utf8", timeout: 45000 });
    assert.ifError(result.error);
    if (success) assert.equal(result.status, 0, result.stdout + result.stderr);
    else assert.notEqual(result.status, 0, "installer unexpectedly succeeded");
    return result.stdout + result.stderr;
  };
  const state = () => JSON.parse(fs.readFileSync(path.join(tool, "install-state.json"), "utf8").replace(/^\uFEFF/, ""));
  const snapshot = () => new Map([...manifest.files, ...manifest.patches].map(e => [e.path, fs.existsSync(path.join(game, e.path)) ? fs.readFileSync(path.join(game, e.path)) : null]));
  const assertSnapshot = expected => { for (const [relative, bytes] of expected) assert.deepEqual(fs.existsSync(path.join(game, relative)) ? fs.readFileSync(path.join(game, relative)) : null, bytes, relative); };
  const assertRestored = () => {
    assertSnapshot(originals);
    for (const entry of manifest.files) if (!originals.has(entry.path)) assert.equal(fs.existsSync(path.join(game, entry.path)), false, entry.path);
  };
  return { game, tool, manifest, originals, write, saveManifest, run, state, snapshot, assertSnapshot, assertRestored };
}

test("release fixtures reproduce issue #1's official zh-CN v1.2 files", () => {
  for (const [name, expected] of [
    ["index.html", "6feb777bdb4154ea04e09711a135a25f447420a72045b173545b069f4305be73"],
    ["main.js", "06303375882703db6f061157ce6c5b0ce05bdd849419aae74ba6db4e05d0c200"],
  ]) assert.equal(hash(fs.readFileSync(path.join(__dirname, "fixtures/zh-cn-v1.2", name))), expected);
});

for (const variant of ["zh", "custom", "english"]) windowsTest("installer preserves " + variant + " entries across install, reinstall and restore", t => {
  const f = setup(t, variant);
  // An existing file at an assistant asset path must also be restored, not deleted.
  if (variant === "english") {
    const relative = f.manifest.files[0].path;
    const original = Buffer.from("// previous owner's asset\n");
    f.write(relative, original);
    f.originals.set(relative, original);
  }
  f.run();
  let state = f.state();
  assert.equal(state.schemaVersion, 2);
  assert.equal(state.installed, true);
  assert.equal(state.files.length, 11);
  for (const entry of f.manifest.patches) {
    const bytes = fs.readFileSync(path.join(f.game, entry.path));
    const text = bytes.toString("utf8");
    const record = state.files.find(e => e.path === entry.path);
    assert.equal(record.originalSha256, hash(f.originals.get(entry.path)));
    assert.equal(hash(bytes), record.sha256);
    assert.equal(text.split("BEGIN Bitburner AI assistant").length - 1, 1);
    if (entry.path.endsWith(".js")) new vm.Script(text);
    if (variant === "custom") {
      assert.deepEqual(bytes.subarray(0, 3), Buffer.from([239, 187, 191]));
      assert.equal(text.replace(/\r\n/g, "").includes("\n"), false, "preserve CRLF throughout injected snippets");
      assert.ok(text.includes(entry.kind === "renderer-head" ? "my-locale.js" : "owner's customization"));
    }
  }
  const installed = f.snapshot();
  f.run();
  f.assertSnapshot(installed);
  assert.match(f.run("Status"), /Matching patch files: 11\/11/);
  f.run("Restore");
  f.assertRestored();
  assert.equal(f.state().installed, false);
  f.run(); // Keep the first backup when reinstalling after an uninstall.
  f.run("Restore");
  f.assertRestored();
});

windowsTest("legacy installation state migrates using its actual original backups", t => {
  const f = setup(t);
  const entries = [];
  for (const entry of [...f.manifest.files, ...f.manifest.patches]) {
    const original = f.originals.get(entry.path);
    let installed;
    if (original) {
      const backup = path.join(f.tool, "backup", entry.path);
      fs.mkdirSync(path.dirname(backup), { recursive: true });
      fs.writeFileSync(backup, original);
      installed = Buffer.from(original.toString("utf8") + "\n// Bitburner AI assistant legacy hook\n");
    } else installed = fs.readFileSync(path.join(f.tool, "payload", entry.path));
    f.write(entry.path, installed);
    entries.push({ path: entry.path, sha256: hash(installed), originalSha256: original ? hash(original) : null, previousSha256: [] });
  }
  fs.writeFileSync(path.join(f.tool, "install-state.json"), JSON.stringify({ gameRoot: f.game, installed: true, source: "legacy", commit: "v1.4.0", files: entries }));
  f.run();
  assert.equal(f.state().schemaVersion, 2);
  for (const entry of f.manifest.patches) assert.equal(fs.readFileSync(path.join(f.game, entry.path), "utf8").includes("legacy hook"), false);
  f.run("Restore");
  f.assertRestored();
});

windowsTest("an interrupted upgrade can resume without losing the first backup", t => {
  const f = setup(t);
  f.run();
  const before = f.snapshot();
  const patch = f.manifest.patches.find(e => e.kind === "main-entry");
  const snippetFile = path.join(f.tool, patch.snippet);
  fs.appendFileSync(snippetFile, "\n// upgraded assistant\n");
  patch.sha256 = hash(fs.readFileSync(snippetFile));
  f.saveManifest();
  f.run();
  const state = f.state();
  state.installed = false;
  fs.writeFileSync(path.join(f.tool, "install-state.json"), JSON.stringify(state));
  f.write(patch.path, before.get(patch.path)); // One target still has the previous version.
  fs.unlinkSync(path.join(f.game, f.manifest.files[0].path)); // Another target was not written.
  f.run();
  assert.match(fs.readFileSync(path.join(f.game, patch.path), "utf8"), /upgraded assistant/);
  f.run("Restore");
  f.assertRestored();
});

windowsTest("preflight rejects invalid packages or entries before any game file changes", async t => {
  for (const scenario of ["payload", "snippet", "bundle", "structure", "untracked-hook", "path"]) await t.test(scenario, t => {
    const f = setup(t);
    let expected;
    if (scenario === "payload") { fs.appendFileSync(path.join(f.tool, "payload", f.manifest.files.at(-1).path), "bad"); expected = /Damaged patch file/; }
    if (scenario === "snippet") { fs.appendFileSync(path.join(f.tool, f.manifest.patches.at(-1).snippet), "bad"); expected = /Damaged patch snippet/; }
    if (scenario === "bundle") { f.write(f.manifest.guardFiles[0].path, "different build"); expected = /Unsupported game build/; }
    if (scenario === "structure") { f.write("resources/app/preload.js", "// unsupported preload"); expected = /Unsupported Electron preload/; }
    if (scenario === "untracked-hook") { fs.appendFileSync(path.join(f.game, "resources/app/main.js"), "\n// Bitburner AI assistant\n"); expected = /already exist/; }
    if (scenario === "path") { f.manifest.files.at(-1).path = "../outside.js"; f.saveManifest(); expected = /Invalid relative path/; }
    const before = f.snapshot();
    assert.match(f.run("Install", false), expected);
    f.assertSnapshot(before);
    assert.equal(fs.existsSync(path.join(f.tool, "install-state.json")), false);
    assert.equal(fs.existsSync(path.join(f.tool, "backup")), false);
  });
});

windowsTest("changed installed files and corrupted backups are never overwritten", t => {
  const f = setup(t);
  f.run();
  const target = "resources/app/preload.js";
  const installed = fs.readFileSync(path.join(f.game, target));
  f.write(target, Buffer.concat([installed, Buffer.from("\n// a later user change\n")]));
  let before = f.snapshot();
  assert.match(f.run("Install", false), /Game file changed/);
  assert.match(f.run("Restore", false), /Game file changed/);
  f.assertSnapshot(before);
  f.write(target, installed);
  fs.appendFileSync(path.join(f.tool, "backup", target), "\n// damaged backup\n");
  before = f.snapshot();
  assert.match(f.run("Install", false), /Backup verification failed/);
  assert.match(f.run("Restore", false), /Backup verification failed/);
  f.assertSnapshot(before);
});
