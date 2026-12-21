"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");

// The candidate runs in a separate process with an empty environment.
// Octokit requests must stay in memory, even on a failed assertion.
const origin = "https://api.example.invalid";
const repository = "example/fixture";
const prefix = "/repos/" + repository;
const sha = "a".repeat(40);
const tree = "b".repeat(40);
const next = "c".repeat(40);
const message = "fix: validate synthetic configuration";
const branch = "release-please--branches--main";
// A single merged change must produce a patch release.
const pageInfo = { hasNextPage: false, endCursor: null };
const empty = { nodes: [], pageInfo };
const pull = {
  number: 7, title: message, headRefName: "fix/fixture", baseRefName: "main",
  body: "", mergeCommit: { oid: sha }, labels: empty,
  files: { nodes: [{ path: "README.md" }], pageInfo },
};
const history = { nodes: [{
  sha, message, associatedPullRequests: { nodes: [pull] },
  author: { name: "Fixture", email: "fixture@example.invalid", user: { login: "fixture" } },
}], pageInfo };
// Use the checked-in release strategy, but never a real manifest or release.
const config = JSON.parse(fs.readFileSync("release-please-config.json", "utf8"));
const files = {
  "release-please-config.json": JSON.stringify(config),
  ".release-please-manifest.json": JSON.stringify({ ".": "1.2.3" }),
  "CHANGELOG.md": "# Changelog\n\n## 1.2.3\n\nPrevious release.\n",
  "version.txt": "1.2.3\n",
};
const calls = [];
const mutations = [];
const denied = [];
const batches = [];
function reply(value, status = 200) {
  return Response.json(value, { status });
}
function refuse(reason) {
  denied.push(reason);
  throw new Error(reason);
}
function route(url) {
  const target = new URL(url);
  if (target.origin !== origin || target.username || target.password) {
    throw new Error("Non-fixture origin");
  }
  if (target.pathname !== "/graphql" && target.pathname !== prefix &&
      !target.pathname.startsWith(prefix + "/")) {
    throw new Error("Non-fixture repository");
  }
  return target.pathname;
}
async function capture(url, options = {}) {
  let target;
  try { target = route(url); } catch (error) { return refuse(error.message); }
  const method = options.method || "GET";
  const body = options.body ? JSON.parse(options.body) : {};
  const request = method + " " + target;
  calls.push(request);
  if (calls.length > 50) return refuse("Unexpected pagination");
  if (target === "/graphql" && method === "POST") {
    const { query, variables } = body;
    if (variables.owner !== "example" || variables.repo !== "fixture") return refuse("GraphQL owner");
    if (query.startsWith("query releases(")) {
      batches.push(variables.num);
      if (batches.length === 1) return reply({ message: "Synthetic gateway error" }, 502);
      return reply({ data: { repository: { releases: empty } } });
    }
    if (query.startsWith("query pullRequestsSince(")) return reply({ data: { repository: { ref: { target: { history } } } } });
    return refuse("Unhandled GraphQL request: " + query.slice(0, 60));
  }
  const endpoint = decodeURIComponent(target.slice(prefix.length));
  if (method === "GET") {
    if (endpoint === "/pulls/9") {
      const pr = mutations.find(entry => entry.endpoint === "/pulls").body;
      return reply({ number: 9, ...pr, base: { ref: "main" }, head: { ref: branch, sha: next }, labels: [{ name: "autorelease: pending" }] });
    }
    const entries = Object.keys(files).map((file, i) => ({
      path: file, mode: "100644", type: "blob", sha: (i+1).toString().repeat(40),
    }));
    if (endpoint === "/git/trees/main") return reply({ sha: tree, tree: entries, truncated: false });
    if (endpoint.startsWith("/git/blobs/")) {
      const file = entries.find(e => e.sha === endpoint.split("/").pop());
      if (!file) return refuse("Unexpected blob");
      return reply({ sha: file.sha, encoding: "base64", content: Buffer.from(files[file.path]).toString("base64") });
    }
    if (["/pulls", "/tags"].includes(endpoint)) return reply([]);
    if (endpoint === "/branches/main") return reply({ name: "main", commit: { sha, commit: { tree: { sha: tree } } } });
    if (endpoint === "/git/ref/heads/" + branch) return reply({ message: "Not Found" }, 404);
    if (endpoint === "/git/commits/" + sha) return reply({ sha, tree: { sha: tree } });
  }
  if (method === "PATCH" && endpoint === "/git/refs/heads/" + branch) {
    mutations.push({ endpoint, body });
    return reply({ ref: "refs/heads/" + branch, object: { sha: next } });
  }
  if (method === "POST") {
    mutations.push({ endpoint, body });
    if (endpoint === "/git/trees") return reply({ sha: tree }, 201);
    if (endpoint === "/git/commits") return reply({ sha: next }, 201);
    if (endpoint === "/git/refs") return reply({ ref: body.ref, object: { sha: next } }, 201);
    if (endpoint === "/pulls") return reply({
      number: 9, title: body.title, html_url: origin + "/pull/9", body: body.body,
      base: { ref: "main" }, head: { ref: branch, sha: next }, labels: [],
    }, 201);
    if (endpoint === "/issues/9/labels") return reply([]);
  }
  return refuse("Unhandled request: " + request);
}

assert.throws(() => route("https://api.github.com" + prefix + "/pulls"), /Non-fixture origin/);
assert.throws(() => route(origin + "/repos/another/fixture"), /Non-fixture repository/);
net.Socket.prototype.connect = () => refuse("Outbound sockets disabled");
globalThis.fetch = capture;

// Bind the reviewed executable independently of the dependency lockfile.
const digest = crypto.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex");
assert.equal(digest, "e6ef4ee669abbf0e468f98471d9d10e60ba461437978085427c121dea3f8451f");
for (const [name, value] of Object.entries({
  token: "synthetic-token", "repo-url": repository,
  "github-api-url": origin, "github-graphql-url": origin + "/graphql",
  "changelog-host": "https://example.invalid", "target-branch": "main",
  "config-file": "release-please-config.json", "manifest-file": ".release-please-manifest.json",
  "skip-github-release": "true", "skip-github-pull-request": "false",
  "skip-labeling": "false", fork: "false", "include-component-in-tag": "false",
  "versioning-strategy": "default",
})) process.env["INPUT_" + name.toUpperCase()] = value;

// The action returns after its Octokit requests finish. Validate the entire transcript.
process.once("beforeExit", (code) => {
  assert.equal(code, 0);
  assert.ok(calls.some(request => request.endsWith("/git/trees/main")));
  assert.deepEqual(denied, []);
  assert.deepEqual(batches, [25, 12]);
  assert.deepEqual(mutations.map(m => m.endpoint), [
    "/git/refs", "/git/trees", "/git/commits", "/git/refs/heads/" + branch,
    "/pulls", "/issues/9/labels",
  ]);
  const [ref, changes, commit, update, pr, labels] = mutations.map(m => m.body);
  assert.deepEqual(ref, { ref: "refs/heads/" + branch, sha });
  assert.equal(changes.base_tree, tree);
  assert.deepEqual(changes.tree.map(f => f.path).sort(), [".release-please-manifest.json", "CHANGELOG.md", "version.txt"]);
  const updated = Object.fromEntries(changes.tree.map(f => [f.path, f.content]));
  assert.equal(JSON.parse(updated[".release-please-manifest.json"])["."], "1.2.4");
  assert.match(updated["CHANGELOG.md"], /## \[1\.2\.4\][\s\S]*validate synthetic configuration[\s\S]*Previous release/);
  assert.equal(updated["version.txt"].trim(), "1.2.4");
  assert.deepEqual(commit.parents, [sha]);
  if (config.signoff) assert.ok(commit.message.endsWith("Signed-off-by: " + config.signoff));
  assert.equal(update.sha, next);
  assert.equal(pr.base, "main");
  assert.equal(pr.head, "example:" + branch);
  assert.match(pr.title, /release 1\.2\.4$/);
  assert.match(pr.body, /validate synthetic configuration/);
  assert.deepEqual(labels.labels, ["autorelease: pending"]);
  console.log("PASS", JSON.stringify({
    node: process.version, entrypoint: digest, version: "1.2.4", batches,
    requests: calls.length, syntheticWrites: mutations.length, network: "disabled",
  }));
});
