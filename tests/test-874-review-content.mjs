import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, readFileSync, symlinkSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { renderDocumentation, expectedProjectionState, verifyDocumentation } from "../scripts/self-host-docs.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "dist/repo-guard.mjs");
function fixture(fn) {
  const dir = mkdtempSync(join(tmpdir(), "rg-874-"));
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  const put = (p, s) => { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir,p),s); };
  const commit = () => { git("add", "-A"); git("-c","user.name=Review","-c","user.email=review@example.invalid","-c","commit.gpgsign=false","commit","-qm","fixture"); return git("rev-parse","HEAD"); };
  const run = (base, head, ...args) => spawnSync(process.execPath,[cli,"--repo-root",dir,"review-content","--base",base,"--head",head,...args],{cwd:dir,encoding:"utf8",maxBuffer:8*1024*1024});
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
  const expected=new Uint8Array(bytes.length);
  for(const u of side.units){
    const part=bytes.subarray(u.start,u.end);
    assert.ok(Buffer.from(part.toString()).equals(part),"UTF-8 scalar boundaries");
    assert.equal(createHash("sha256").update(part).digest("hex"),u.bytesHash);
    expected.fill(1,u.start,u.end);
  }
  assert.equal(expected.reduce((a,b)=>a+b,0),side.analyzedBytes);
  const residual=new Uint8Array(bytes.length);
  for(const r of side.residual){
    assert.equal(createHash("sha256").update(bytes.subarray(r.start,r.end)).digest("hex"),r.sha256);
    for(let i=r.start;i<r.end;i++){assert.equal(expected[i],0);assert.equal(residual[i],0);residual[i]=1;}
  }
  assert.equal(residual.reduce((a,b)=>a+b,0),side.residualBytes);
  for(let i=0;i<bytes.length;i++)assert.equal(expected[i]+residual[i],1);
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

test("#874 ambiguous correspondence: two identical old occurrences and one new, no invented unique move",()=>fixture(({put,commit,run,dir})=>{
  put("a.mjs","function same(){return 42;}\n");put("b.mjs","function same(){return 42;}\n");const base=commit();
  rmSync(join(dir,"a.mjs"));rmSync(join(dir,"b.mjs"));put("c.mjs","function same(){return 42;}\n");const head=commit();
  const p=run(base,head,"--format","json","--parser-root",root);assert.equal(p.status,0,p.stderr);const r=JSON.parse(p.stdout);
  assert.equal(r.deltas.filter(d=>d.kind==="delete"&&d.ambiguous).length,2);
  assert.equal(r.deltas.filter(d=>d.kind==="add"&&d.ambiguous).length,1);
  assert.equal(r.deltas.filter(d=>d.kind==="move").length,0);
}));
test("#874 exact comment text and unparsed remainder are not formatting or complete",()=>fixture(({put,commit,run})=>{
  const before="// 😀\nfunction f(){/*важно*/ return 1;}\n";
  const after="// 😀\nfunction f(){/*другая норма*/ return 1;}\n";
  put("code.mjs",before);put("doc.md","# title\n\nParagraph\n");const base=commit();
  put("code.mjs",after);put("doc.md","# title\n\nParagraph\n\n"+String.fromCharCode(96).repeat(3)+"js\n😀\n");const head=commit();
  const p=run(base,head,"--format","json","--parser-root",root);assert.equal(p.status,0,p.stderr);const r=JSON.parse(p.stdout);
  const f=r.files.find(f=>f.path==="code.mjs");assertCoverage(f.base,Buffer.from(before));assertCoverage(f.head,Buffer.from(after));
  const unit=f.head.units.find(u=>u.name==="f");
  assert.ok(r.deltas.some(d=>d.kind==="modify"&&d.head===unit.id));
  const doc=r.files.find(f=>f.path==="doc.md");
  assert.equal(doc.head.status,"PARTIAL");
  assert.ok(doc.head.notes.some(n=>n.includes("unclosed")));
  assert.ok(doc.head.residualBytes>0);
  assert.ok(r.deltas.some(d=>d.kind==="UNKNOWN"&&d.path==="doc.md"));
}));
test("#874 JS methods, anonymous arrow and exact explicit script goal",()=>fixture(({put,commit,run})=>{
  put("package.json",'{"type":"commonjs"}');put("core.js","const before=1;\n");const base=commit();
  const src="const item={m(){return '😀';}, get value(){return 2;}};\nconst f=()=>3;\n[1].map(x=>x+1);\nclass C{method(){return 4;}}\n";
  put("core.js",src);const head=commit();const p=run(base,head,"--format","json","--parser-root",root);assert.equal(p.status,0,p.stderr);
  const f=JSON.parse(p.stdout).files.find(f=>f.path==="core.js").head;
  assert.equal(f.profile,"javascript-script");assertCoverage(f,Buffer.from(src));
  assert.equal(f.units.filter(u=>u.kind==="method").length,3);
  assert.equal(f.units.filter(u=>u.kind==="ArrowFunctionExpression").length,2);
  assert.ok(f.units.some(u=>u.kind==="ArrowFunctionExpression"&&u.name===null));
}));

test("#874 large reports fully flush both formats to piped stdout",()=>fixture(({put,commit,run})=>{
  const before=Array.from({length:300},(_,i)=>"function f"+i+"(){return "+i+";}\n").join("");
  put("core.mjs",before);const base=commit();
  put("core.mjs",before+"function extra(){return 42;}\n");const head=commit();
  const p=run(base,head,"--format","json","--parser-root",root);assert.equal(p.status,0,p.stderr);
  assert.ok(Buffer.byteLength(p.stdout)>150000);
  const r=JSON.parse(p.stdout);assert.equal(r.files[0].head.units.filter(u=>u.kind==="FunctionDeclaration").length,301);
  const text=run(base,head,"--parser-root",root);assert.equal(text.status,0,text.stderr);
  assert.match(text.stdout,/Observed changed paths: 1; deltas: 1; repeat groups: 0\n$/);
  assert.ok(text.stdout.includes("units=301"));
  assert.ok(text.stdout.includes("residual="+r.files[0].head.residualBytes+" B"));
  assert.ok(text.stdout.includes('DELTA add BASE - -> HEAD "core.mjs" ['+r.files[0].head.units.find(u=>u.name==="extra").start+','));
  assert.ok(Buffer.byteLength(text.stdout)<5000);
  assert.equal(run(base,head,"--parser-root",root).stdout,text.stdout);
}));

test("#874 mode boundaries: symlinks are bytes, gitlinks have no source, executable regular files are parsed",()=>fixture(({dir,git,put,commit,run})=>{
  put("actual.mjs","function target(){return 1;}\n");put("script.mjs","function old(){}\n");const base=commit();
  symlinkSync("actual.mjs",join(dir,"link.mjs"));put("script.mjs","function newCode(){}\n");chmodSync(join(dir,"script.mjs"),0o755);
  git("add","-A");git("update-index","--add","--cacheinfo","160000,"+base+",sub.mjs");
  git("-c","user.name=Review","-c","user.email=review@example.invalid","-c","commit.gpgsign=false","commit","-qm","mode fixture");const head=git("rev-parse","HEAD");
  const p=run(base,head,"--format","json","--parser-root",root);assert.equal(p.status,0,p.stderr);const r=JSON.parse(p.stdout);
  const link=r.files.find(f=>f.path==="link.mjs").head;
  assert.equal(link.mode,"120000");assert.equal(link.status,"UNKNOWN");assert.equal(link.units.length,0);assert.equal(link.bytes,Buffer.byteLength("actual.mjs"));assert.equal(link.residualBytes,link.bytes);
  const sub=r.files.find(f=>f.path==="sub.mjs").head;
  assert.equal(sub.mode,"160000");assert.equal(sub.blob,base);assert.equal(sub.bytes,null);assert.equal(sub.residualBytes,null);assert.equal(sub.units.length,0);
  const script=r.files.find(f=>f.path==="script.mjs");assert.equal(script.head.mode,"100755");assert.equal(script.kind,"mode_change");assert.ok(script.head.units.some(u=>u.name==="newCode"));
  const text=run(base,head,"--parser-root",root).stdout;assert.ok(text.includes("120000"));assert.ok(text.includes("160000"));assert.ok(text.includes("blob bytes unavailable"));assert.ok(text.includes("UNKNOWN"));
}));
test("#874 existing Projection ownership: exact hybrid interval, whole file and conflict without authority claims",()=>fixture(({put,commit,run})=>{
  const begin="<!-- rg:a:begin -->",end="<!-- rg:a:end -->",anchor='<a id="root"></a>';
  const manual=anchor+"\n# 😀 Root\n\nРучной текст.\n\n";
  const old=manual+begin+"\nстарое 🧪\n"+end+"\n\nManual tail.\n";
  const newer=manual+begin+"\nновое 🧪\n"+end+"\n\nManual tail changed.\n";
  const model=(id,target)=>({schema:"repo-guard/projection-model/v0",id,sources:[{id:"source",kind:"repository_content",path:"input.txt",algorithm:"sha256"}],target,generator:{contract_id:"fixture/v1"},required_evidence:[]});
  const hybrid=model("hybrid",{path:"hybrid.md",ownership:"hybrid",locator:{kind:"markdown_owned_block",anchor_id:"root",block_id:"a",begin_marker:begin,end_marker:end}});
  const generated=model("whole",{path:"generated.md",ownership:"generated"});
  const state=models=>JSON.stringify({schema:"repo-guard/projection-check/v0",entries:models.map(model=>({state:"retained",model}))});
  put("input.txt","input");put("hybrid.md",old);put("generated.md","# Old\n");put(".repo-guard/projections.json",state([hybrid,generated]));const base=commit();
  put("hybrid.md",newer);put("generated.md","# New\n");const head=commit();
  const p=run(base,head,"--format","json");assert.equal(p.status,0,p.stderr);const r=JSON.parse(p.stdout);
  const f=r.files.find(f=>f.path==="hybrid.md");
  for(const [side,source] of [[f.base,old],[f.head,newer]]){
    assertCoverage(side,Buffer.from(source));assert.equal(side.generatedRegions.length,1);
    const interval=side.generatedRegions[0];assert.equal(interval.start,Buffer.byteLength(manual));
    assert.equal(Buffer.from(source).subarray(interval.start,interval.end).toString(),source.slice(source.indexOf(begin),source.indexOf(end)+end.length));
    assert.match(side.ownership,/not acceptance or freshness/);
    assert.ok(side.bytes-interval.end>0);
  }
  const whole=r.files.find(f=>f.path==="generated.md").head;
  assert.deepEqual(whole.generatedRegions,[{start:0,end:whole.bytes,projectionId:"whole",state:"retained"}]);
  const text=run(base,head).stdout;assert.ok(text.includes("outside declared intervals="));assert.ok(text.includes("not acceptance or freshness"));
  const conflict=model("conflict",{path:"hybrid.md",ownership:"generated"});
  put(".repo-guard/projections.json",state([hybrid,generated,conflict]));put("hybrid.md",newer+"\nconflict\n");const bad=commit();
  const q=run(head,bad,"--format","json");assert.equal(q.status,0,q.stderr);const badFile=JSON.parse(q.stdout).files.find(f=>f.path==="hybrid.md").head;
  assert.match(badFile.ownership,/UNKNOWN/);assert.deepEqual(badFile.generatedRegions,[]);
}));

test("#874 P2-AUD-01 A: relative order of distinct statements is observable",()=>fixture(({put,commit,run})=>{
  put("core.mjs","console.log(1);\nconsole.log(2);\n");const base=commit();
  put("core.mjs","console.log(2);\nconsole.log(1);\n");const head=commit();
  const p=run(base,head,"--format","json","--parser-root",root);assert.equal(p.status,0,p.stderr);
  const r=JSON.parse(p.stdout);
  assert.ok(r.deltas.some(d=>d.kind==="move"&&d.tentative&&d.reason==="relative order changed"),"statement order must not disappear");
  assert.match(run(base,head,"--parser-root",root).stdout,/relative order changed/);
}));
test("#874 P2-AUD-01 B: equal block labels do not establish parent identity",()=>fixture(({put,commit,run})=>{
  put("core.mjs","{function f(){}}\n{}\n");const base=commit();
  put("core.mjs","{}\n{function f(){}}\n");const head=commit();
  const p=run(base,head,"--format","json","--parser-root",root);assert.equal(p.status,0,p.stderr);
  const r=JSON.parse(p.stdout);
  assert.ok(r.deltas.some(d=>d.kind==="move"||d.kind==="UNKNOWN"),"scope movement must not disappear");
  assert.match(run(base,head,"--parser-root",root).stdout,/DELTA (move|UNKNOWN)/);
}));
test("#874 P2-AUD-01 insertion shifts offsets without reordering",()=>fixture(({put,commit,run})=>{
  put("core.mjs","console.log(1);\n{function f(){}}\nconsole.log(2);\n");const base=commit();
  put("core.mjs","console.log(0);\nconsole.log(1);\n{function f(){}}\nconsole.log(2);\n");const head=commit();
  const p=run(base,head,"--format","json","--parser-root",root);assert.equal(p.status,0,p.stderr);
  const r=JSON.parse(p.stdout);assert.deepEqual(r.deltas.map(d=>d.kind),["add"]);
}));
test("#874 P2-AUD-01 ambiguous equal parent labels cannot hide changed membership",()=>fixture(({put,commit,run})=>{
  put("core.mjs","function outer(){ {let a=1;function f(){}} {let b=2;} }\n");const base=commit();
  put("core.mjs","function outer(){ {let a=1;} {let b=2;function f(){}} }\n");const head=commit();
  const p=run(base,head,"--format","json","--parser-root",root);assert.equal(p.status,0,p.stderr);
  const r=JSON.parse(p.stdout);assert.ok(r.deltas.some(d=>d.kind==="UNKNOWN"&&d.path==="core.mjs"||d.kind==="move"&&r.files[0].head.units.some(u=>u.id===d.head&&u.name==="f")));
}));
test("#874 P2-AUD-01 Markdown paragraph reorder and repeated heading scopes",()=>fixture(({put,commit,run})=>{
  put("doc.md","# Root\n\nFirst.\n\nSecond.\n");const base=commit();
  put("doc.md","# Root\n\nSecond.\n\nFirst.\n");const head=commit();
  const r=JSON.parse(run(base,head,"--format","json").stdout);
  assert.ok(r.deltas.some(d=>d.kind==="move"&&d.reason==="relative order changed"));
  put("doc.md","# Same\n\nFirst.\n\n# Same\n\nSecond.\n");const b=commit();
  put("doc.md","# Same\n\nSecond.\n\n# Same\n\nFirst.\n");const h=commit();
  const q=JSON.parse(run(b,h,"--format","json").stdout);
  assert.ok(q.deltas.some(d=>d.kind==="UNKNOWN"||d.kind==="move"));
}));

test("#874 P2-AUD-01 equal blobs in different files are distinct scope occurrences",()=>fixture(({put,commit,run})=>{
  const common="function outer(){function f(){return 1;} return f();}\n";
  put("a.mjs",common);put("b.mjs",common);const base=commit();
  put("a.mjs",common+"console.log(1);\n");put("b.mjs","console.log(2);\n"+common);const head=commit();
  const p=run(base,head,"--format","json","--parser-root",root);assert.equal(p.status,0,p.stderr);
  const r=JSON.parse(p.stdout);assert.deepEqual(r.deltas.map(d=>d.kind),["add","add"]);
  assert.notEqual(r.files[0].base.units.find(u=>u.name==="f").id,r.files[1].base.units.find(u=>u.name==="f").id);
}));

const reqPath=id=>"requirements/"+id+".rg.json";
const req=(id,relations,normative="obligation "+id,lifecycle={accepted:false,current:false,published:false})=>JSON.stringify({format:"repo-guard/requirement-v1",id,normative,lifecycle,relations});
const link=(predicate,target)=>({predicates:[predicate],target});
const docRef={kind:"document",path:"data.json",pointer:"/stable"};
const artifact=path=>({kind:"artifact",path});
function grounds(run,b,h,...args){
  const p=run(b,h,"--format","json",...args);assert.equal(p.status,0,p.stderr);
  const r=JSON.parse(p.stdout);assert.ok(r.grounds,"native grounds must be visible");return r.grounds;
}
test("#874 slice 2 W07/W08: unchanged durable target, alternative and last declared loss",()=>fixture(({put,commit,run})=>{
  put("data.json",'{"stable":7,"other":8}');put(reqPath("A"),req("A",[link("implemented_by",docRef)]));
  put(reqPath("B"),req("B",[link("implemented_by",docRef)]));const base=commit();
  put(reqPath("A"),req("A",[]));const middle=commit();
  const a=grounds(run,base,middle).targets.find(x=>x.target.kind==="document"&&x.target.pointer==="/stable"&&x.role==="implemented_by");
  assert.equal(a.status,"ALTERNATIVE_DECLARED_REMAINS");assert.equal(a.targetChanged,false);
  assert.deepEqual(a.removed.map(x=>x.requirement),["A"]);assert.deepEqual(a.head.map(x=>x.requirement),["B"]);
  put(reqPath("B"),req("B",[]));const head=commit();
  const b=grounds(run,middle,head).targets.find(x=>x.target.kind==="document"&&x.target.pointer==="/stable"&&x.role==="implemented_by");
  assert.equal(b.status,"REVIEW_LAST_DECLARED_LOST");assert.equal(b.targetChanged,false);assert.equal(b.head.length,0);
  assert.equal(b.headResolution,"RESOLVED");assert.match(run(middle,head).stdout,/REVIEW_LAST_DECLARED_LOST/);
}));
test("#874 slice 2: roles, native source changes and scope are not semantic authority",()=>fixture(({put,commit,run})=>{
  put("core.mjs","export function f(){return 1;}\n");put("data.json",'{"stable":7,"other":8}');
  put(reqPath("A"),req("A",[link("implemented_by",artifact("core.mjs")),link("implemented_by",docRef)]));
  put(reqPath("B"),req("B",[link("documents",docRef),link("verified_by",artifact("core.mjs"))]));const base=commit();
  put(reqPath("A"),req("A",[link("implemented_by",artifact("core.mjs")),link("implemented_by",{...docRef,pointer:"/other"})],"changed obligation A"));
  put("core.mjs","export function f(){return 1;}\nfunction spare(){return 42;}\nspare();\n");const head=commit();
  const g=grounds(run,base,head,"--parser-root",root),old=g.targets.find(x=>x.target.pointer==="/stable"&&x.role==="implemented_by");
  assert.equal(old.status,"REVIEW_LAST_DECLARED_LOST");
  assert.ok(g.targets.some(x=>x.target.pointer==="/stable"&&x.role==="documents"&&x.head.some(y=>y.requirement==="B")));
  const r=g.requirements.find(x=>x.id==="A");assert.ok(r.changes.includes("normative"));assert.ok(r.changes.includes("relations"));
  assert.equal(r.base.normative,"obligation A");assert.equal(r.head.normative,"changed obligation A");
  const file=g.targets.find(x=>x.target.path==="core.mjs"&&x.role==="implemented_by");
  assert.equal(file.scope,"file");assert.equal(file.purpose,"UNKNOWN");assert.equal(file.head[0].authority,"UNKNOWN");
  assert.equal(file.head[0].lifecycle.accepted,false);
  assert.match(run(base,head,"--parser-root",root).stdout,/intra-content purpose UNKNOWN/);
}));

test("#874 slice 2 incomplete graph, cycles and unresolved addresses never imply last-ground loss",()=>fixture(({put,commit,run})=>{
  put("data.json",'{"stable":7}');put(reqPath("A"),req("A",[link("implemented_by",docRef)]));const base=commit();
  put(reqPath("A"),req("A",[]));put(reqPath("broken"),"{not json");const h=commit();
  let g=grounds(run,base,h);assert.equal(g.head.complete,false);
  assert.equal(g.targets.find(x=>x.target.pointer==="/stable").status,"UNKNOWN");
  assert.ok(g.head.native.length);
  put(reqPath("broken"),req("C",[link("derives_from",{kind:"requirement",id:"D"})]));
  put(reqPath("D"),req("D",[link("derives_from",{kind:"requirement",id:"C"})]));const cycle=commit();
  g=grounds(run,base,cycle);assert.equal(g.head.complete,false);assert.deepEqual(g.head.unrooted,["C","D"]);
  assert.equal(g.targets.find(x=>x.target.pointer==="/stable").status,"UNKNOWN");
  assert.ok(g.targets.filter(x=>x.role==="derives_from").every(x=>x.status==="UNKNOWN"));
  put(reqPath("broken"),req("C",[]));put(reqPath("D"),req("D",[]));put("data.json",'{"other":7}');const missing=commit();
  g=grounds(run,base,missing);const x=g.targets.find(x=>x.target.pointer==="/stable");
  assert.equal(x.status,"UNKNOWN");assert.match(x.headResolution,/missing_fragment/);
}));
test("#874 slice 2 W19/W26: retained license, new declared root and role changes are not acceptance",()=>fixture(({put,commit,run})=>{
  put("LICENSE","original license terms\n");put("core.mjs","function f(){}\n");put(reqPath("A"),req("A",[link("requires",artifact("LICENSE")),link("implemented_by",artifact("core.mjs"))]));
  put(reqPath("B"),req("B",[link("requires",artifact("LICENSE"))]));const base=commit();
  put(reqPath("A"),req("A",[link("verified_by",artifact("core.mjs"))]));
  put(reqPath("C"),req("C",[link("implemented_by",artifact("core.mjs"))],"candidate-created reason",{accepted:true,current:true,published:true}));const head=commit();
  const g=grounds(run,base,head);
  const license=g.targets.find(x=>x.target.path==="LICENSE"&&x.role==="requires");
  assert.equal(license.status,"ALTERNATIVE_DECLARED_REMAINS");assert.equal(license.targetChanged,false);
  assert.deepEqual(license.retained.map(x=>x.requirement),["B"]);
  const implementation=g.targets.find(x=>x.target.path==="core.mjs"&&x.role==="implemented_by");
  assert.equal(implementation.status,"DECLARED_REPLACED");
  assert.equal(implementation.head[0].authority,"UNKNOWN");
  assert.equal(implementation.head[0].structuralRoot,true);
  assert.equal(implementation.head[0].lifecycle.accepted,true);
  assert.ok(g.targets.some(x=>x.role==="verified_by"&&x.status==="DECLARED_ADDED"));
  assert.equal(g.requirements.find(x=>x.id==="C").head.authority,"UNKNOWN");
}));
test("#874 slice 2 collection and generation are typed provenance, not interchangeable authority",()=>fixture(({put,commit,run})=>{
  put("list.json",JSON.stringify({schema:"repo-guard/resource-collection/v0",members:["member.txt"]}));
  put("member.txt","shared");put("source.txt","source");put("output.txt","output");
  const collection={...link("implemented_by",artifact("list.json")),collection:true};
  const generates={source:artifact("source.txt"),predicates:["generates"],target:artifact("output.txt")};
  put(reqPath("A"),req("A",[collection,link("requires",artifact("source.txt")),generates]));
  put(reqPath("B"),req("B",[link("implemented_by",artifact("member.txt"))]));const base=commit();
  put("list.json",JSON.stringify({schema:"repo-guard/resource-collection/v0",members:[]}));
  put(reqPath("A"),req("A",[collection,link("requires",artifact("source.txt"))]));const head=commit();
  const g=grounds(run,base,head);
  const m=g.targets.find(x=>x.target.path==="member.txt"&&x.role==="implemented_by");
  assert.equal(m.status,"ALTERNATIVE_DECLARED_REMAINS");assert.equal(m.removed[0].via,"list.json");assert.equal(m.retained[0].requirement,"B");
  const output=g.targets.find(x=>x.target.path==="output.txt"&&x.role==="generates");
  assert.equal(output.status,"DECLARED_REMOVED");assert.equal(output.base[0].source.path,"source.txt");
  assert.equal(output.purpose,"UNKNOWN");
}));
test("#874 slice 2 exact fragment value vs whole blob, external facts and lifecycle",()=>fixture(({put,commit,run})=>{
  put("data.json",'{"stable":7,"other":8}');
  const external={kind:"external_document",repository:"other/repo",revision:"a".repeat(40),path:"doc.json",pointer:"/stable"};
  put(reqPath("A"),req("A",[link("documents",docRef),link("documents",external)]));const base=commit();
  put("data.json",'{"stable":7,"other":9}');put(reqPath("A"),req("A",[link("documents",docRef),link("documents",external)],"obligation A",{accepted:true,current:false,published:false}));const head=commit();
  const g=grounds(run,base,head);
  const local=g.targets.find(x=>x.target.kind==="document");
  assert.equal(local.targetChanged,false);assert.notEqual(local.baseObject,local.headObject);
  const ext=g.targets.find(x=>x.target.kind==="external_document");assert.equal(ext.status,"UNKNOWN");
  assert.equal(ext.headRevision,external.revision);
  const a=g.requirements.find(x=>x.id==="A");assert.ok(a.changes.includes("lifecycle"));assert.ok(!a.changes.includes("normative"));
}));
test("#874 slice 2 self-host: real RepoGuard README and JS, exact check remains green",()=>fixture(({dir,git,put,commit,run})=>{
  git("fetch","--depth=1",root,"HEAD");git("checkout","--detach","FETCH_HEAD");
  const regenerate=()=>{
    const outputs=renderDocumentation(dir);
    put("README.md",outputs["repo-guard.docs.readme"]);put("docs/cli-reference.md",outputs["repo-guard.docs.cli-reference"]);
    put(".repo-guard/projections.json",JSON.stringify(expectedProjectionState(dir,outputs),null,2)+"\n");
    assert.equal(verifyDocumentation(dir),true);
  };
  regenerate();
  const base=git("status","--porcelain")?commit():git("rev-parse","HEAD");
  const jsPath="scripts/self-host-docs.mjs",js=readFileSync(join(dir,jsPath),"utf8");
  const formatted=js.replace("export function renderDocumentation(root=moduleRoot){","export function renderDocumentation(root = moduleRoot) {");
  assert.notEqual(formatted,js);
  put(jsPath,formatted+"\nfunction slice2UnusedWitness(){return 42;}\n");
  const model=JSON.parse(readFileSync(join(dir,".repo-guard/readme-model.json"),"utf8"));
  model.readme.intro+=" Review-content self-host witness.";
  put(".repo-guard/readme-model.json",JSON.stringify(model,null,2)+"\n");
  const tsPath="src/snapshot-transition.mts";put(tsPath,readFileSync(join(dir,tsPath),"utf8")+"\n// Slice 2 unsupported TS witness.\n");
  regenerate();const head=commit();
  const old=spawnSync(process.execPath,[cli,"--repo-root",dir,"check","--base",base,"--head",head,"--format","summary"],{cwd:dir,encoding:"utf8"});
  assert.equal(old.status,0,old.stdout+old.stderr);assert.match(old.stdout,/RepoGuard check: GREEN/);
  const p=run(base,head,"--format","json","--parser-root",root);assert.equal(p.status,0,p.stderr);const r=JSON.parse(p.stdout);
  const f=r.files.find(x=>x.path===jsPath),w=f.head.units.find(u=>u.name==="slice2UnusedWitness");
  assert.ok(r.deltas.some(d=>d.kind==="add"&&d.head===w.id));
  const formattedUnit=f.head.units.find(u=>u.name==="renderDocumentation");
  assert.ok(r.deltas.some(d=>d.kind==="format"&&d.head===formattedUnit.id));
  assert.equal(r.files.find(x=>x.path===tsPath).head.status,"UNKNOWN");
  assert.ok(r.files.find(x=>x.path==="README.md").head.generatedRegions.length);
  const basis=r.grounds.files.find(x=>x.path===jsPath);assert.ok(basis.headOwners.length);assert.equal(basis.intraContentPurpose,"UNKNOWN");
  assert.equal(git("status","--porcelain"),"");assert.equal(run(base,head,"--format","json","--parser-root",root).stdout,p.stdout);
  console.log("SELF_HOST_SLICE2 "+JSON.stringify({base,baseTree:git("rev-parse",base+"^{tree}"),head,headTree:git("rev-parse",head+"^{tree}"),oldCheck:old.stdout.trim(),fileBasis:basis,added:w.name,format:formattedUnit.name,readme:"declared generated",typescript:"UNKNOWN",targets:r.grounds.targets.length}));
}));

test("#874 slice 2 missing non-provenance requirement target makes local index incomplete",()=>fixture(({dir,put,commit,run})=>{
  put("data.json",'{"stable":7}');put(reqPath("A"),req("A",[link("implemented_by",docRef)]));const base=commit();
  put(reqPath("A"),req("A",[]));put(reqPath("C"),req("C",[link("depends_on",{kind:"requirement",id:"missing"})]));put("constructor","unowned path");
  const head=commit(),g=grounds(run,base,head);
  assert.equal(g.head.complete,false);assert.ok(g.head.unresolved.some(x=>x.target.id==="missing"));
  assert.equal(g.targets.find(x=>x.target.pointer==="/stable").status,"UNKNOWN");
  assert.deepEqual(g.files.find(x=>x.path==="constructor").headOwners,[]);
  const old=spawnSync(process.execPath,[cli,"--repo-root",dir,"check","--base",base,"--head",head,"--format","summary"],{cwd:dir,encoding:"utf8"});
  assert.equal(old.status,1);assert.match(old.stdout,/RepoGuard check: RED/);assert.doesNotMatch(old.stderr,/not iterable/);
}));

test("#874 integral: cached equal blobs keep distinct side/path scopes including empty blocks",()=>fixture(({put,git,commit,run})=>{
  const before="{function f(){}}\n{}\n",after="{}\n{function f(){}}\n";
  put("a.mjs",before);put("b.mjs",before);const base=commit();
  put("a.mjs",after);put("b.mjs",after);const head=commit();
  const r=JSON.parse(run(base,head,"--format","json","--parser-root",root).stdout);
  for(const file of r.files){
    assert.ok(r.deltas.some(d=>d.kind==="move"&&file.head.units.some(u=>u.id===d.head)));
    assert.ok(file.head.units.every(u=>!r.files.filter(f=>f!==file).some(f=>f.head.units.some(v=>v.id===u.id))));
  }
  git("update-index","--chmod=+x","a.mjs");git("-c","user.name=Review","-c","user.email=review@example.invalid","-c","commit.gpgsign=false","commit","-qm","mode");const mode=git("rev-parse","HEAD");
  const m=JSON.parse(run(head,mode,"--format","json","--parser-root",root).stdout);
  assert.equal(m.files[0].kind,"mode_change");assert.equal(m.deltas.length,0);
}));
test("#874 integral: compact text lists unchanged affected targets without repeated provenance",()=>fixture(({put,commit,run})=>{
  const paths=Array.from({length:20},(_,i)=>"data-"+String(i).padStart(2,"0")+".txt");
  for(const path of paths)put(path,"stable");
  const relations=paths.map(path=>link("implemented_by",artifact(path)));
  put(reqPath("A"),req("A",relations));const base=commit();
  put(reqPath("A"),req("A",relations,"new obligation A"));const head=commit();
  const g=grounds(run,base,head);
  const unchanged=g.targets.filter(x=>x.targetChanged===false&&x.status==="REVIEW_AFFECTED");
  assert.equal(unchanged.length,20);
  const txt=run(base,head).stdout;
  assert.equal(txt.split("\n").filter(l=>l.startsWith("GROUND REVIEW_AFFECTED implemented_by")).length,1);
  assert.match(txt,/unchanged resolved targets=20/);
  for(const path of paths)assert.ok(txt.includes(JSON.stringify(artifact(path))));
  assert.match(txt,/FILE BASIS unchanged owner sets on 20 unchanged target paths/);
  assert.match(txt,/intra-content purpose UNKNOWN/);
  assert.match(txt,/new obligation A/);
  assert.equal(run(base,head).stdout,txt);
}));

test("#877 summary: exact requirement fields, unchanged targets, unpaired paragraphs and UNKNOWN",()=>fixture(({put,commit,run})=>{
  put("doc.md","# Root\n\nOld paragraph.\n");
  put("unparsed.cjs","module.exports=1;");
  put("data.json",'{"stable":7}');
  put(reqPath("A"),req("A",[link("implemented_by",docRef)],"old obligation"));
  put(reqPath("B"),req("B",[link("implemented_by",docRef)]));const base=commit();
  put("doc.md","# Root\n\nNew paragraph.\n");put("unparsed.cjs","module.exports=2;");
  put(reqPath("A"),req("A",[link("implemented_by",docRef)],"new obligation"));const head=commit();
  const r=JSON.parse(run(base,head,"--format","json").stdout);
  const x=run(base,head,"--format","summary");assert.equal(x.status,0,x.stderr);
  assert.ok(x.stdout.includes(base)&&x.stdout.includes(head));
  assert.match(x.stdout,/REQUIREMENT "A".*normative.*relations unchanged/);
  assert.ok(x.stdout.includes(JSON.stringify(reqPath("A"))));
  assert.match(x.stdout,/Markdown paragraphs: add=1 delete=1; documents=1; not paired/);
  assert.match(x.stdout,/UNKNOWN: /);assert.match(x.stdout,/unknown sides=/);
  assert.ok(x.stdout.includes("--format text")&&x.stdout.includes("--format json"));
  assert.equal(run(base,head,"--format","summary").stdout,x.stdout);
  assert.equal(run(base,head).stdout,run(base,head,"--format","text").stdout);
  assert.equal(r.deltas.filter(d=>d.kind==="add").length,1);
}));
test("#877 summary: last, alternative, incomplete index and empty observation remain distinct",()=>fixture(({put,commit,run})=>{
  put("data.json",'{"stable":7}');put(reqPath("A"),req("A",[link("implemented_by",docRef)]));
  put(reqPath("B"),req("B",[link("implemented_by",docRef)]));const base=commit();
  put(reqPath("A"),req("A",[]));const middle=commit();
  const summary=(b,h)=>{const x=run(b,h,"--format","summary");assert.equal(x.status,0,x.stderr);return x.stdout;};
  assert.match(summary(base,middle),/ALTERNATIVE_DECLARED_REMAINS.*implemented_by.*\/stable/);
  put(reqPath("B"),req("B",[]));const head=commit();
  assert.match(summary(middle,head),/REVIEW_LAST_DECLARED_LOST.*implemented_by.*\/stable/);
  put(reqPath("broken"),"{not json");const bad=commit();
  const txt=summary(middle,bad);
  assert.match(txt,/HEAD incomplete/);assert.doesNotMatch(txt,/GROUND REVIEW_LAST_DECLARED_LOST /);
  assert.match(summary(head,head),/not a completeness or semantic verdict/);
}));

test("#877 cjs: extension overrides module package, top-level return, UTF-8 nested occurrence and new file",()=>fixture(({dir,git,put,commit,run})=>{
  put("package.json",'{"type":"module"}');
  const before="// 😀 кириллица\r\nthrow Error('must never execute');\r\nfunction outer(){function inner(){return 1;} return inner();}\r\nreturn;\r\n";
  const after=before.replace("return 1;","return 2;");
  put("core.cjs",before);const base=commit();
  put("core.cjs",after);put("new.cjs","module.exports = function added(){return 7;};\n");const head=commit();
  const p=run(base,head,"--format","json","--parser-root",root);assert.equal(p.status,0,p.stderr);const r=JSON.parse(p.stdout);
  const f=r.files.find(x=>x.path==="core.cjs");
  for(const [side,source] of [[f.base,before],[f.head,after]]){
    assert.equal(side.profile,"javascript-commonjs");assert.equal(side.status,"OBSERVED");assertCoverage(side,Buffer.from(source));
    const u=side.units.find(x=>x.name==="inner");assert.ok(u);assert.ok(u.parents.some(p=>p.includes("outer")));
    assert.match(Buffer.from(source).subarray(u.start,u.end).toString(),/^function inner\(\)\{return [12];\}$/);
  }
  assert.ok(r.deltas.some(d=>d.kind==="modify"&&f.head.units.some(u=>u.id===d.head&&u.name==="inner")));
  const added=r.files.find(x=>x.path==="new.cjs");assert.equal(added.base,null);assert.equal(added.kind,"add");
  assert.ok(r.deltas.some(d=>d.kind==="add"&&added.head.units.some(u=>u.id===d.head&&u.name==="added")));
  assert.equal(run(base,head,"--format","json","--parser-root",root).stdout,p.stdout);assert.equal(git("status","--porcelain"),"");
}));
test("#877 cjs: invalid syntax, static import and missing or candidate parser stay UNKNOWN",()=>fixture(({dir,put,commit,run})=>{
  put("seed.txt","seed");const base=commit();
  put("good.cjs","return;\n");put("esm.cjs","import x from 'x';\n");put("bad.cjs","function {\n");
  put("node_modules/acorn/dist/acorn.js","throw Error('candidate parser executed');");
  put("node_modules/acorn/package.json",'{"version":"8.19.0"}');put("package-lock.json",'{}');const head=commit();
  const get=(...args)=>{const p=run(base,head,"--format","json",...args);assert.equal(p.status,0,p.stderr);return JSON.parse(p.stdout);};
  const r=get("--parser-root",root);assert.equal(r.files.find(f=>f.path==="good.cjs").head.profile,"javascript-commonjs");assert.equal(r.files.find(f=>f.path==="good.cjs").head.status,"OBSERVED");
  for(const path of ["esm.cjs","bad.cjs"]){const side=r.files.find(f=>f.path===path).head;assert.equal(side.profile,"javascript-commonjs");assert.equal(side.status,"UNKNOWN");assert.equal(side.residualBytes,side.bytes);assert.match(side.notes.join(" "),/Acorn parse failed/);}
  for(const args of [[],["--parser-root",dir]]){const q=get(...args);assert.match(q.parser,/UNKNOWN/);for(const path of ["good.cjs","esm.cjs","bad.cjs"]){const side=q.files.find(f=>f.path===path).head;assert.equal(side.status,"UNKNOWN");assert.equal(side.residualBytes,side.bytes);assert.equal(side.units.length,0);}}
}));
