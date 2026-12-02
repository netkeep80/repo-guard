import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "dist/repo-guard.mjs");
function fixture(fn) {
  const dir = mkdtempSync(join(tmpdir(), "rg-874-"));
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  const put = (p, s) => { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir,p),s); };
  const commit = () => { git("add", "-A"); git("-c","user.name=Review","-c","user.email=review@example.invalid","-c","commit.gpgsign=false","commit","-qm","fixture"); return git("rev-parse","HEAD"); };
  const run = (base, head, ...args) => spawnSync(process.execPath,[cli,"--repo-root",dir,"review-content","--base",base,"--head",head,...args],{cwd:dir,encoding:"utf8"});
  try { git("init","-q"); return fn({dir,git,put,commit,run}); }
  finally { rmSync(dir,{recursive:true,force:true}); }
}

test("#874 first slice: exact Markdown content addition visible with byte coordinates",()=>fixture(({dir,git,put,commit,run})=>{
  const before="# 😀 Заголовок\r\n\r\nСохраняемый текст.\r\n";
  const added="\r\nНовый абзац 🧪.\r\n";
  put("doc.md",before); const base=commit();
  put("doc.md",before+added); const head=commit();
  put("doc.md","dirty worktree must not be read");
  const dirty=git("status","--porcelain");
  const first=run(base,head,"--format","json");
  assert.equal(first.status,0,first.stderr);
  const report=JSON.parse(first.stdout);
  assert.equal(report.base,base);
  assert.equal(report.head,head);
  assert.equal(report.baseTree,git("rev-parse",base+"^{tree}"));
  assert.equal(report.headTree,git("rev-parse",head+"^{tree}"));
  const file=report.files.find(f=>f.path==="doc.md");
  assert.ok(file);
  const bytes=Buffer.from(before+added);
  const paragraph=file.head.units.find(u=>u.kind==="paragraph"&&bytes.subarray(u.start,u.end).toString()==="Новый абзац 🧪.\r\n");
  assert.ok(paragraph,"new paragraph must have exact byte range");
  assert.equal(paragraph.start,Buffer.byteLength(before+"\r\n"));
  assert.equal(file.head.analyzedBytes+file.head.residualBytes,bytes.length);
  assert.ok(report.deltas.some(d=>d.kind==="add"&&d.head===paragraph.id));
  const second=run(base,head,"--format","json");
  assert.equal(second.stdout,first.stdout);
  assert.equal(readFileSync(join(dir,"doc.md"),"utf8"),"dirty worktree must not be read");
  assert.equal(git("status","--porcelain"),dirty);
}));

function assertCoverage(side,bytes){
  const spans=[...side.units,...side.residual].sort((a,b)=>a.start-b.start||a.end-b.end);
  let covered=0;
  for(const r of spans){assert.ok(r.start>=0&&r.end<=bytes.length&&r.start<=r.end);assert.ok(r.start<=covered,"unaccounted byte gap");covered=Math.max(covered,r.end);}
  assert.equal(covered,bytes.length);
  assert.equal(side.analyzedBytes+side.residualBytes,bytes.length);
  for(const u of side.units)assert.equal(Buffer.from(bytes.subarray(u.start,u.end).toString()).length,u.end-u.start);
}
test("#874 pinned JS observations distinguish occurrences, formatting, comments and ASI",()=>fixture(({put,commit,run})=>{
  const before="// 😀 кириллица\nfunction sameHead(a,b){return a===b;}\nfunction outer(){return 1;}\nfunction asi(){return 1;}\n";
  const after="// 😀 кириллица\nfunction sameHead(a,b) {return a===b;}\nfunction outer(){function sameHead(a,b){return a===b;}return 1;}\nfunction asi(){return\n1;}\n";
  put("core.mjs",before);const base=commit();put("core.mjs",after);const head=commit();
  const p=run(base,head,"--format","json","--parser-root",root);assert.equal(p.status,0,p.stderr);const r=JSON.parse(p.stdout);
  assert.equal(r.parser,"Acorn 8.19.0");const f=r.files[0];assertCoverage(f.base,Buffer.from(before));assertCoverage(f.head,Buffer.from(after));
  const copies=f.head.units.filter(u=>u.kind==="FunctionDeclaration"&&u.name==="sameHead");
  assert.equal(copies.length,2);assert.notEqual(copies[0].id,copies[1].id);assert.notDeepEqual(copies[0].parents,copies[1].parents);
  assert.equal(copies[0].start,Buffer.byteLength("// 😀 кириллица\n"));
  assert.equal(Buffer.from(after).subarray(copies[1].start,copies[1].end).toString(),"function sameHead(a,b){return a===b;}");
  assert.ok(r.duplicates.some(g=>copies.every(c=>g.head.includes(c.id))));
  assert.ok(r.deltas.some(d=>d.kind==="format"&&d.head===copies[0].id));
  assert.ok(r.deltas.some(d=>d.kind==="modify"&&d.head===f.head.units.find(u=>u.name==="asi").id));
  assert.equal(run(base,head,"--format","json","--parser-root",root).stdout,p.stdout);
}));
test("#874 unsupported inputs, missing parser, invalid SHA and candidate toolchain",()=>fixture(({dir,put,commit,run})=>{
  put("doc.md","# title\n");put("core.mjs","function a(){}\n");const base=commit();
  put("doc.md","# title\n\nParagraph\n");put("core.mjs","function a(){return 1;}\n");
  put("ambiguous.js","function a(){}");put("bad.md",Buffer.from([255,0,1]));put("other.mts","export const x=1;");
  put("node_modules/acorn/dist/acorn.js","throw Error('candidate code executed');");
  put("node_modules/acorn/package.json",'{"version":"8.19.0"}');put("package-lock.json",'{}');const head=commit();
  for(const args of [[],["--parser-root",dir]]){
    const p=run(base,head,"--format","json",...args);assert.equal(p.status,0,p.stderr);
    const r=JSON.parse(p.stdout);assert.match(r.parser,/UNKNOWN/);
    assert.ok(r.files.find(f=>f.path==="doc.md").head.units.length>0);
    for(const path of ["core.mjs","bad.md","other.mts"]){const f=r.files.find(f=>f.path===path);assert.equal(f.head.status,"UNKNOWN");assert.equal(f.head.residualBytes,f.head.bytes);}
  }
  assert.notEqual(run("HEAD",head).status,0);
  assert.notEqual(run(base,"0".repeat(40)).status,0);
}));
test("#874 move/rename and ambiguous repeats remain tentative",()=>fixture(({put,commit,run,dir})=>{
  put("a.mjs","function oldName(){return 7;}\nfunction moveMe(){return 3;}\n");
  put("old.md","# heading\n\nExact paragraph\n");const base=commit();
  put("a.mjs","function newName(){return 7;}\n");put("b.mjs","function moveMe(){return 3;}\n");rmSync(join(dir,"old.md"));
  put("new.md","# heading\n\nExact paragraph\n");const head=commit();
  const p=run(base,head,"--format","json","--parser-root",root);assert.equal(p.status,0,p.stderr);const r=JSON.parse(p.stdout);
  assert.ok(r.deltas.some(d=>d.kind==="rename"&&d.tentative));
  assert.ok(r.deltas.some(d=>d.kind==="move"&&d.tentative));
}));
