import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readCodexDesktopProject } from "../src/core/adapters/codex-desktop-projects.mjs";

const projectsKey = "local-projects";
const mappingKey = "app-server-project-id-by-legacy-project-id-by-host";
const outer = "11111111-1111-4111-8111-111111111111";
const inner = "22222222-2222-4222-8222-222222222222";
function fixture(t) {
  const home = mkdtempSync(path.join(os.tmpdir(), "mesh-desktop-projects-"));
  t.after(() => rmSync(home, {recursive:true,force:true}));
  const root = path.join(home, "project"), nested = path.join(root, "nested");
  const filename = path.join(home, ".codex-global-state");
  const state = {
    [projectsKey]: {parent:{id:"parent",rootPaths:[root]}, child:{id:"child",rootPaths:[nested]}},
    [mappingKey]: {["local:" + home]:{parent:outer,child:inner}}
  };
  const save = () => writeFileSync(filename + ".json", JSON.stringify(state));
  const lookup = (cwd = nested) => readCodexDesktopProject(home, cwd);
  return {filename, home, lookup, nested, root, save, state};
}

test("only a unique desktop project and local Codex home authorize a native project ID", t => {
  const {home, lookup, root, nested, save, state} = fixture(t);
  save();
  assert.deepEqual(lookup(root), {registered:true,projectId:outer});
  assert.deepEqual(lookup(path.join(nested, "src")), {registered:true,projectId:inner});
  assert.deepEqual(lookup(root + "-other"), {registered:false});
  if (process.platform === "win32") assert.deepEqual(lookup(path.toNamespacedPath(nested.toUpperCase())), {registered:true,projectId:inner});
  state[projectsKey].duplicate = {id:"duplicate",rootPaths:[nested]};
  save();
  assert.deepEqual(lookup(), {registered:true});
  delete state[projectsKey].duplicate;
  state[mappingKey] = {["ssh:" + home]:{child:inner},["local:" + path.join(home, "another")]:{child:outer}};
  save();
  assert.deepEqual(lookup(), {registered:true});
  state[mappingKey]["local:" + home] = {child:"not-a-native-id"};
  save();
  assert.deepEqual(lookup(), {registered:true});
});

test("a live SQLite snapshot includes WAL commits and wins over an older JSON mirror", t => {
  const {filename, home, lookup, save, state} = fixture(t);
  save();
  const writer = new DatabaseSync(filename + ".sqlite");
  try {
    writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE settings(scope TEXT, key TEXT, value TEXT, PRIMARY KEY(scope,key)); PRAGMA wal_checkpoint(TRUNCATE)");
    const put = writer.prepare("INSERT INTO settings VALUES(?, ?, ?)");
    put.run("another", mappingKey, JSON.stringify(state[mappingKey]));
    put.run("global", projectsKey, JSON.stringify(state[projectsKey]));
    assert.deepEqual(lookup(), {registered:true});
    put.run("global", mappingKey, JSON.stringify({["local:" + home]:{child:outer}}));
    assert.deepEqual(lookup(), {registered:true,projectId:outer});
  } finally { writer.close(); }
});

test("uninitialized or broken state creates no files and never substitutes a stale JSON mapping", t => {
  const {filename, home, lookup, save} = fixture(t);
  assert.deepEqual(lookup(), {registered:false});
  assert.deepEqual(readdirSync(home), []);
  writeFileSync(filename + ".json", "{");
  assert.deepEqual(lookup(), {registered:false});
  save();
  writeFileSync(filename + ".sqlite", "invalid sqlite data that must not override Desktop");
  assert.deepEqual(lookup(), {registered:false});
  assert.equal(existsSync(filename + ".sqlite-wal"), false);
  assert.equal(existsSync(filename + ".sqlite-shm"), false);
});
