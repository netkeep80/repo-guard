import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, symlinkSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "dist/repo-guard.mjs");
const skill = ".agents/skills/repo-guard-requirements";
const git = (cwd, ...args) => execFileSync("git", args, {cwd, encoding:"utf8"}).trim();
const put = (dir,path,bytes) => {const target=join(dir,path);mkdirSync(dirname(target),{recursive:true});writeFileSync(target,bytes);};
const snapshot = dir => {
  const values={};
  function scan(path,prefix){for(const item of readdirSync(path,{withFileTypes:true})){const key=prefix+item.name; if(item.isDirectory())scan(join(path,item.name),key+"/");else values[key]=readFileSync(join(path,item.name)).toString("base64");}}
  if(existsSync(dir))scan(dir,"");return values;
};
const source = snapshot(join(root,skill));
function fixture(fn){
  const temp=mkdtempSync(join(tmpdir(),"rg-880-"));
  const consumer=join(temp,"subject"),old=join(temp,"old-toolchain");
  mkdirSync(consumer);mkdirSync(old);git(consumer,"init","-q","-b","main");
  git(consumer,"config","core.autocrlf","false");git(consumer,"config","user.name","Skill fixture");git(consumer,"config","user.email","skill@example.invalid");
  put(consumer,"README.md","consumer\n");put(consumer,".agents/skills/neighbor/SKILL.md","keep\n");put(consumer,"AGENTS.md","keep instructions\n");
  put(old,"package.json",JSON.stringify({name:"repo-guard",version:"6.2.0"}));
  const run=(...args)=>spawnSync(process.execPath,[cli,"--repo-root",consumer,"sync-skill",...args],{cwd:temp,encoding:"utf8"});
  const pass=(...args)=>{const res=run(...args);assert.equal(res.status,0,res.stderr);return res.stdout;};
  const fail=(...args)=>{const before=snapshot(join(consumer,skill)),status=git(consumer,"status","--porcelain=v1");const res=run(...args);assert.equal(res.status,1,res.stdout+res.stderr);assert.deepEqual(snapshot(join(consumer,skill)),before);assert.equal(git(consumer,"status","--porcelain=v1"),status);return res.stderr;};
  const oldFile=(path,bytes)=>{put(old,skill+"/"+path,bytes);put(consumer,skill+"/"+path,bytes);};
  const commit=message=>{git(consumer,"add","-A");git(consumer,"commit","-qm",message);return git(consumer,"rev-parse","HEAD");};
  try{fn({temp,consumer,old,run,pass,fail,oldFile,commit});}
  finally{rmSync(temp,{recursive:true,force:true});}
}
test("RG-10 first install, same-pin replay, exact Git bytes in clean clone",()=>fixture(({temp,consumer,pass,commit})=>{
  const initial=commit("consumer before integration");
  const indexBefore=readFileSync(join(consumer,".git","index"));
  assert.match(pass(),/synchronized/);assert.deepEqual(readFileSync(join(consumer,".git","index")),indexBefore);
  assert.deepEqual(snapshot(join(consumer,skill)),source);
  const paths=git(root,"ls-files","--",skill).split("\n");
  assert.deepEqual(Object.keys(source).sort(),paths.map(p=>p.slice(skill.length+1)).sort());
  for(const path of paths)assert.deepEqual(readFileSync(join(consumer,path)),execFileSync("git",["show","HEAD:"+path],{cwd:root}));
  assert.equal(readFileSync(join(consumer,".agents/skills/neighbor/SKILL.md"),"utf8"),"keep\n");
  assert.equal(readFileSync(join(consumer,"AGENTS.md"),"utf8"),"keep instructions\n");
  const head=commit("delivery in consumer PR");assert.notEqual(initial,head);
  assert.match(pass(),/unchanged/);assert.equal(git(consumer,"status","--porcelain=v1"),"");
  const clone=join(temp,"clean-clone");git(temp,"-c","core.autocrlf=false","clone","-q",consumer,clone);
  assert.deepEqual(snapshot(join(clone,skill)),source);
  assert.equal(git(clone,"status","--porcelain=v1"),"");
}));
test("RG-10 prior distribution can be empty (6.2 upgrade)",()=>fixture(({old,consumer,pass})=>{
  pass("--previous-root",old);assert.deepEqual(snapshot(join(consumer,skill)),source);
}));
test("RG-10 old/new upgrade, obsolete removal and replay",()=>fixture(({old,consumer,oldFile,pass,commit})=>{
  oldFile("SKILL.md","old instructions\n");oldFile("references/obsolete.md","owned old resource\n");
  commit("old pinned skill");pass("--previous-root",old);
  assert.deepEqual(snapshot(join(consumer,skill)),source);assert.equal(existsSync(join(consumer,skill,"references/obsolete.md")),false);
  commit("upgrade");assert.match(pass("--previous-root",old),/unchanged/);assert.equal(git(consumer,"status","--porcelain=v1"),"");
}));
test("RG-10 complete preflight rejects modified retained, obsolete and unknown files",()=>fixture(({old,consumer,oldFile,fail,commit})=>{
  oldFile("SKILL.md","old\n");oldFile("references/obsolete.md","owned\n");commit("old");
  put(consumer,skill+"/references/obsolete.md","local edit\n");
  assert.match(fail("--previous-root",old),/obsolete.md/);
  put(consumer,skill+"/references/obsolete.md","owned\n");put(consumer,skill+"/SKILL.md","changed locally\n");
  assert.match(fail("--previous-root",old),/SKILL.md/);
  put(consumer,skill+"/SKILL.md","old\n");put(consumer,skill+"/unknown.md","local\n");
  assert.match(fail("--previous-root",old),/unknown.md/);
  rmSync(join(consumer,skill,"unknown.md"));rmSync(join(consumer,skill,"SKILL.md"));
  assert.match(fail("--previous-root",old),/locally removed skill file/);
}));
test("RG-10 staged edit cannot be hidden behind old working bytes",()=>fixture(({old,consumer,oldFile,fail,commit})=>{
  oldFile("SKILL.md","old\n");commit("old");
  put(consumer,skill+"/SKILL.md","staged local change\n");git(consumer,"add",skill+"/SKILL.md");put(consumer,skill+"/SKILL.md","old\n");
  assert.match(fail("--previous-root",old),/(?:index|staged) skill conflict/);
}));
test("RG-10 partial old/new state resumes without re-creating obsolete paths",()=>fixture(({old,consumer,oldFile,pass,commit})=>{
  oldFile("SKILL.md","old\n");oldFile("references/examples.md","old example\n");oldFile("obsolete.md","old obsolete\n");commit("old");
  // The exact intermediate state after unlink of an obsolete file and one atomic replacement.
  rmSync(join(consumer,skill,"obsolete.md"));put(consumer,skill+"/SKILL.md",readFileSync(join(root,skill,"SKILL.md")));
  pass("--previous-root",old);assert.deepEqual(snapshot(join(consumer,skill)),source);
}));
test("RG-10 file/directory transition is supported for recognized old content",()=>fixture(({old,consumer,oldFile,pass,commit})=>{
  oldFile("SKILL.md","old\n");oldFile("references","old regular file\n");commit("old");
  pass("--previous-root",old);assert.deepEqual(snapshot(join(consumer,skill)),source);
  git(consumer,"add","-A","--",skill);assert.match(pass("--previous-root",old),/unchanged/);
}));
test("RG-10 rejects symlinked destination before mutation",{skip:process.platform==="win32"},()=>fixture(({temp,consumer,run})=>{
  const outside=join(temp,"outside");mkdirSync(outside);put(outside,"marker","keep");
  symlinkSync(outside,join(consumer,skill),"dir");
  const result=run();assert.equal(result.status,1);assert.match(result.stderr,/not a directory/);assert.deepEqual(readdirSync(outside),["marker"]);
}));

test("RG-10 no-op refuses a staged foreign value even when working bytes match",()=>fixture(({consumer,pass,fail,commit})=>{
  pass();commit("installed");
  put(consumer,skill+"/SKILL.md","foreign staged value\n");git(consumer,"add",skill+"/SKILL.md");
  put(consumer,skill+"/SKILL.md",readFileSync(join(root,skill,"SKILL.md")));
  assert.match(fail(),/index skill conflict/);
}));
test("RG-10 first install preserves locally removed tracked file",()=>fixture(({consumer,fail,commit})=>{
  put(consumer,skill+"/SKILL.md",readFileSync(join(root,skill,"SKILL.md")));commit("preexisting");
  rmSync(join(consumer,skill,"SKILL.md"));
  assert.match(fail(),/locally removed indexed skill file/);
}));
test("RG-10 staging exact delivered bytes preserves same-pin no-op",()=>fixture(({consumer,pass,commit})=>{
  commit("before");pass();git(consumer,"add",skill);
  assert.match(pass(),/unchanged/);
}));
test("RG-10 tracked gitlink ancestor cannot be used as consumer directory",()=>fixture(({consumer,run,commit})=>{
  const head=commit("before");
  git(consumer,"update-index","--add","--cacheinfo","160000,"+head+","+skill);
  const result=run();assert.equal(result.status,1,result.stderr);assert.match(result.stderr,/tracked skill ancestor conflict/);
  assert.equal(existsSync(join(consumer,skill)),false);
}));
