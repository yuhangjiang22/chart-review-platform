import { createHash } from "crypto";
import fs from "fs";
import path from "path";

export interface LockReadinessResult {
  ready: boolean;
  reason?: string;
}

/**
 * Compute a 16-char hex SHA-256 of a compiled task.
 *
 * Accepts either:
 * - A single file (legacy compiled JSON): hashes the file content.
 * - A SKILL bundle directory: walks files in lexicographic order, hashes
 *   each file's relative path + content. Skips version archives and the
 *   runtime state the server writes into the skill directory (RUNTIME_ENTRIES),
 *   so only the rubric itself decides the SHA.
 *
 * `referencesFrom` hashes a session's rubric fork in place of the bundle's own
 * `references/` — the fork is what a session's runs actually read
 * (resolveRubricRoot), so it is what their SHA must describe.
 */
// Written by the server into the skill directory at runtime, never part of the
// rubric. `sessions/` was missing: creating a session (which forks the rubric
// under it, with a manifest) changed the SHA, so a site's version check stopped
// matching the coordinating centre's as soon as it started work.
const RUNTIME_ENTRIES = new Set(["versions", "sessions", "pilots", "refinement_log.jsonl"]);

export function computeTaskSha(bundlePathOrFile: string, opts: { referencesFrom?: string } = {}): string {
  const stat = fs.statSync(bundlePathOrFile);
  const hasher = createHash("sha256");

  if (stat.isFile()) {
    hasher.update(fs.readFileSync(bundlePathOrFile));
  } else {
    function walk(dir: string, rel = ""): string[] {
      const out: string[] = [];
      for (const name of fs.readdirSync(dir).sort()) {
        // Skip ephemeral subdirs at any depth
        if (RUNTIME_ENTRIES.has(name) || name.startsWith("_")) continue;
        const full = !rel && name === "references" && opts.referencesFrom
          ? opts.referencesFrom : path.join(dir, name);
        const r = rel ? `${rel}/${name}` : name;
        const s = fs.statSync(full);
        if (s.isDirectory()) out.push(...walk(full, r));
        else out.push(r);
      }
      return out;
    }
    const files = walk(bundlePathOrFile);
    const source = (r: string) => (opts.referencesFrom && r.startsWith("references/")
      ? path.join(opts.referencesFrom, r.slice("references/".length))
      : path.join(bundlePathOrFile, r));
    for (const r of files) {
      hasher.update(r + "\n");
      hasher.update(fs.readFileSync(source(r)));
      hasher.update("\n");
    }
  }
  return hasher.digest("hex").slice(0, 16);
}

/**
 * Check whether a review is in the right state to be locked.
 * Lock requires review_status === "reviewer_validated".
 */
export function lockReadyCheck(reviewStatus: string | undefined): LockReadinessResult {
  if (reviewStatus !== "reviewer_validated") {
    return {
      ready: false,
      reason: `review_status is "${reviewStatus ?? "unset"}"; lock requires "reviewer_validated"`,
    };
  }
  return { ready: true };
}
