// Advisory structural and declared-ground observations; no semantic or enforcement authority.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, relative, resolve, sep, posix } from "node:path";
import { acquireLocalSnapshot, resolveCommit } from "./local-compiler.mjs";
import { runGit } from "./git.mjs";
import { inspectCompiler } from "./compiler-core.mjs";
import { createResourceResolver } from "./runtime/resource-resolver.mjs";
import { isDeepStrictEqual } from "node:util";
import { parseMarkdown } from "./markdown-parser.mjs";
import { listMarkdownSections, readOwnedMarkdownBlock } from "./markdown-structure.mjs";
import { parseProjectionCheckState } from "./projection-check.mjs";
import { analyzeProjectionOwnership } from "./projection-ownership.mjs";
import { decodeUtf8Strict } from "./utils/repository-files.mjs";
const hash = (s) => createHash("sha256").update(s).digest("hex");
const ACORN_VERSION = "8.19.0";
const ACORN_INTEGRITY = "sha512-oJlA3XiRm7Cyk6qFD2Jn8ak9B7jSy0qy00ADO3+8dpT0LSjFihQYv4C02LFCSYJV3Q37xYwwRy5m+IpIiUzqWw==";
function scope(parent, label, signature) {
    const value = { parent, label, signature, children: [] };
    parent?.children.push(value);
    return value;
}
const unknown = (profile, reason) => ({ profile, status: "UNKNOWN", notes: [reason], units: [] });
const inside = (root, path) => {
    const r = relative(root, path);
    return r === "" || (!isAbsolute(r) && r !== ".." && !r.startsWith(".." + sep));
};
function loadParser(root, repoRoot) {
    if (!root)
        return { status: "UNKNOWN: no explicit --parser-root" };
    try {
        const tool = realpathSync(root);
        const repo = realpathSync(repoRoot);
        const files = ["package-lock.json", "node_modules/acorn/package.json", "node_modules/acorn/dist/acorn.js"].map(p => realpathSync(resolve(tool, p)));
        if (inside(repo, tool) || files.some(p => inside(repo, p) || !inside(tool, p)))
            return { status: "UNKNOWN: parser toolchain must be outside reviewed repository" };
        const lock = JSON.parse(readFileSync(files[0], "utf8"));
        const pkg = JSON.parse(readFileSync(files[1], "utf8"));
        const pin = lock.packages?.["node_modules/acorn"];
        if (pin?.version !== ACORN_VERSION || pin?.integrity !== ACORN_INTEGRITY || pkg.version !== ACORN_VERSION)
            return { status: "UNKNOWN: incorrect Acorn pin" };
        const acorn = createRequire(import.meta.url)(files[2]);
        if (acorn.version !== ACORN_VERSION || typeof acorn.parse !== "function")
            return { status: "UNKNOWN: incorrect Acorn runtime" };
        return { acorn, status: "Acorn " + ACORN_VERSION };
    }
    catch {
        return { status: "UNKNOWN: parser toolchain unavailable" };
    }
}
// Parser coordinates are UTF-16. Only scalar boundaries are legal UTF-8 endpoints.
function byteOffsets(source) {
    const map = new Map([[0, 0]]);
    let index = 0, bytes = 0;
    for (const scalar of source) {
        index += scalar.length;
        bytes += Buffer.byteLength(scalar);
        map.set(index, bytes);
    }
    return map;
}
function byteRange(offsets, r) {
    const start = offsets.get(r.start), end = offsets.get(r.end);
    if (start === undefined || end === undefined || start > end)
        throw new Error("invalid UTF-8 range from observer");
    return { start, end };
}
function unionResidual(bytes, units) {
    const sorted = [...units].sort((a, b) => a.start - b.start || a.end - b.end);
    const residual = [];
    let end = 0;
    const gap = (start, stop) => residual.push({ start, end: stop, sha256: hash(bytes.subarray(start, stop)) });
    for (const r of sorted) {
        if (r.start < 0 || r.end > bytes.length || r.start > r.end)
            throw new Error("observer range outside blob");
        if (r.start > end)
            gap(end, r.start);
        end = Math.max(end, r.end);
    }
    if (end < bytes.length)
        gap(end, bytes.length);
    const residualBytes = residual.reduce((n, r) => n + r.end - r.start, 0);
    return { residual, residualBytes, analyzedBytes: bytes.length - residualBytes };
}
function markdown(source) {
    const parsed = parseMarkdown(source);
    const units = [], notes = parsed.errors.map(x => x.message);
    const lines = [...source.matchAll(/[^\n]*\n|[^\n]+$/g)].map((m, i) => ({ line: i + 1, start: m.index, end: m.index + m[0].length, text: m[0] }));
    const headings = new Map(parsed.headings.map(h => [h.line, h]));
    const fences = new Map(parsed.codeBlocks.map(f => [f.startLine, f]));
    const prose = new Set(parsed.proseLines.map(l => l.line));
    let sections = new Map();
    try {
        sections = new Map(listMarkdownSections(source).map(s => [s.diagnosticLine, s]));
    }
    catch {
        notes.push("MDDB anchor resolution incomplete");
    }
    const root = scope(null, "document", source);
    const parents = [];
    const enclosing = () => parents.at(-1)?.scope ?? root;
    const add = (kind, name, start, end) => units.push({ scope: enclosing(), kind, name, parents: parents.map(x => x.label), start, end, structure: JSON.stringify([kind, source.slice(start, end)]) });
    for (let i = 0; i < lines.length; i++) {
        const l = lines[i], heading = headings.get(l.line), fence = fences.get(l.line);
        if (heading) {
            while (parents.length && parents.at(-1).level >= heading.level)
                parents.pop();
            const section = sections.get(l.line), label = section?.anchorId ?? heading.text;
            add("heading", label, l.start, l.end);
            parents.push({ level: heading.level, label, scope: scope(enclosing(), "heading:" + heading.level + ":" + label, section?.content ?? l.text) });
        }
        else if (fence) {
            const last = lines[fence.endLine - 1];
            add("fence", null, l.start, last.end);
            i = fence.endLine - 1;
        }
        else if (prose.has(l.line) && l.text.trim() && !(l.line === 1 && source.startsWith("\ufeff"))) {
            let j = i;
            while (j + 1 < lines.length && prose.has(lines[j + 1].line) && lines[j + 1].text.trim() && !headings.has(lines[j + 1].line))
                j++;
            add("paragraph", null, l.start, lines[j].end);
            i = j;
        }
    }
    if (source.startsWith("\ufeff"))
        notes.push("BOM-leading line left in residual");
    return { profile: "markdown-v1", status: notes.length ? "PARTIAL" : "OBSERVED", notes, units };
}
const isNode = (v) => !!v && typeof v === "object" && typeof v.type === "string" && Number.isInteger(v.start) && Number.isInteger(v.end);
const ast = (node) => JSON.stringify(node, (key, value) => ["start", "end", "loc", "range"].includes(key) ? undefined : typeof value === "bigint" ? { bigint: String(value) } : value);
function javascript(source, goal, acorn) {
    const comments = [], tokens = [];
    let program;
    try {
        program = acorn.parse(source, { ecmaVersion: "latest", sourceType: goal, onComment: comments, onToken: tokens, allowHashBang: true });
    }
    catch {
        return unknown("javascript-" + goal, "Acorn parse failed; source remains residual");
    }
    const units = [];
    const sequence = [...tokens, ...comments].filter(x => x.end > x.start).sort((a, b) => a.start - b.start || a.end - b.end);
    const fnKinds = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
    const method = (n) => n.type === "MethodDefinition" || (n.type === "Property" && (n.method || n.kind === "get" || n.kind === "set"));
    const label = (n) => n?.type === "Identifier" ? n.name : n?.type === "Literal" && typeof n.value === "string" ? n.value : null;
    const root = scope(null, "program", ast(program));
    function add(n, kind, name, parents, enclosing, renameNode) {
        const lexical = sequence.filter(t => t.start >= n.start && t.end <= n.end).map(t => source.slice(t.start, t.end));
        const structure = JSON.stringify([goal, kind, ast(n), lexical]);
        // Only named function declaration, with identical body/parameters and non-name tokens.
        const rename = renameNode?.id?.type === "Identifier" ? JSON.stringify([goal, ast({ ...renameNode, id: null }), sequence.filter(t => t.start >= n.start && t.end <= n.end && !(t.start === renameNode.id.start && t.end === renameNode.id.end)).map(t => source.slice(t.start, t.end))]) : undefined;
        units.push({ scope: enclosing, kind, name, parents, start: n.start, end: n.end, structure, ...(rename ? { rename } : {}) });
    }
    function visit(n, parents, enclosing, parent, edge) {
        let next = parents, childScope = enclosing;
        const wrapped = parent && method(parent) && edge === "value";
        const enter = (label) => {
            next = [...parents, label];
            childScope = scope(enclosing, JSON.stringify([label, parent?.type ?? null, edge ?? null]), ast(n));
        };
        if (method(n)) {
            const name = n.computed ? null : label(n.key);
            add(n, "method", name, parents, enclosing);
            enter("method:" + (name ?? "(anonymous)"));
        }
        else if (fnKinds.has(n.type) && !wrapped) {
            const name = label(n.id) ?? (parent?.type === "VariableDeclarator" && edge === "init" ? label(parent.id) : null);
            add(n, n.type, name, parents, enclosing, n.type === "FunctionDeclaration" ? n : undefined);
            enter(n.type + ":" + (name ?? "(anonymous)"));
        }
        else if (n.type === "ClassDeclaration" || n.type === "ClassExpression")
            enter("class:" + (label(n.id) ?? "(anonymous)"));
        else if (n.type === "BlockStatement" && !(parent && fnKinds.has(parent.type) && edge === "body"))
            enter("block");
        if (parent?.type === "Program" && !fnKinds.has(n.type))
            add(n, "statement", null, parents, enclosing);
        for (const [key, value] of Object.entries(n)) {
            if (isNode(value))
                visit(value, next, childScope, n, key);
            else if (Array.isArray(value))
                for (const child of value)
                    if (isNode(child))
                        visit(child, next, childScope, n, key);
        }
    }
    visit(program, [], root);
    for (const c of comments)
        units.push({ scope: root, kind: "comment", name: null, parents: [], start: c.start, end: c.end, structure: JSON.stringify([goal, "comment", source.slice(c.start, c.end)]) });
    return { profile: "javascript-" + goal, status: "OBSERVED", notes: [], units };
}
const regular = (e) => e?.type === "blob" && (e.mode === "100644" || e.mode === "100755");
function goalFor(path, s, entries) {
    if (path.endsWith(".mjs"))
        return "module";
    if (path.endsWith(".cjs"))
        return "commonjs";
    let dir = posix.dirname(path);
    while (true) {
        const p = dir === "." ? "package.json" : dir + "/package.json";
        if (entries.has(p)) {
            if (!regular(entries.get(p)))
                return null;
            const b = s.readBytes(p);
            if (!b)
                return null;
            try {
                const t = JSON.parse(decodeUtf8Strict(b));
                return t.type === "module" ? "module" : t.type === "commonjs" ? "script" : null;
            }
            catch {
                return null;
            }
        }
        if (dir === ".")
            return null;
        dir = posix.dirname(dir);
    }
}
function projectionReader(s, entries) {
    const path = ".repo-guard/projections.json";
    const read = (p) => regular(entries.get(p)) ? s.readBytes(p) : null;
    try {
        if (!entries.has(path))
            return { status: "no declared projection", models: [] };
        if (!regular(entries.get(path)))
            throw Error("nonregular projection declaration");
        const state = parseProjectionCheckState(read(path));
        const live = state.entries.filter(x => x.state === "live"), retained = state.entries.filter(x => x.state === "retained");
        const ownership = analyzeProjectionOwnership({ live: live.map(x => x.model), retained: retained.map(x => x.model), readHead: read });
        return { status: ownership.ok ? "declared intervals; not acceptance or freshness" : "UNKNOWN: projection ownership conflict", models: ownership.ok ? [...live, ...retained] : [] };
    }
    catch {
        return { status: "UNKNOWN: invalid projection declaration", models: [] };
    }
}
function groups(items, key) {
    const map = new Map();
    for (const item of items) {
        const k = key(item);
        if (k !== null) {
            const a = map.get(k) ?? [];
            a.push(item);
            map.set(k, a);
        }
    }
    return map;
}
// Parent labels are diagnostics, not occurrence identities. Pair actual scope
// occurrences under already paired parents; unresolved repeated scopes stay UNKNOWN.
function scopeCorrespondence(base, head) {
    const keys = new Map(), uncertain = new Set();
    let next = 0;
    const root = (s) => s.parent ? root(s.parent) : s;
    const mark = (s) => { uncertain.add(s); for (const child of s.children)
        mark(child); };
    function pair(a, b) {
        keys.set(a, next);
        keys.set(b, next++);
        // An identical ordered container gives positional correspondence, not durable IDs.
        if (a.signature === b.signature && a.children.length === b.children.length && a.children.every((x, i) => x.label === b.children[i].label && x.signature === b.children[i].signature)) {
            a.children.forEach((x, i) => pair(x, b.children[i]));
            return;
        }
        const left = new Set(a.children), right = new Set(b.children);
        const exact = (x) => JSON.stringify([x.label, x.signature]);
        const exactRight = groups(right, exact);
        for (const [k, x] of groups(left, exact)) {
            const y = exactRight.get(k);
            if (x.length === 1 && y?.length === 1) {
                left.delete(x[0]);
                right.delete(y[0]);
                pair(x[0], y[0]);
            }
        }
        const groupsRight = groups(right, x => x.label);
        // A unique label under a corresponding parent is only a local candidate.
        // Repeated original labels must not become "unique" by elimination.
        const allLeft = groups(a.children, x => x.label), allRight = groups(b.children, x => x.label);
        for (const x of [...left]) {
            const y = groupsRight.get(x.label);
            if (allLeft.get(x.label)?.length === 1 && allRight.get(x.label)?.length === 1 && y?.length === 1) {
                left.delete(x);
                right.delete(y[0]);
                pair(x, y[0]);
            }
        }
        const l = groups(left, x => x.label), r = groups(right, x => x.label);
        for (const x of left)
            if (r.has(x.label))
                mark(x);
        for (const y of right)
            if (l.has(y.label))
                mark(y);
    }
    const b = groups(base, x => x.path), h = groups(head, x => x.path);
    for (const [path, items] of b) {
        const other = h.get(path);
        if (other?.length)
            pair(root(items[0].scope), root(other[0].scope));
    }
    return { keys, uncertain };
}
function differences(base, head) {
    const { keys, uncertain } = scopeCorrespondence(base, head);
    const unknownPaths = new Set([...base, ...head].filter(x => uncertain.has(x.scope)).map(x => x.path));
    const b = new Set(base.filter(x => !uncertain.has(x.scope))), h = new Set(head.filter(x => !uncertain.has(x.scope))), deltas = [];
    const pairs = [];
    const match = (key, hint) => {
        const a = groups(b, key), z = groups(h, key);
        for (const [k, left] of a) {
            const right = z.get(k);
            if (left.length !== 1 || right?.length !== 1)
                continue;
            const x = left[0], y = right[0];
            b.delete(x);
            h.delete(y);
            pairs.push({ x, y, hint });
        }
    };
    const ctx = (x) => [x.path, x.unit.kind, keys.get(x.scope)];
    const local = (x, part) => part !== null && keys.has(x.scope) ? JSON.stringify([...ctx(x), part]) : null;
    match(x => local(x, x.unit.name));
    match(x => local(x, x.structure));
    match(x => local(x, x.rename ?? null), "rename");
    const uncertainStructures = new Set([...base, ...head].filter(x => uncertain.has(x.scope)).map(x => x.structure));
    match(x => uncertainStructures.has(x.structure) ? null : x.structure, "move");
    // A coordinate shift is not movement. Find reversals of disjoint matched
    // intervals in the same file, ignoring inserted/deleted units and nesting.
    const reordered = new Set();
    for (const list of groups(pairs, p => p.x.path === p.y.path ? p.x.path : null).values()) {
        const starts = [...list].sort((a, b) => a.x.unit.start - b.x.unit.start);
        const ends = [...list].sort((a, b) => a.x.unit.end - b.x.unit.end);
        let i = 0, latest;
        for (const p of starts) {
            while (i < ends.length && ends[i].x.unit.end <= p.x.unit.start) {
                const q = ends[i++];
                if (!latest || q.y.unit.start > latest.y.unit.start)
                    latest = q;
            }
            if (latest && p.y.unit.end <= latest.y.unit.start) {
                reordered.add(p);
                reordered.add(latest);
            }
        }
    }
    for (const p of pairs) {
        const { x, y, hint } = p, orderChanged = reordered.has(p);
        let kind = hint ?? (x.structure !== y.structure ? "modify" : x.unit.bytesHash !== y.unit.bytesHash ? "format" : "same");
        if (orderChanged && kind === "same")
            kind = "move";
        if (kind !== "same")
            deltas.push({ kind, base: x.unit.id, head: y.unit.id, tentative: !!hint || orderChanged || kind === "modify", byteChanged: x.unit.bytesHash !== y.unit.bytesHash, ...(orderChanged ? { reason: "relative order changed" } : {}), semantic: "UNKNOWN" });
    }
    const a = groups(b, x => x.structure), z = groups(h, x => x.structure);
    for (const x of b)
        deltas.push({ kind: "delete", base: x.unit.id, head: null, ambiguous: (z.get(x.structure)?.length ?? 0) > 0 || uncertainStructures.has(x.structure), semantic: "UNKNOWN" });
    for (const y of h)
        deltas.push({ kind: "add", base: null, head: y.unit.id, ambiguous: (a.get(y.structure)?.length ?? 0) > 0 || uncertainStructures.has(y.structure), semantic: "UNKNOWN" });
    for (const path of unknownPaths)
        deltas.push({ kind: "UNKNOWN", path, reason: "ambiguous parent occurrence correspondence", semantic: "UNKNOWN" });
    return deltas;
}
function duplicates(base, head) {
    // Hash is an index, not equality or occurrence identity.
    const key = (x) => x.unit.kind === "statement" || x.unit.kind === "comment" ? null : JSON.stringify([x.unit.structureHash, x.structure]);
    const b = groups(base, key), h = groups(head, key), out = [];
    for (const [k, list] of h) {
        const old = b.get(k) ?? [];
        if (list.length > 1 && list.length > old.length)
            out.push({ structureHash: list[0].unit.structureHash, base: old.map(x => x.unit.id), head: list.map(x => x.unit.id), meaning: "structural repeat; necessity UNKNOWN" });
    }
    return out;
}
const factKey = (x) => JSON.stringify([x.requirement, x.source, x.collection, x.via]);
const groupKey = (target, role) => JSON.stringify([target, role]);
const resourceRoles = new Set(["requires", "implemented_by", "verified_by", "documents"]);
function groundsIndex(snapshot, state) {
    const entries = new Map(snapshot.entries.map(e => [e.path, e]));
    const native = state.native;
    const resolver = state.requirements.ok ? createResourceResolver({
        repository: snapshot.repository, revision: snapshot.revision, requirements: state.requirements,
        entries: snapshot.entries, readers: { [snapshot.repository]: (rev, path) => rev === snapshot.revision && entries.has(path) ? snapshot.readBytes(path) : null }
    }) : null;
    const resolutions = new Map();
    function resolveTarget(target) {
        const key = JSON.stringify(target), cached = resolutions.get(key);
        if (cached)
            return cached;
        const external = target.kind === "external_document";
        const path = target.kind === "requirement" ? native.index[target.id]?.source.path : target.path;
        const entry = !external && path ? entries.get(path) : undefined;
        let status = "UNKNOWN: invalid native universe", value = null;
        if (external)
            status = "UNKNOWN: external exact reader unavailable";
        else if (resolver) {
            if (!entry)
                status = "ABSENT";
            else if (target.kind === "document" && !regular(entry))
                status = "UNKNOWN: document is not a regular file";
            else {
                const r = resolver.resolve(target, { durable: true });
                if (!r.ok)
                    status = "UNKNOWN: " + r.error.code;
                else {
                    status = "RESOLVED";
                    // For a durable fragment compare its resolved value, not the whole file.
                    const observed = r.value;
                    value = target.kind === "document" ? observed.value : target.kind === "requirement" ? observed.semantic?.digest : [entry.mode, entry.object];
                }
            }
        }
        const result = { status, object: entry?.object ?? null, revision: external ? target.revision : snapshot.revision, value };
        resolutions.set(key, result);
        return result;
    }
    const rooted = new Set(state.j2.rooted), index = new Map();
    const root = (r) => !r.relations.some(x => x.predicate === "derives_from");
    function add(r, source, target, role, collection, via) {
        const k = groupKey(target, role), g = index.get(k) ?? { target, role, facts: [] };
        const targetStatus = resolveTarget(target).status;
        const sourceStatus = source.kind === "artifact" ? resolveTarget(source).status : "RESOLVED";
        g.facts.push({ requirement: r.id, sourcePath: r.source.path, sourceBlob: entries.get(r.source.path)?.object ?? null,
            normativeDigest: r.semantic.digest, lifecycle: r.lifecycle, source, collection, via, rooted: rooted.has(r.id), structuralRoot: root(r),
            authority: "UNKNOWN", resolution: sourceStatus === "RESOLVED" ? targetStatus : sourceStatus });
        index.set(k, g);
    }
    for (const r of native.requirements)
        for (const fact of r.relations)
            add(r, fact.source, fact.target, fact.predicate, fact.collection === true, null);
    // Existing validated collection expansion, not a second manifest parser.
    for (const collection of state.j1.collections) {
        const r = native.index[collection.owner];
        if (!r)
            continue;
        for (const path of collection.members)
            add(r, { kind: "requirement", id: r.id }, { kind: "artifact", path }, collection.predicate, true, collection.manifest);
    }
    for (const g of index.values())
        g.facts.sort((a, b) => factKey(a).localeCompare(factKey(b), "en"));
    const unresolved = [...index.values()].filter(g => g.target.kind !== "external_document")
        .flatMap(g => g.facts.filter(f => f.resolution !== "RESOLVED").map(f => ({ requirement: f.requirement, role: g.role, target: g.target, resolution: f.resolution })));
    const complete = state.requirements.ok && state.j2.ok && state.j1.errors.length === 0 && unresolved.length === 0;
    // J1 unjustified paths are not malformed graph data; last-edge loss may leave one.
    return { index, resolveTarget, entries, complete, errors: { native: native.errors, lowering: state.requirements.errors, j2: state.j2.errors, unrooted: state.j2.unrooted, j1: state.j1.errors, unresolved } };
}
function reviewGrounds(inspected, changedPaths) {
    const { before, after, structural, report } = inspected;
    const b = groundsIndex(structural.base, before), h = groundsIndex(structural.head, after);
    const affected = new Set(report.j3.affectedRequirements);
    const describe = (r, index, state) => r ? {
        path: r.source.path, blob: index.entries.get(r.source.path)?.object ?? null, digest: r.semantic.digest, normative: r.normative,
        lifecycle: r.lifecycle, relations: r.relations, constraints: r.constraints, rooted: state.j2.rooted.includes(r.id),
        structuralRoot: !r.relations.some(x => x.predicate === "derives_from"), authority: "UNKNOWN"
    } : null;
    const requirements = [];
    for (const id of [...new Set([...Object.keys(before.native.index), ...Object.keys(after.native.index)])].sort()) {
        const x = describe(before.native.index[id], b, before), y = describe(after.native.index[id], h, after);
        const changes = !x ? ["add"] : !y ? ["delete"] : ["path", "blob", "digest", "lifecycle", "relations", "constraints", "rooted", "structuralRoot"]
            .filter(k => !isDeepStrictEqual(x[k], y[k])).map(k => k === "digest" ? "normative" : k);
        if (changes.length)
            affected.add(id);
        if (changes.length || affected.has(id))
            requirements.push({ id, changes, base: x, head: y });
    }
    const targets = [];
    for (const k of [...new Set([...b.index.keys(), ...h.index.keys()])].sort()) {
        const bg = b.index.get(k), hg = h.index.get(k), { target, role } = (bg ?? hg);
        const base = bg?.facts ?? [], head = hg?.facts ?? [];
        const bm = new Set(base.map(factKey)), hm = new Set(head.map(factKey));
        const removed = base.filter(x => !hm.has(factKey(x))), added = head.filter(x => !bm.has(factKey(x)));
        const retained = head.filter(x => bm.has(factKey(x)));
        if (!removed.length && !added.length && !(target.kind === "requirement" ? affected.has(target.id) : target.kind !== "external_document" && changedPaths.has(target.path))
            && ![...base, ...head].some(x => affected.has(x.requirement)))
            continue;
        const br = b.resolveTarget(target), hr = h.resolveTarget(target);
        const targetChanged = br.status === "RESOLVED" && hr.status === "RESOLVED" ? !isDeepStrictEqual(br.value, hr.value) :
            [br.status, hr.status].every(x => x === "RESOLVED" || x === "ABSENT") ? br.status !== hr.status : null;
        const complete = b.complete && h.complete && [...base, ...head].every(x => x.rooted && x.resolution === "RESOLVED");
        const roleEligible = resourceRoles.has(role);
        let status = "DECLARED_UNCHANGED";
        if (!complete || br.status.startsWith("UNKNOWN") || hr.status.startsWith("UNKNOWN"))
            status = "UNKNOWN";
        else if (removed.length && hr.status === "ABSENT")
            status = "TARGET_REMOVED";
        else if (removed.length && roleEligible && base.length && head.length === 0 && hr.status === "RESOLVED")
            status = "REVIEW_LAST_DECLARED_LOST";
        else if (removed.length && roleEligible && retained.length)
            status = "ALTERNATIVE_DECLARED_REMAINS";
        else if (removed.length && added.length)
            status = "DECLARED_REPLACED";
        else if (removed.length)
            status = "DECLARED_REMOVED";
        else if (added.length)
            status = "DECLARED_ADDED";
        else if (targetChanged || [...base, ...head].some(x => affected.has(x.requirement)))
            status = "REVIEW_AFFECTED";
        targets.push({ target, role, scope: target.kind === "artifact" ? "file" : target.kind === "requirement" ? "requirement" : target.pointer ? "fragment" : "document",
            status, targetChanged, baseResolution: br.status, headResolution: hr.status,
            baseObject: br.object, headObject: hr.object, baseRevision: br.revision, headRevision: hr.revision,
            base, head, removed, added, retained, purpose: "UNKNOWN", authority: "UNKNOWN" });
    }
    const paths = new Set(changedPaths);
    for (const t of targets)
        if (t.target.kind === "artifact" || t.target.kind === "document")
            paths.add(t.target.path);
    const files = [...paths].sort().map(path => ({ path, baseOwners: Object.hasOwn(before.j1.owners, path) ? before.j1.owners[path] : [], headOwners: Object.hasOwn(after.j1.owners, path) ? after.j1.owners[path] : [],
        scope: "file", intraContentPurpose: "UNKNOWN", authority: "UNKNOWN" }));
    return { boundary: "observed declared local facts by role and exact target; external reader unavailable; structural J2 roots and lifecycle are not independent acceptance; no semantic necessity or deletion authority",
        base: { complete: b.complete, ...b.errors }, head: { complete: h.complete, ...h.errors }, requirements, targets, files };
}
export function reviewContent(baseInput, headInput, parser) {
    const inspected = inspectCompiler({ repository: baseInput.repository, base: baseInput, head: headInput, transition: {} });
    const { base, head } = inspected.structural;
    const before = new Map(base.entries.map(e => [e.path, e])), after = new Map(head.entries.map(e => [e.path, e]));
    const p0 = projectionReader(base, before), p1 = projectionReader(head, after);
    const cache = new Map(), bItems = [], hItems = [];
    function side(s, e, entries, projection, items) {
        if (e.type === "commit")
            return { mode: e.mode, blob: e.object, bytes: null, profile: "gitlink", status: "UNKNOWN", notes: ["gitlink has no blob bytes"], units: [], analyzedBytes: 0, residualBytes: null, residual: [], generatedRegions: [], ownership: projection.status };
        const bytes = Buffer.from(s.readBytes(e.path));
        let source, observation;
        let profile = regular(e) ? (/\.(?:md|markdown)$/i.test(e.path) ? "markdown" : /\.(?:js|mjs|cjs)$/.test(e.path) ? "javascript" : "unsupported") : "nonregular";
        if (profile === "markdown" || profile === "javascript")
            try {
                source = decodeUtf8Strict(bytes);
            }
            catch { }
        const goal = profile === "javascript" ? goalFor(e.path, s, entries) : null;
        // Cache immutable observations, not the scope occurrences used by matching.
        const key = JSON.stringify([e.object, profile, goal, parser.status]);
        let cached = cache.get(key);
        if (!cached) {
            if (source === undefined)
                cached = unknown(profile, profile === "markdown" || profile === "javascript" ? "invalid UTF-8" : "unsupported source format or mode");
            else if (profile === "markdown")
                cached = markdown(source);
            else if (!goal)
                cached = unknown(profile, "unknown module/script goal");
            else if (!parser.acorn)
                cached = unknown(profile, parser.status);
            else
                cached = javascript(source, goal, parser.acorn);
            cache.set(key, cached);
        }
        observation = cached;
        const occurrences = new Map();
        const instantiate = (template, parent) => {
            const copy = scope(parent, template.label, template.signature);
            occurrences.set(template, copy);
            for (const child of template.children)
                instantiate(child, copy);
        };
        if (observation.units.length) {
            let root = observation.units[0].scope;
            while (root.parent)
                root = root.parent;
            instantiate(root, null);
        }
        const offsets = source === undefined ? new Map() : byteOffsets(source);
        const units = observation.units.map((raw, i) => {
            const r = byteRange(offsets, raw);
            if (!bytes.subarray(r.start, r.end).equals(Buffer.from(source.slice(raw.start, raw.end))))
                throw Error("UTF-8 slice mismatch");
            const unit = { ...r, id: hash(JSON.stringify([s.revision, e.path, e.object, raw.kind, raw.parents, r.start, r.end, i])), kind: raw.kind, name: raw.name, parents: raw.parents, structureHash: hash(raw.structure), bytesHash: hash(bytes.subarray(r.start, r.end)) };
            items.push({ scope: occurrences.get(raw.scope), unit, path: e.path, structure: raw.structure, rename: raw.rename });
            return unit;
        });
        const generatedRegions = [];
        let ownership = projection.status;
        for (const record of projection.models.filter(x => x.model.target.path === e.path)) {
            const target = record.model.target;
            if (target.ownership === "generated")
                generatedRegions.push({ start: 0, end: bytes.length, projectionId: record.model.id, state: record.state });
            else if (target.locator?.kind === "markdown_owned_block" && source !== undefined) {
                const l = target.locator;
                const block = readOwnedMarkdownBlock(source, { blockId: l.block_id, beginMarker: l.begin_marker, endMarker: l.end_marker });
                if (block)
                    generatedRegions.push({ ...byteRange(offsets, block), projectionId: record.model.id, state: record.state });
                else
                    ownership = "UNKNOWN: declared block not observed";
            }
        }
        return { mode: e.mode, blob: e.object, bytes: bytes.length, profile: observation.profile, status: observation.status, notes: observation.notes, units, ...unionResidual(bytes, units), generatedRegions, ownership };
    }
    const files = [];
    const uncertain = new Set();
    for (const path of [...new Set([...before.keys(), ...after.keys()])].sort()) {
        const b = before.get(path), h = after.get(path);
        if (b && h && b.mode === h.mode && b.object === h.object)
            continue;
        const left = b ? side(base, b, before, p0, bItems) : null, right = h ? side(head, h, after, p1, hItems) : null;
        if (left && right && (left.status === "UNKNOWN" || right.status === "UNKNOWN" || left.profile !== right.profile || left.status === "PARTIAL" || right.status === "PARTIAL"))
            uncertain.add(path);
        files.push({ path, kind: !b ? "add" : !h ? "delete" : b.mode !== h.mode ? "mode_change" : "modify", base: left, head: right, semantic: "UNKNOWN" });
    }
    const deltas = differences(bItems.filter(x => !uncertain.has(x.path)), hItems.filter(x => !uncertain.has(x.path)));
    for (const path of uncertain)
        deltas.push({ kind: "UNKNOWN", path, reason: "partial or incompatible structural observations", semantic: "UNKNOWN" });
    const grounds = reviewGrounds(inspected, new Set(files.map(x => x.path)));
    return { grounds, format: "repo-guard/content-review-v1", observer: "content-review-v1", repository: base.repository, base: base.revision, head: head.revision, baseTree: base.treeIdentity, headTree: head.treeIdentity, parser: parser.status, scope: "content inventory: affected paths only; native grounds also include unchanged affected targets; repeats exclude partial or incompatible paired paths; declared structural grammar; no semantic necessity or deletion authority", files, deltas, duplicates: duplicates(bItems.filter(x => !uncertain.has(x.path)), hItems.filter(x => !uncertain.has(x.path))) };
}
// Summary is a view of the existing observations, not a second analysis.
function summaryLines(report) {
    const { files, deltas, duplicates, grounds } = report;
    const count = (items) => {
        const counts = new Map();
        for (const item of items)
            counts.set(item, (counts.get(item) ?? 0) + 1);
        return [...counts].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, n]) => k + "=" + n).join(" ") || "none";
    };
    const changed = grounds.requirements.filter(r => r.changes.length);
    const unchanged = grounds.targets.filter(t => t.targetChanged === false && !t.added.length && !t.removed.length).length;
    const lines = [
        "RepoGuard content review summary BASE " + report.base + " HEAD " + report.head,
        "Changed paths=" + files.length + "; changed requirements=" + changed.length + "; affected requirements=" + grounds.requirements.length,
    ];
    for (const r of changed) {
        const paths = r.base?.path === r.head?.path ? "BASE/HEAD " + JSON.stringify(r.base?.path) :
            "BASE " + JSON.stringify(r.base?.path ?? null) + " HEAD " + JSON.stringify(r.head?.path ?? null);
        const relationNote = r.base && r.head ? (r.changes.includes("relations") ? "relations changed" : "relations unchanged") : "relations on one side only";
        lines.push("REQUIREMENT " + JSON.stringify(r.id) + "; changes=" + r.changes.join(",") + "; " + relationNote + "; " + paths);
    }
    lines.push("Ground index: BASE " + (grounds.base.complete ? "complete" : "incomplete") + "; HEAD " + (grounds.head.complete ? "complete" : "incomplete") + "; local declared facts only");
    lines.push("Targets=" + grounds.targets.length + "; unchanged value and declarations=" + unchanged + "; " + count(grounds.targets.map(t => t.status)));
    for (const t of grounds.targets)
        if (t.status === "REVIEW_LAST_DECLARED_LOST" || t.status === "ALTERNATIVE_DECLARED_REMAINS")
            lines.push("GROUND " + t.status + " " + t.role + " " + JSON.stringify(t.target) + "; removed=" + JSON.stringify(t.removed.map(f => f.requirement)) + "; retained=" + JSON.stringify(t.retained.map(f => f.requirement)));
    const paragraphs = new Map();
    const sides = [];
    for (const f of files)
        for (const side of [f.base, f.head])
            if (side) {
                sides.push(side);
                if (side.profile === "markdown-v1")
                    for (const u of side.units)
                        if (u.kind === "paragraph")
                            paragraphs.set(u.id, f.path);
            }
    let added = 0, deleted = 0;
    const docs = new Set();
    for (const d of deltas) {
        const p = d.kind === "add" ? paragraphs.get(d.head) : d.kind === "delete" ? paragraphs.get(d.base) : undefined;
        if (p !== undefined) {
            docs.add(p);
            if (d.kind === "add")
                added++;
            else
                deleted++;
        }
    }
    lines.push("Content deltas=" + deltas.length + "; " + count(deltas.map(d => d.kind)) + "; repeat groups=" + duplicates.length);
    lines.push("Markdown paragraphs: add=" + added + " delete=" + deleted + "; documents=" + docs.size + "; not paired");
    lines.push("UNKNOWN: unknown sides=" + sides.filter(s => s.status === "UNKNOWN").length + "; partial sides=" + sides.filter(s => s.status === "PARTIAL").length +
        "; unknown deltas=" + deltas.filter(d => d.kind === "UNKNOWN").length + "; unknown targets=" + grounds.targets.filter(t => t.status === "UNKNOWN").length +
        "; residual=" + sides.reduce((n, s) => n + (s.residualBytes ?? 0), 0) + " B across BASE/HEAD; unavailable blob sides=" + sides.filter(s => s.bytes === null).length);
    lines.push("Parser: " + report.parser + "; unknown ownership sides=" + sides.filter(s => s.ownership.startsWith("UNKNOWN")).length);
    lines.push("Advisory: observed declarations and structures only, not a completeness or semantic verdict; read normative text before deciding equivalence.");
    lines.push("Full details: --format text or --format json (same BASE/HEAD and parser-root).");
    return lines;
}
export async function runContentReview(roots, args) {
    const option = (name) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
    const b = option("--base"), h = option("--head"), format = option("--format") ?? "text";
    if (!b || !h)
        throw Error("review-content requires --base and --head");
    if (format !== "text" && format !== "json" && format !== "summary")
        throw Error("unsupported review-content format");
    const root = runGit(["rev-parse", "--show-toplevel"], { cwd: roots.repoRoot }).trim();
    const base = resolveCommit(root, b), head = resolveCommit(root, h), repository = "local/repository";
    const parser = loadParser(option("--parser-root"), root);
    const report = reviewContent(acquireLocalSnapshot(root, repository, base), acquireLocalSnapshot(root, repository, head), parser);
    const lines = [];
    if (format === "json")
        lines.push(JSON.stringify(report, null, 2));
    else if (format === "summary")
        lines.push(...summaryLines(report));
    else {
        const { files, deltas, duplicates, grounds, ...header } = report;
        lines.push("RepoGuard content review " + JSON.stringify(header));
        const index = new Map();
        const location = (id) => {
            if (!id)
                return "-";
            const { path, unit } = index.get(id);
            return JSON.stringify(path) + " [" + unit.start + "," + unit.end + ") " +
                [...unit.parents, unit.kind + (unit.name === null ? "" : ":" + unit.name)].map(x => JSON.stringify(x)).join("/");
        };
        for (const file of files) {
            lines.push("FILE " + JSON.stringify(file.path) + " " + file.kind);
            for (const label of ["base", "head"]) {
                const side = file[label];
                if (!side) {
                    lines.push("  " + label.toUpperCase() + ": absent");
                    continue;
                }
                for (const unit of side.units)
                    index.set(unit.id, { path: file.path, unit });
                const coverage = side.bytes === null ? "blob bytes unavailable" :
                    side.analyzedBytes + "/" + side.bytes + " B observed; residual=" + side.residualBytes + " B (" + side.residual.length + " ranges)";
                lines.push("  " + label.toUpperCase() + ": " + side.mode + " " + side.blob + " " + side.status + " " + side.profile +
                    "; units=" + side.units.length + "; " + coverage);
                for (const note of side.notes)
                    lines.push("    " + note);
                lines.push("    ownership: " + side.ownership);
                for (const r of side.generatedRegions)
                    lines.push("    declared " + r.state + " " + JSON.stringify(r.projectionId) + " [" + r.start + "," + r.end + ")");
                if (side.bytes !== null && side.generatedRegions.length)
                    lines.push("    outside declared intervals=" + (side.bytes - side.generatedRegions.reduce((n, r) => n + r.end - r.start, 0)) + " B");
            }
        }
        for (const delta of deltas) {
            if (delta.kind === "UNKNOWN")
                lines.push("DELTA UNKNOWN " + JSON.stringify(delta.path) + ": " + delta.reason);
            else
                lines.push("DELTA " + delta.kind + " BASE " + location(delta.base) + " -> HEAD " + location(delta.head) +
                    (delta.tentative ? "; tentative" : "") + (delta.ambiguous ? "; ambiguous" : "") +
                    (delta.byteChanged === undefined ? "" : "; byteChanged=" + delta.byteChanged) + (delta.reason ? "; " + delta.reason : "") + "; semantic UNKNOWN");
        }
        for (const duplicate of duplicates) {
            lines.push("REPEAT BASE=" + duplicate.base.length + " HEAD=" + duplicate.head.length + "; " + duplicate.meaning);
            for (const id of duplicate.base)
                lines.push("  BASE " + location(id));
            for (const id of duplicate.head)
                lines.push("  HEAD " + location(id));
        }
        lines.push("GROUNDS " + grounds.boundary);
        for (const label of ["base", "head"]) {
            const g = grounds[label];
            lines.push("  " + label.toUpperCase() + ": " + (g.complete ? "declared index complete" : "UNKNOWN: incomplete declared index"));
            if (!g.complete)
                lines.push("    " + JSON.stringify(g));
        }
        for (const r of grounds.requirements) {
            lines.push("REQUIREMENT " + JSON.stringify(r.id) + "; changes=" + (r.changes.join(",") || "none; affected"));
            for (const label of ["base", "head"]) {
                const x = r[label];
                if (!x) {
                    lines.push("  " + label.toUpperCase() + ": absent");
                    continue;
                }
                lines.push("  " + label.toUpperCase() + ": " + JSON.stringify(x.path) + " digest=" + x.digest + " lifecycle=" + JSON.stringify(x.lifecycle) + " structuralRoot=" + x.structuralRoot + " rooted=" + x.rooted + " authority UNKNOWN");
                if (r.changes.includes("normative") || r.changes.includes("add") || r.changes.includes("delete"))
                    lines.push("    normative " + JSON.stringify(x.normative));
                if (r.changes.includes("relations"))
                    lines.push("    relations " + JSON.stringify(x.relations));
                if (r.changes.includes("constraints"))
                    lines.push("    constraints " + JSON.stringify(x.constraints));
            }
        }
        // Unchanged resolved targets remain listed, but identical review context is
        // rendered once. JSON retains every original fact and exact source record.
        const unchanged = new Set(grounds.targets.filter(t => t.status === "REVIEW_AFFECTED" && t.targetChanged === false && !t.added.length && !t.removed.length));
        for (const list of groups(unchanged, t => JSON.stringify([t.role, t.scope, t.base.map(f => f.requirement), t.head.map(f => f.requirement)])).values()) {
            const t = list[0];
            lines.push("GROUND REVIEW_AFFECTED " + t.role + " scope=" + t.scope + "; unchanged resolved targets=" + list.length + "; BASE " + JSON.stringify(t.base.map(f => f.requirement)) + "; HEAD " + JSON.stringify(t.head.map(f => f.requirement)) + "; purpose UNKNOWN; exact facts in JSON");
            for (const item of list)
                lines.push("  " + JSON.stringify(item.target));
        }
        for (const t of grounds.targets) {
            if (unchanged.has(t))
                continue;
            lines.push("GROUND " + t.status + " " + t.role + " " + JSON.stringify(t.target) + " scope=" + t.scope + "; targetChanged=" + t.targetChanged + "; BASE " + t.baseResolution + "; HEAD " + t.headResolution + "; purpose UNKNOWN");
            for (const [label, facts] of [["BASE", t.base], ["HEAD", t.head]])
                for (const f of facts)
                    lines.push("  " + label + " " + f.requirement + " " + JSON.stringify(f.sourcePath) + " source=" + JSON.stringify(f.source) + (f.via ? " via " + JSON.stringify(f.via) : "") + (f.collection ? "; collection" : "") + "; " + f.resolution + "; authority UNKNOWN");
            if (t.removed.length || t.added.length)
                lines.push("  removed=" + JSON.stringify(t.removed.map(x => x.requirement)) + " added=" + JSON.stringify(t.added.map(x => x.requirement)) + " retained=" + JSON.stringify(t.retained.map(x => x.requirement)));
        }
        const changedPaths = new Set(files.map(f => f.path));
        let unchangedBasis = 0;
        for (const f of grounds.files) {
            if (!changedPaths.has(f.path) && isDeepStrictEqual(f.baseOwners, f.headOwners)) {
                unchangedBasis++;
                continue;
            }
            lines.push("FILE BASIS " + JSON.stringify(f.path) + " BASE " + JSON.stringify(f.baseOwners) + " HEAD " + JSON.stringify(f.headOwners) + "; file closure only; intra-content purpose UNKNOWN");
        }
        if (unchangedBasis)
            lines.push("FILE BASIS unchanged owner sets on " + unchangedBasis + " unchanged target paths; file closure only; intra-content purpose UNKNOWN; exact paths and owners in JSON");
        lines.push("Full occurrence inventory and residual intervals: --format json");
        lines.push("Observed changed paths: " + files.length + "; deltas: " + deltas.length + "; repeat groups: " + duplicates.length);
    }
    await new Promise((resolve, reject) => {
        process.stdout.write(lines.join("\n") + "\n", error => error ? reject(error) : resolve());
    });
    return 0;
}
