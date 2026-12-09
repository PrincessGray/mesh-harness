import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import {syncBuiltinESMExports} from "node:module";
import os from "node:os";
import path from "node:path";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {fileURLToPath, pathToFileURL} from "node:url";
import {antigravityFolderUri, ensureAntigravityProject, readAntigravityProjects} from "../src/core/adapters/antigravity-projects.mjs";

const exec = promisify(execFile);
const moduleUrl = new URL("../src/core/adapters/antigravity-projects.mjs", import.meta.url).href;

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mesh-agy-projects-"));
  t.after(() => fs.rm(root, {recursive:true, force:true}));
  return {root, projectsDir:path.join(root, "config", "projects"), cwd:path.join(root, "团队 #1")};
}

test("Antigravity folder URIs encode the Windows drive only and preserve UNC and POSIX paths", () => {
  assert.equal(antigravityFolderUri("C:\\Users\\alice\\codes\\SPA", true), "file:///c%3A/Users/alice/codes/SPA");
  assert.equal(antigravityFolderUri("d:\\团队\\# file %3A", true), "file:///d%3A/%E5%9B%A2%E9%98%9F/%23%20file%20%253A");
  assert.equal(antigravityFolderUri("\\\\server\\share\\dir #", true), "file://server/share/dir%20%23");
  assert.equal(antigravityFolderUri("/C:/dir #", false), "file:///C:/dir%20%23");
});

test("ensure writes only the native project fields and migration marker, then reuses the same file", async t => {
  const f = await fixture(t);
  const project = ensureAntigravityProject(f);
  assert.equal(project.created, true);
  assert.equal(project.name, "团队 #1");
  assert.match(project.id,/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(project.path, path.join(f.projectsDir, project.id+".json"));
  const raw = await fs.readFile(project.path, "utf8");
  const {folderUri} = JSON.parse(raw).projectResources.resources[0];
  assert.equal(folderUri, antigravityFolderUri(f.cwd));
  assert.equal(path.relative(f.cwd, fileURLToPath(folderUri)), "");
  assert.deepEqual(JSON.parse(raw), {id:project.id, name:project.name,
    projectResources:{resources:[{folderUri}]},
    permissionGrants:{v2Migrated:true}, settings:{}, isWorkspaceOnly:false});
  assert.ok((await fs.stat(f.cwd)).isDirectory());
  assert.deepEqual(ensureAntigravityProject(f), {...project, folders:[fileURLToPath(folderUri)], created:false});
  assert.deepEqual(await readAntigravityProjects(f.projectsDir), [{
    id:project.id, name:project.name, folders:[fileURLToPath(folderUri)], path:project.path}]);
  assert.deepEqual(await fs.readdir(f.projectsDir), [project.id+".json"]);
});

test("an existing project keeps its filename, grants and settings; a matching basename alone is not a claim", async t => {
  const f = await fixture(t);
  await fs.mkdir(f.projectsDir, {recursive:true});
  const filename = path.join(f.projectsDir, "desktop-generated.json");
  const native = JSON.stringify({id:"desktop-id", name:"AgentMesh Route",
    projectResources:{resources:[{folderUri:pathToFileURL(f.cwd).href}]},
    permissionGrants:{v2Migrated:true, customRule:"fixture"},settings:{fixture:true}}, null, 1);
  await fs.writeFile(filename, native);
  const byCwd = ensureAntigravityProject(f);
  const byName = ensureAntigravityProject({...f, cwd:path.join(f.root,"different"), name:"AgentMesh Route"});
  assert.equal(byCwd.created,false);
  assert.deepEqual(byName,byCwd);
  assert.equal(byName.path,filename);
  assert.equal(await fs.readFile(filename,"utf8"),native);
  const left = ensureAntigravityProject({...f, cwd:path.join(f.root,"left","app")});
  const right = ensureAntigravityProject({...f, cwd:path.join(f.root,"right","app")});
  assert.notEqual(left.id,right.id);
  assert.equal(left.name,right.name);
});

test("ambiguous native matches, invalid workspaces and occupied project files are not overwritten", async t => {
  const f = await fixture(t);
  assert.throws(()=>ensureAntigravityProject({...f,cwd:"relative"}), /绝对/);
  await assert.rejects(fs.stat(f.projectsDir), {code:"ENOENT"});
  const original = ensureAntigravityProject(f);
  await fs.writeFile(original.path, "{broken");
  assert.throws(()=>ensureAntigravityProject(f), /已被占用/);
  assert.equal(await fs.readFile(original.path,"utf8"), "{broken");
  for (const id of ["one","two"]) {
    await fs.writeFile(path.join(f.projectsDir,id+".json"),JSON.stringify({id,name:"same",projectResources:{
      resources:[{folderUri:pathToFileURL(f.cwd).href}]}}));
  }
  assert.throws(()=>ensureAntigravityProject(f), /不唯一/);
  assert.throws(()=>ensureAntigravityProject({...f,cwd:path.join(f.root,"different"),name:"same"}), /不唯一/);
  assert.equal((await fs.readdir(f.projectsDir)).length,3);
});

test("independent processes creating the same workspace publish a single complete JSON file", async t => {
  const f = await fixture(t);
  const js = 'import {ensureAntigravityProject as ensure} from '+JSON.stringify(moduleUrl)+';'
    +'console.log(JSON.stringify(ensure(JSON.parse(process.argv[1]))));';
  const runs = await Promise.all(Array.from({length:6},async () => {
    const {stdout} = await exec(process.execPath, ["--input-type=module","--eval",js,JSON.stringify(f)],{windowsHide:true});
    return JSON.parse(stdout);
  }));
  assert.equal(runs.filter(run=>run.created).length,1);
  assert.equal(new Set(runs.map(run=>run.id)).size,1);
  assert.deepEqual(await fs.readdir(f.projectsDir),[runs[0].id+".json"]);
});

test("a partial write cleans only the staging file allocated by this attempt", async t => {
  const f = await fixture(t);
  await fs.mkdir(f.projectsDir, {recursive:true});
  const other = path.join(f.projectsDir,".someone-else.tmp");
  await fs.writeFile(other,"preserve");
  const original = fsSync.writeFileSync;
  const fault = t.mock.method(fsSync, "writeFileSync", (fd, data, ...options) => {
    if (typeof fd !== "number") return original(fd,data,...options);
    original(fd, "{");
    throw Object.assign(Error("fixture: disk full"), {code:"ENOSPC"});
  });
  syncBuiltinESMExports();
  try { assert.throws(()=>ensureAntigravityProject(f), {code:"ENOSPC"}); }
  finally { fault.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(await fs.readdir(f.projectsDir), [path.basename(other)]);
  assert.equal(await fs.readFile(other,"utf8"),"preserve");
  assert.ok(ensureAntigravityProject(f).created);
});
