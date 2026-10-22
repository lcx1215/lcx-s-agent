#!/usr/bin/env python3
"""Archive old broker-history rows out of the position ledger.

The table is append-only by trigger, so this tool:
  1. copies rows older than a cutoff into a separate archive database,
  2. verifies counts and a random sample byte-for-byte,
  3. drops the no-delete trigger, deletes the archived range, rebuilds the trigger,
  4. verifies the remaining count, then VACUUMs.

Every step is verified before the next one runs, and the caller supplies the
database path so the same tool can be proven on a copy before touching the live
book. Re-running is safe: already-archived rows are no longer in range.

Usage:
  python3 lcx-finance-ledger-archive.py <db> --keep 15000 [--archive <path>] [--dry-run]
"""

from __future__ import annotations

import argparse
import os
import random
import sqlite3
import sys

TRIGGER_NO_DELETE = (
    "CREATE TRIGGER finance_broker_history_no_delete BEFORE DELETE ON "
    "finance_broker_history BEGIN SELECT RAISE(ABORT,'broker history is append-only'); END"
)
TABLE_SQL = (
    "CREATE TABLE IF NOT EXISTS finance_broker_history ("
    "sequence INTEGER PRIMARY KEY, ref TEXT NOT NULL UNIQUE, body TEXT NOT NULL)"
)


def fail(message: str) -> "None":
    print(f"ABORT: {message}", file=sys.stderr)
    raise SystemExit(1)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("database")
    parser.add_argument("--keep", type=int, default=15000, help="rows to keep (newest)")
    parser.add_argument("--archive", default=None, help="archive database path")
    parser.add_argument("--sample", type=int, default=200)
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    db_path = os.path.abspath(args.database)
    if not os.path.exists(db_path):
        fail(f"database not found: {db_path}")
    archive_path = args.archive or db_path.replace(".sqlite", "-archive.sqlite")
    if os.path.abspath(archive_path) == db_path:
        fail("archive path must differ from the source database")

    con = sqlite3.connect(db_path)
    cur = con.cursor()

    cur.execute("SELECT COUNT(*) FROM finance_broker_history")
    total = cur.fetchone()[0]
    if total <= args.keep:
        print(f"nothing to archive: total={total} keep={args.keep}")
        con.close()
        return 0

    cur.execute(
        "SELECT sequence FROM finance_broker_history ORDER BY sequence DESC LIMIT 1 OFFSET ?",
        (args.keep - 1,),
    )
    cutoff_row = cur.fetchone()
    if cutoff_row is None:
        fail("could not determine cutoff sequence")
    cutoff = cutoff_row[0]

    cur.execute(
        "SELECT COUNT(*) FROM finance_broker_history WHERE sequence <= ?", (cutoff,)
    )
    in_range = cur.fetchone()[0]
    print(f"total={total} keep={args.keep} cutoff_seq={cutoff} archive_rows={in_range}")

    if args.dry_run:
        con.close()
        print("dry run: no changes written")
        return 0

    # The ledger is a hash chain: every record's previousRef names the previous
    # record's ref. Removing a prefix severs the link at the boundary and every
    # later read fails with "broker history chain mismatch" (observed once; the
    # backup restored it). Refuse rather than corrupt the chain.
    import json as _json

    cur.execute("SELECT ref FROM finance_broker_history WHERE sequence=?", (cutoff,))
    boundary_ref = cur.fetchone()
    cur.execute("SELECT body FROM finance_broker_history WHERE sequence=?", (cutoff + 1,))
    next_body = cur.fetchone()
    if boundary_ref and next_body:
        try:
            next_prev = _json.loads(next_body[0]).get("previousRef")
        except Exception:  # noqa: BLE001 - unparseable body is itself a reason to stop
            fail(f"cannot parse body at sequence {cutoff + 1}; refusing to archive")
        if next_prev == boundary_ref[0]:
            fail(
                "archiving this range would break the hash chain at the boundary; "
                "the ledger is append-only by construction. Use month-partitioned "
                "databases instead of trimming a prefix."
            )

    arc = sqlite3.connect(archive_path)
    arc_cur = arc.cursor()
    arc_cur.execute(TABLE_SQL)
    arc.commit()

    cur.execute(
        "SELECT sequence, ref, body FROM finance_broker_history WHERE sequence <= ? ORDER BY sequence",
        (cutoff,),
    )
    copied = 0
    batch: list[tuple[int, str, str]] = []
    sample_rows: list[tuple[int, str, str]] = []
    for row in cur:
        batch.append(row)
        if len(batch) >= 2000:
            arc_cur.executemany(
                "INSERT OR REPLACE INTO finance_broker_history VALUES (?,?,?)", batch
            )
            sample_rows.extend(random.sample(batch, min(3, len(batch))))
            copied += len(batch)
            batch = []
    if batch:
        arc_cur.executemany("INSERT OR REPLACE INTO finance_broker_history VALUES (?,?,?)", batch)
        sample_rows.extend(random.sample(batch, min(3, len(batch))))
        copied += len(batch)
    arc.commit()

    # Verify 1: row counts on both sides agree with the range.
    arc_cur.execute("SELECT COUNT(*) FROM finance_broker_history")
    archived = arc_cur.fetchone()[0]
    if archived != in_range:
        fail(f"archive count mismatch: expected {in_range}, wrote {archived}")
    if copied != in_range:
        fail(f"copy count mismatch: expected {in_range}, copied {copied}")

    # Verify 2: sampled rows are byte-identical.
    for seq, ref, body in sample_rows[: args.sample]:
        arc_cur.execute("SELECT ref, body FROM finance_broker_history WHERE sequence=?", (seq,))
        found = arc_cur.fetchone()
        if found is None or found[0] != ref or found[1] != body:
            fail(f"sample mismatch at sequence {seq}")
    print(f"archive verified: rows={archived} sample={len(sample_rows[: args.sample])}")

    # Verify 3: every in-range sequence exists in the archive (cheap range check).
    arc_cur.execute("SELECT MIN(sequence), MAX(sequence) FROM finance_broker_history")
    arc_min, arc_max = arc_cur.fetchone()
    cur.execute("SELECT MIN(sequence), MAX(sequence) FROM finance_broker_history WHERE sequence <= ?", (cutoff,))
    src_min, src_max = cur.fetchone()
    if (arc_min, arc_max) != (src_min, src_max):
        fail(f"sequence range mismatch: archive={arc_min}..{arc_max} source={src_min}..{src_max}")

    # Delete the archived range. The append-only trigger is dropped for this one
    # statement and rebuilt immediately; the archive is the evidence that no
    # observation was lost.
    con.execute("BEGIN IMMEDIATE")
    try:
        con.execute("DROP TRIGGER IF EXISTS finance_broker_history_no_delete")
        con.execute("DELETE FROM finance_broker_history WHERE sequence <= ?", (cutoff,))
        con.execute(TRIGGER_NO_DELETE)
        con.commit()
    except Exception as error:  # noqa: BLE001 - roll back and surface the cause
        con.rollback()
        fail(f"delete failed and was rolled back: {error}")

    cur.execute("SELECT COUNT(*) FROM finance_broker_history")
    remain = cur.fetchone()[0]
    if remain != total - archived:
        fail(f"remaining count mismatch: expected {total - archived}, got {remain}")

    # Rebuild the no-update trigger too, in case it was dropped by an older run.
    con.execute(
        "CREATE TRIGGER IF NOT EXISTS finance_broker_history_no_update BEFORE UPDATE ON "
        "finance_broker_history BEGIN SELECT RAISE(ABORT,'broker history is append-only'); END"
    )
    con.commit()

    print("vacuuming...")
    con.execute("VACUUM")
    con.close()
    arc.close()

    print(
        f"done: archived={archived} remain={remain} "
        f"db={os.path.getsize(db_path) / 1048576:.0f}MB "
        f"archive={os.path.getsize(archive_path) / 1048576:.0f}MB"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
