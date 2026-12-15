#!/usr/bin/env node
/**
 * Archive dated daily artifacts (thinking / stdout / review / research) out of the hot
 * state dir into a gzip archive. NEVER deletes: files are moved after a byte-for-byte
 * verified gzip copy exists, and a manifest records sha256 + original path for rollback.
 *
 * Safety contract:
 *  - default is DRY RUN; nothing is written unless --apply is passed.
 *  - only files with a parseable date in the name OLDER than --min-age-days are eligible.
 *    Default 45 days > the 30-day outcome horizon (finance-outcome-backfill.ts), so a
 *    sample still awaiting settlement is never moved.
 *  - *-latest.json, sqlite ledgers, and undated files are excluded by construction.
 *  - gzip copy is written to a temp file, verified by decompress + sha256, then the
 *    original is unlinked only after verification succeeds.
 *
 * Usage:
 *   node --import tsx scripts/operator/lcx-finance-artifact-archive.ts \
 *     [--dir state/finance] [--min-age-days 45] [--apply] [--json]
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

type ArtifactKind = { prefix: string; suffix: string; label: string };

// Dated daily artifacts only. Each must end with a YYYY-MM-DD token before its suffix
// (possibly with an .attempt-N.stdout middle). Undated/latest/ledger files never match.
const ARTIFACTS: readonly ArtifactKind[] = [
  { prefix: "night-review-evidence-", suffix: ".json", label: "night_review_evidence" },
  { prefix: "night-reflection-", suffix: ".json", label: "night_reflection" },
  { prefix: "agent-self-reflection-", suffix: ".json", label: "self_reflection" },
  { prefix: "thinking-cycle-", suffix: ".json", label: "thinking_cycle" },
  { prefix: "premarket-research-", suffix: ".stdout.json", label: "premarket_stdout" },
  { prefix: "world-research-", suffix: ".json", label: "world_research" },
  { prefix: "world-research-", suffix: ".md", label: "world_research_md" },
];

const DATE_RE = /(\d{4}-\d{2}-\d{2})/u;

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function classify(name: string): { kind: ArtifactKind; date: string } | null {
  for (const kind of ARTIFACTS) {
    if (!name.startsWith(kind.prefix) || !name.endsWith(kind.suffix)) {
      continue;
    }
    const m = name.match(DATE_RE);
    if (!m) {
      continue;
    }
    // Reject the live snapshots that share a prefix family but carry no usable date.
    if (name.includes("latest")) {
      continue;
    }
    return { kind, date: m[1] };
  }
  return null;
}

function parseArgs(argv: readonly string[]) {
  const value = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i < 0 ? undefined : argv[i + 1];
  };
  return {
    dir: value("--dir") ?? "state/finance",
    minAgeDays: Number(value("--min-age-days") ?? "45"),
    apply: argv.includes("--apply"),
    json: argv.includes("--json"),
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!Number.isFinite(args.minAgeDays) || args.minAgeDays <= 30) {
    console.error("ABORT: --min-age-days must be > 30 (the outcome settlement horizon)");
    process.exit(1);
  }
  const dir = path.resolve(args.dir);
  if (!fs.existsSync(dir)) {
    console.error(`ABORT: state dir not found: ${dir}`);
    process.exit(1);
  }
  const cutoff = Date.now() - args.minAgeDays * 24 * 60 * 60 * 1000;

  const candidates: {
    file: string;
    rel: string;
    date: string;
    label: string;
    bytes: number;
    sha: string;
    reason?: string;
  }[] = [];

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile()) {
      continue;
    }
    const hit = classify(entry.name);
    if (!hit) {
      continue;
    }
    const file = path.join(dir, entry.name);
    const datedMs = Date.parse(`${hit.date}T00:00:00Z`);
    const eligible = Number.isFinite(datedMs) && datedMs <= cutoff;
    const bytes = fs.statSync(file).size;
    const sha = eligible ? sha256(fs.readFileSync(file)) : "";
    candidates.push({
      file,
      rel: entry.name,
      date: hit.date,
      label: hit.kind.label,
      bytes,
      sha,
      reason: eligible ? undefined : "within retention window or bad date",
    });
  }

  const eligible = candidates.filter((c) => !c.reason);
  const skipped = candidates.filter((c) => c.reason);
  const totalBytes = eligible.reduce((s, c) => s + c.bytes, 0);

  const manifest: {
    schemaVersion: string;
    generatedAt: string;
    minAgeDays: number;
    applied: boolean;
    archived: {
      original: string;
      archive: string;
      date: string;
      label: string;
      bytes: number;
      sha256: string;
    }[];
  } = {
    schemaVersion: "lcx_finance_artifact_archive_v1",
    generatedAt: new Date().toISOString(),
    minAgeDays: args.minAgeDays,
    applied: args.apply,
    archived: [],
  };

  if (args.apply) {
    for (const c of eligible) {
      const year = c.date.slice(0, 4);
      const archiveDir = path.join(path.dirname(dir), "archive", "daily", year);
      fs.mkdirSync(archiveDir, { recursive: true });
      const archiveFile = path.join(archiveDir, `${c.rel}.gz`);
      if (fs.existsSync(archiveFile)) {
        // A prior run may have crashed after rename but before unlink, leaving BOTH the
        // verified gz and the source. Re-running must converge, not skip forever: decompress
        // the gz and compare to the source. Identical means a complete copy exists, so the
        // source can be safely removed. Divergent means do not touch anything.
        let restored: Buffer;
        try {
          restored = gunzipSync(fs.readFileSync(archiveFile));
        } catch {
          console.error(`SKIP (archive unreadable): ${c.rel}`);
          continue;
        }
        const source = fs.readFileSync(c.file);
        if (!restored.equals(source)) {
          console.error(`SKIP (archive differs from source): ${c.rel}`);
          continue;
        }
        fs.unlinkSync(c.file);
        manifest.archived.push({
          original: c.file,
          archive: archiveFile,
          date: c.date,
          label: c.label,
          bytes: c.bytes,
          sha256: c.sha,
        });
        continue;
      }
      const raw = fs.readFileSync(c.file);
      const gz = gzipSync(raw);
      const tmp = `${archiveFile}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, gz, { mode: 0o600 });
      // Verify by decompressing back to the exact original bytes before touching source.
      const restored = gunzipSync(fs.readFileSync(tmp));
      if (sha256(restored) !== c.sha) {
        fs.unlinkSync(tmp);
        console.error(`ABORT: gzip verification failed for ${c.rel}; source untouched`);
        process.exit(1);
      }
      fs.renameSync(tmp, archiveFile);
      fs.unlinkSync(c.file);
      manifest.archived.push({
        original: c.file,
        archive: archiveFile,
        date: c.date,
        label: c.label,
        bytes: c.bytes,
        sha256: c.sha,
      });
    }
    const manifestPath = path.join(
      path.dirname(dir),
      "archive",
      `daily-manifest-${Date.now()}.json`,
    );
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    console.log(`manifest: ${manifestPath}`);
  }

  if (args.json) {
    console.log(
      JSON.stringify(
        {
          mode: args.apply ? "apply" : "dry-run",
          stateDir: dir,
          minAgeDays: args.minAgeDays,
          eligibleCount: eligible.length,
          eligibleBytes: totalBytes,
          skippedCount: skipped.length,
          archived: manifest.archived,
          candidates: eligible.map((c) => ({
            file: c.rel,
            date: c.date,
            label: c.label,
            bytes: c.bytes,
          })),
        },
        null,
        2,
      ),
    );
  } else {
    console.log(
      `${args.apply ? "APPLY" : "DRY RUN"}: ${eligible.length} files eligible (${(totalBytes / 1024 / 1024).toFixed(1)} MB), ${skipped.length} within retention skipped`,
    );
    for (const c of eligible.slice(0, 12)) {
      console.log(`  ${c.date}  ${String(c.label).padEnd(22)} ${c.rel}`);
    }
    if (eligible.length > 12) {
      console.log(`  ... and ${eligible.length - 12} more`);
    }
    if (!args.apply) {
      console.log("Nothing moved. Pass --apply to archive after review.");
    }
  }
}

main();
