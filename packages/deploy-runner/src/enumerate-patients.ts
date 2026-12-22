// packages/deploy-runner/src/enumerate-patients.ts
import fs from "node:fs";
import path from "node:path";

/** Patient ids in a cohort dir: subfolders whose notes/ holds ≥1 .txt file.
 *  Sorted for stable output. Throws if the dir doesn't exist.
 *
 *  Only REAL patients (meta.json `phi: true`, which the site ETL writes) unless
 *  `includeSynthetic`. The repo ships ~40 synthetic fixtures under
 *  corpus/patients — the directory SITE-GUIDE's deploy command points at — so a
 *  site's results used to include them, two of them asthma patients with real
 *  verdicts in the returned package. */
export function enumeratePatients(dataDir: string, opts: { includeSynthetic?: boolean } = {}): string[] {
  if (!fs.existsSync(dataDir) || !fs.statSync(dataDir).isDirectory()) {
    throw new Error(`--data-dir does not exist or is not a directory: ${dataDir}`);
  }
  const out: string[] = [];
  for (const name of fs.readdirSync(dataDir)) {
    const notesDir = path.join(dataDir, name, "notes");
    if (!fs.existsSync(notesDir) || !fs.statSync(notesDir).isDirectory()) continue;
    const hasTxt = fs.readdirSync(notesDir).some((f) => f.endsWith(".txt"));
    if (!hasTxt) continue;
    if (!opts.includeSynthetic) {
      let phi = false;
      try {
        phi = (JSON.parse(fs.readFileSync(path.join(dataDir, name, "meta.json"), "utf8")) as { phi?: unknown }).phi === true;
      } catch { /* no meta.json → not an ETL-extracted patient */ }
      if (!phi) continue;
    }
    out.push(name);
  }
  return out.sort();
}
