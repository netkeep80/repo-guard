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
