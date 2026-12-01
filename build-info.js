// Which build of the MCP is running — and whether it can be reproduced.
//
// Writing assessment runs are only allowed from code that is in git: a note
// or tag must name a commit that can be checked out again. Two cases:
// - running from a git checkout (development): the program files must be
//   committed (no change, no untracked file among them); the commit is HEAD;
// - running from an installed copy (no .git): the installer recorded the
//   commit and the code hash in install.json; the files must still have that
//   hash (not edited after installing), and the installer must not have
//   copied uncommitted changes.
// Otherwise {commit: null, reason} — dry runs still work.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { codeHash, CODE_FILES } from "./zotero-write.js";

// The running build: {commit, code, source: 'git' | 'install'} or {commit:
// null, code, reason} (see above). git(args) is replaceable for tests.
function buildInfo(dir, { git = (args) => spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", windowsHide: true }) } = {}) {
  const code = codeHash(dir);
  if (existsSync(join(dir, ".git"))) {
    const head = git(["rev-parse", "--short", "HEAD"]);
    if (head.error || head.status !== 0) return { commit: null, code, reason: "this is a git checkout, but git could not be run" };
    const st = git(["status", "--porcelain", "--", ...CODE_FILES]);
    if (st.error || st.status !== 0) return { commit: null, code, reason: "git status failed" };
    const changed = st.stdout.split("\n").filter(Boolean).map((l) => l.slice(3).trim());
    if (changed.length) return { commit: null, code, reason: `uncommitted changes in ${changed.join(", ")}` };
    return { commit: head.stdout.trim(), code, source: "git" };
  }
  const markerFile = join(dir, "install.json");
  if (!existsSync(markerFile)) return { commit: null, code, reason: "neither a git checkout nor an installed copy with install.json" };
  let m;
  try {
    m = JSON.parse(readFileSync(markerFile, "utf8"));
  } catch {
    return { commit: null, code, reason: "install.json can't be read" };
  }
  if (!m.commit) return { commit: null, code, reason: "the installer recorded no commit (installed from a folder without git?)" };
  if (m.uncommitted) return { commit: null, code, reason: `installed from uncommitted changes (${[].concat(m.uncommitted).join(", ")}) on top of ${m.commit}` };
  if (m.code !== code) return { commit: null, code, reason: `the installed files no longer match commit ${m.commit} (changed after installing)` };
  return { commit: m.commit, code, source: "install" };
}

export { buildInfo };
