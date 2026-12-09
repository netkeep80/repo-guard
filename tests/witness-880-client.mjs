// Explicit external acceptance witness; run manually with GitHub/npm network access, not in regular CI.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
const root=resolve(dirname(fileURLToPath(import.meta.url)),"..");
const temp=mkdtempSync(join(tmpdir(),"rg-880-external-"));
const aes="865794e51fe34ff2c7838ae691ab10d9cfa246e3";
const oldPin="b5510bd75bd99ee630f18fda863df349196358aa";
const oldTree="286c71ecad5ab538c832a76f81f2477b0ce6a289";
const skill=".agents/skills/repo-guard-requirements";
const run=(cmd,args,cwd=root,options={})=>execFileSync(cmd,args,{cwd,encoding:"utf8",timeout:120000,maxBuffer:16*1024*1024,...options}).trim();
const git=(cwd,...args)=>run("git",args,cwd);
const cli=(subject,...args)=>run(process.execPath,[join(root,"dist/repo-guard.mjs"),"--repo-root",subject,...args],root);
const put=(dir,path,text)=>{const file=join(dir,path);mkdirSync(dirname(file),{recursive:true});writeFileSync(file,text);};
const head=process.env.GITHUB_EVENT_PATH?JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH,"utf8")).pull_request?.head?.sha||git(root,"rev-parse","HEAD"):git(root,"rev-parse","HEAD");
const tree=git(root,"rev-parse",head+"^{tree}");
assert.equal(tree,git(root,"rev-parse","HEAD^{tree}"));
try {
  const subject=join(temp,"subject"),old=join(temp,"old-toolchain"),clone=join(temp,"clean-clone");
  mkdirSync(subject);
  git(subject,"init","-q");git(subject,"config","core.autocrlf","false");
  git(subject,"remote","add","origin","https://github.com/netkeep80/aes-studio.git");
  git(subject,"fetch","--depth=1","origin",aes);git(subject,"checkout","-q","--detach","FETCH_HEAD");
  assert.equal(git(subject,"rev-parse","HEAD"),aes);
  assert.equal(git(subject,"status","--porcelain=v1"),"");
  console.log("AES frozen BASE",aes,git(subject,"rev-parse","HEAD^{tree}"));
  console.log(cli(subject,"check","--base",aes,"--head",aes,"--format","summary"));
  git(temp,"clone","-q","--no-checkout",root,old);git(old,"-c","core.autocrlf=false","checkout","-q","--detach",oldPin);
  assert.equal(git(old,"rev-parse","HEAD^{tree}"),oldTree);
  console.log(cli(subject,"sync-skill","--previous-root",old));
  const workflow=".github/workflows/repo-guard.yml";
  const oldWorkflow=readFileSync(join(subject,workflow),"utf8");assert.ok(oldWorkflow.includes(oldPin)&&oldWorkflow.includes(oldTree));
  put(subject,workflow,oldWorkflow.replaceAll(oldPin,head).replaceAll(oldTree,tree));
  const governance="requirements/ST-GOV-01.rg.yaml";
  const oldGovernance=readFileSync(join(subject,governance),"utf8");assert.ok(oldGovernance.includes(oldPin)&&oldGovernance.includes("6.2.0"));
  put(subject,governance,oldGovernance.replaceAll(oldPin,head).replaceAll("6.2.0","6.3.0"));
  const skillFiles=git(root,"ls-files","--",skill).split("\n");
  const child=["format: repo-guard/requirement-v1","id: ST-GOV-SKILL-01","normative: "+JSON.stringify("При обновлении закреплённого RepoGuard в том же изменении поставляется его проектный скил; в чистом клоне весь комплект побайтово совпадает с выбранной поставкой."),"relations:","  - predicates: [derives_from]","    target: {kind: requirement, id: ST-GOV-01}",...skillFiles.flatMap(path=>["  - predicates: [requires]","    target: {kind: artifact, path: "+JSON.stringify(path)+"}"]),""]; 
  put(subject,"requirements/ST-GOV-SKILL-01.rg.yaml",child.join("\n"));
  git(subject,"add","-A");git(subject,"-c","user.name=Acceptance witness","-c","user.email=witness@example.invalid","commit","-qm","isolated skill delivery candidate");
  const consumerHead=git(subject,"rev-parse","HEAD");
  console.log("AES isolated HEAD",consumerHead,git(subject,"rev-parse","HEAD^{tree}"));
  console.log(cli(subject,"check","--base",aes,"--head",consumerHead,"--format","summary"));
  assert.match(cli(subject,"sync-skill","--previous-root",old),/unchanged/);
  git(temp,"-c","core.autocrlf=false","clone","-q",subject,clone);
  assert.equal(git(clone,"status","--porcelain=v1"),"");
  for(const path of skillFiles)assert.deepEqual(readFileSync(join(clone,path)),readFileSync(join(root,path)));
  console.log("AES clean clone exact skill bytes PASS",skillFiles);
  const installed=join(temp,"client"),home=join(temp,"home"),codexHome=join(home,".codex");
  mkdirSync(codexHome,{recursive:true});
  // Explicit trust only for the isolated consumer, no user configuration or API keys.
  put(codexHome,"config.toml","[projects."+JSON.stringify(clone)+"]\ntrust_level = \"trusted\"\n");
  const npm=process.platform==="win32"?"npm.cmd":"npm";
  run(npm,["install","--prefix",installed,"--ignore-scripts","--no-audit","--no-fund","@openai/codex@0.175.0"],root);
  const bin=join(installed,"node_modules","@openai","codex","bin","codex.js");
  const env={PATH:process.env.PATH,HOME:home,USERPROFILE:home,CODEX_HOME:codexHome};
  const version=run(process.execPath,[bin,"--version"],clone,{env});
  assert.match(version,/0\.175\.0/);console.log("Codex client",version);
  const expected=realpathSync(join(clone,skill,"SKILL.md"));
  const cwds=[realpathSync(clone),realpathSync(join(clone,"designer"))];
  await new Promise((ok,fail)=>{
    const proc=spawn(process.execPath,[bin,"app-server","--listen","stdio://"],{cwd:clone,env,stdio:["pipe","pipe","pipe"]});
    let stderr="",done=false;
    const rl=createInterface({input:proc.stdout});
    const finish=(error)=>{if(done)return;done=true;clearTimeout(timer);rl.close();proc.stdin.destroy();proc.kill();error?fail(error):ok();};
    const timer=setTimeout(()=>finish(new Error("Codex discovery timeout: "+stderr.slice(-2000))),45000);
    proc.stderr.on("data",chunk=>{stderr=(stderr+chunk.toString()).slice(-8000);});
    proc.on("error",finish);proc.on("exit",code=>{if(!done)finish(new Error("Codex app-server exited "+code+": "+stderr.slice(-2000)));});
    proc.stdin.on("error",finish);
    const send=message=>proc.stdin.write(JSON.stringify(message)+"\n");
    rl.on("line",line=>{try{
      const message=JSON.parse(line);
      if(message.error&&(message.id===0||message.id===1))throw new Error(JSON.stringify(message.error));
      if(message.id===0){assert.ok(message.result);send({method:"initialized",params:{}});send({method:"skills/list",id:1,params:{cwds,forceReload:true}});}
      if(message.id===1){
        const data=message.result.data;assert.equal(data.length,2);
        for(const cwd of cwds){
          const row=data.find(value=>value.cwd===cwd);assert.ok(row,JSON.stringify(data));
          const found=row.skills.filter(value=>value.name==="repo-guard-requirements");
          assert.equal(found.length,1,JSON.stringify(row));
          assert.equal(found[0].enabled,true);assert.equal(realpathSync(found[0].path),expected);
          console.log("CODEX_SKILL_DISCOVERY",JSON.stringify({cwd,name:found[0].name,path:found[0].path,enabled:found[0].enabled,scope:found[0].scope}));
        }
        finish();
      }
    }catch(error){finish(error);}});
    send({method:"initialize",id:0,params:{clientInfo:{name:"repo_guard_witness",title:"RepoGuard acceptance witness",version:"1"}}});
  });
  console.log("RG-10 real Codex discovery PASS; model invocation NOT_RUN (isolated unauthenticated profile)");
}finally{rmSync(temp,{recursive:true,force:true});}
