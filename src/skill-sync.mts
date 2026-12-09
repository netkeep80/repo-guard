import { lstatSync, realpathSync, readdirSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, renameSync, unlinkSync, rmdirSync, rmSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { readFileBytesAtRef, runGit } from "./git.mjs";
const skillPath = ".agents/skills/repo-guard-requirements";
type Tree = Map<string, Buffer | null>;
function stat(path: string) {
    try {
        return lstatSync(path);
    }
    catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
            return undefined;
        }
        throw error;
    }
}
function directory(path: string) {
    const info = stat(path);
    if (info && !info.isDirectory()) {
        throw new Error("skill path is not a directory: " + path);
    }
    return info;
}
function location(root: string) {
    let path = root;
    for (const component of skillPath.split("/")) {
        path = join(path, component);
        directory(path);
    }
    return path;
}
function snapshot(root: string): Tree {
    const result = new Map<string, Buffer | null>();
    function visit(folder: string, prefix: string) {
        for (const name of readdirSync(folder).sort()) {
            const path = join(folder, name);
            const key = prefix + name;
            const info = lstatSync(path);
            if (info.isDirectory()) {
                result.set(key, null);
                visit(path, key + "/");
            }
            else if (info.isFile()) {
                result.set(key, readFileSync(path));
            }
            else {
                throw new Error("unsupported skill path: " + path);
            }
        }
    }
    if (directory(root)) {
        visit(root, "");
    }
    return result;
}
function equal(left: Buffer | null | undefined, right: Buffer | null | undefined) {
    return left === right || (Buffer.isBuffer(left) && Buffer.isBuffer(right) && left.equals(right));
}
function sameTree(left: Tree, right: Tree) {
    return left.size === right.size && [...left].every(([key, value]) => equal(value, right.get(key)));
}
function source(root: string, required: boolean) {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    if (pkg.name !== "repo-guard") {
        throw new Error("not a RepoGuard distribution: " + root);
    }
    const files = snapshot(location(root));
    if ((required || files.size > 0) && !Buffer.isBuffer(files.get("SKILL.md"))) {
        throw new Error("missing skill manifest: " + join(root, skillPath, "SKILL.md"));
    }
    const folded = new Set<string>();
    for (const path of files.keys()) {
        const key = path.toLowerCase();
        if (folded.has(key)) {
            throw new Error("case-colliding skill path: " + path);
        }
        folded.add(key);
    }
    return files;
}
function checkPrevious(current: Tree, previous: Tree, next: Tree, target: string) {
    for (const [key, value] of current) {
        if (!equal(value, previous.get(key)) && !equal(value, next.get(key))) {
            throw new Error("local skill conflict: " + join(target, key));
        }
    }
    for (const [key, value] of previous) {
        if (Buffer.isBuffer(value) && Buffer.isBuffer(next.get(key)) && !current.has(key)) {
            throw new Error("locally removed skill file: " + join(target, key));
        }
    }
}
function indexState(root: string, previous: Tree, next: Tree, current: Tree) {
    const indexed = new Map<string, Buffer>();
    for (const entry of runGit(["ls-files", "--stage", "-z", "--", ".agents"], { cwd: root }).split("\0").filter(Boolean)) {
        const match = /^(\d{6}) [0-9a-f]{40,64} ([0-3])\t([\s\S]+)$/.exec(entry);
        if (!match) {
            throw new Error("malformed Git index entry");
        }
        const [, mode, stage, path] = match;
        const full = path!;
        if (skillPath.startsWith(full + "/") || full === skillPath) {
            throw new Error("tracked skill ancestor conflict: " + full);
        }
        if (!full.startsWith(skillPath + "/")) {
            continue;
        }
        if (stage !== "0" || (mode !== "100644" && mode !== "100755")) {
            throw new Error("unsupported indexed skill path: " + full);
        }
        const key = full.slice(skillPath.length + 1);
        const value = readFileBytesAtRef(":0", full, root);
        if (!value || (!equal(value, previous.get(key)) && !equal(value, next.get(key)))) {
            throw new Error("index skill conflict: " + full);
        }
        if (Buffer.isBuffer(next.get(key)) && !current.has(key)) {
            throw new Error("locally removed indexed skill file: " + full);
        }
        indexed.set(key, value);
    }
    const staged = runGit(["diff", "--cached", "--no-renames", "--name-only", "-z", "--", skillPath], { cwd: root }).split("\0").filter(Boolean);
    for (const path of staged) {
        const key = path.slice(skillPath.length + 1);
        const expected = next.get(key);
        if (!sameTree(current, next) || !equal(indexed.get(key), Buffer.isBuffer(expected) ? expected : undefined)) {
            throw new Error("staged skill conflict: " + path);
        }
    }
}
export function runSkillSync(roots: { packageRoot: string; repoRoot: string }, args: string[]) {
    if (args.length !== 0 && (args.length !== 2 || args[0] !== "--previous-root")) {
        throw new Error("sync-skill accepts at most one --previous-root");
    }
    const root = realpathSync(roots.repoRoot);
    const top = realpathSync(runGit(["rev-parse", "--show-toplevel"], { cwd: root }).trim());
    if (root !== top) {
        throw new Error("sync-skill requires the consumer Git root: " + top);
    }
    const tool = realpathSync(roots.packageRoot);
    const previousRoot = args.length ? realpathSync(resolve(args[1]!)) : null;
    if (previousRoot === root) {
        throw new Error("previous distribution must not be the consumer");
    }
    const previous = previousRoot ? source(previousRoot, false) : new Map<string, Buffer | null>();
    const next = source(tool, true);
    const target = location(root);
    const current = snapshot(target);
    checkPrevious(current, previous, next, target);
    indexState(root, previous, next, current);
    if (sameTree(current, next)) {
        console.log("RepoGuard skill: unchanged");
        return 0;
    }
    const gitDir = realpathSync(runGit(["rev-parse", "--absolute-git-dir"], { cwd: root }).trim());
    const device = lstatSync(gitDir).dev;
    for (const path of [root, join(root, ".agents"), dirname(target), target, ...[...current.keys()].map(key => join(target, key))]) {
        const info = stat(path);
        if (info && info.dev !== device) {
            throw new Error("skill sync requires one filesystem: " + path);
        }
    }
    const stage = mkdtempSync(join(gitDir, "repo-guard-skill-"));
    try {
        const replacements = new Map<string, string>();
        for (const [key, value] of next) {
            if (Buffer.isBuffer(value) && !equal(value, current.get(key))) {
                const temp = join(stage, String(replacements.size));
                writeFileSync(temp, value, { flag: "wx" });
                replacements.set(key, temp);
            }
        }
        if (!sameTree(current, snapshot(location(root)))) {
            throw new Error("skill changed during preparation: " + target);
        }
        // Remove only recognized obsolete paths, deepest first. Retained files are never unlinked before replacement.
        for (const [key, value] of [...current].reverse()) {
            const wanted = next.get(key);
            if (wanted === undefined || (wanted === null) !== (value === null)) {
                if (value === null) {
                    rmdirSync(join(target, key));
                }
                else {
                    unlinkSync(join(target, key));
                }
            }
        }
        mkdirSync(target, { recursive: true });
        for (const [key, value] of next) {
            if (value === null) {
                mkdirSync(join(target, key), { recursive: true });
            }
        }
        for (const [key, temp] of replacements) {
            renameSync(temp, join(target, key));
        }
        if (!sameTree(snapshot(target), next)) {
            throw new Error("skill sync postcondition failed: " + target);
        }
    }
    finally {
        rmSync(stage, { recursive: true, force: true });
    }
    console.log("RepoGuard skill: synchronized " + skillPath);
    return 0;
}
