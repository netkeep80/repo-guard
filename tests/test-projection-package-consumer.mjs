import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const repoRoot = resolve(".");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const tempRoot = mkdtempSync(join(tmpdir(), "repo-guard-projection-package-"));

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
  });
  if (result.error) throw result.error;
  return result;
}

try {
  const packed = run(npm, [
    "pack",
    "--ignore-scripts",
    "--json",
    "--pack-destination",
    tempRoot,
  ]);
  assert.equal(
    packed.status,
    0,
    `npm pack failed:\n${packed.stdout}\n${packed.stderr}`,
  );

  const packResult = JSON.parse(packed.stdout);
  assert.equal(packResult.length, 1, "npm pack must produce exactly one artifact");
  const tarball = join(tempRoot, packResult[0].filename);

  const consumerRoot = join(tempRoot, "consumer");
  const installed = run(
    npm,
    [
      "install",
      "--prefix",
      consumerRoot,
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      tarball,
    ],
  );
  assert.equal(
    installed.status,
    0,
    `package install failed:\n${installed.stdout}\n${installed.stderr}`,
  );

  // RG-10: the actual installed tarball contains and delivers the exact tracked skill.
  const skillPrefix = ".agents/skills/repo-guard-requirements/";
  const trackedResult = run("git", ["ls-files", "--", skillPrefix]);
  assert.equal(trackedResult.status, 0, trackedResult.stderr);
  const skillPaths = trackedResult.stdout.trim().split("\n").sort();
  assert.ok(skillPaths.includes(skillPrefix + "SKILL.md"));
  assert.deepEqual(packResult[0].files.map(file => file.path).filter(path => path.startsWith(skillPrefix)).sort(), skillPaths);
  const installedRoot = join(consumerRoot, "node_modules", "repo-guard");
  const subject = join(tempRoot, "skill-consumer");
  mkdirSync(subject);
  const initialized = run("git", ["init", "-q", "-b", "main"], {cwd: subject});
  assert.equal(initialized.status, 0, initialized.stderr);
  const delivered = run(process.execPath, [join(installedRoot, "dist/repo-guard.mjs"), "--repo-root", subject, "sync-skill"]);
  assert.equal(delivered.status, 0, delivered.stderr);
  for (const path of skillPaths) {
    assert.deepEqual(readFileSync(join(installedRoot,path)), readFileSync(join(repoRoot,path)));
    assert.deepEqual(readFileSync(join(subject,path)), readFileSync(join(repoRoot,path)));
  }
  const replay = run(process.execPath, [join(installedRoot, "dist/repo-guard.mjs"), "--repo-root", subject, "sync-skill"]);
  assert.equal(replay.status, 0, replay.stderr);
  assert.match(replay.stdout, /unchanged/);
  console.log("RG-10 packed skill delivery passed.");

  writeFileSync(
    join(consumerRoot, "package.json"),
    JSON.stringify({ type: "module" }, null, 2) + "\n",
  );
  writeFileSync(
    join(consumerRoot, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
          skipLibCheck: false,
        },
        include: ["consumer.mts"],
      },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(
    join(consumerRoot, "consumer.mts"),
    [
      'import {',
      '  analyzeProjectionCurrent,',
      '  analyzeProjectionOwnership,',
      '  evaluateProjectionCheck,',
      '  insertMarkdownChild,',
      '  listMarkdownSections,',
      '  normalizeProjectionModel,',
      '  type ProjectionCurrentGeneratorIdentity,',
      '  type ProjectionModel,',
      '  type ProjectionOwnershipReport,',
      '} from "repo-guard/dist/projection-api.mjs";',
      '',
      'const model: ProjectionModel = normalizeProjectionModel({',
      '  schema: "repo-guard/projection-model/v0",',
      '  id: "consumer.package.surface",',
      '  sources: [],',
      '  target: { path: "README.md", ownership: "generated" },',
      '  generator: { contract_id: "consumer/v1" },',
      '  required_evidence: [],',
      '});',
      'const sections = listMarkdownSections("# Title\\n");',
      'const inserted = insertMarkdownChild({',
      '  source: \'<a id="root"></a>\\n# Root\\n\',',
      '  mode: "hybrid",',
      '  parentAnchorId: "root",',
      '  child: { anchorId: "child", title: "Child" },',
      '  options: { transparentOwnedBlocks: [] },',
      '});',
      'const currentGenerator: ProjectionCurrentGeneratorIdentity = {',
      '  tool_identity: "consumer@1",',
      '  configuration_digest: "0".repeat(64),',
      '};',
      'const ownership: ProjectionOwnershipReport = analyzeProjectionOwnership({',
      '  live: [],',
      '  readHead: () => null,',
      '});',
      'void analyzeProjectionCurrent;',
      'void evaluateProjectionCheck;',
      'void currentGenerator;',
      'void ownership;',
      'void model;',
      'void sections;',
      'void inserted;',
      '',
    ].join("\n"),
  );

  const compiler = resolve(repoRoot, "node_modules", "typescript", "bin", "tsc");
  const checked = run(
    process.execPath,
    [compiler, "--project", join(consumerRoot, "tsconfig.json")],
    { cwd: consumerRoot },
  );

  assert.equal(
    checked.status,
    0,
    [
      "packed repo-guard must be directly consumable by strict NodeNext TypeScript",
      checked.stdout,
      checked.stderr,
    ].join("\n"),
  );

  console.log("Projection package consumer surface passed.");
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
