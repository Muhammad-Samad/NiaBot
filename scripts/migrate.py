"""migrate.py - Laravel-style migration runner for NiaBot's own SQL migrations.

Run from the project root (uses the DB_* settings from .env):

    python -m scripts.migrate                 run every pending migration
    python -m scripts.migrate --pretend       print the SQL that would run, change nothing
    python -m scripts.migrate status          list migrations and whether they ran
    python -m scripts.migrate make add_foo    create migrations/<timestamp>_add_foo.sql

    --user <name>   connect as another MySQL user (e.g. an admin with ALTER rights
                    when the app's user only has SELECT/INSERT/UPDATE/DELETE).
                    Password from MIGRATE_DB_PASSWORD, otherwise prompted.

How it works
  * Migrations are the .sql files in migrations/, run in filename order, so
    every file name starts with a timestamp: YYYY_MM_DD_HHMMSS_name.sql
    (`make` creates one for you). Never rename or edit a file that has already
    run on live - add a new migration instead.
  * Ran migrations are recorded in ncb_migrations (created automatically), one
    batch number per `migrate` run, like Laravel's `migrations` table.
  * Skip guards: a migration may declare what it creates, e.g.
        -- @skip-if column ncb_bot_sessions.customer_key
        -- @skip-if table ncb_chat_customer_memory
        -- @skip-if index sales_order.IDX_SALES_ORDER_RELATION_PARENT_ID
    If ALL guards already exist in the database the file is recorded as ran
    without executing it (fresh DB built from SQL_SETUP.sql, or a change that
    was applied by hand).
  * MySQL commits DDL (ALTER/CREATE) immediately, so a failed migration is not
    rolled back: statements before the failing one stay applied. The runner
    stops at the first error and does not record that file; fix the DB or the
    file, then run again. There is no `rollback` command - each file keeps
    its rollback SQL in comments at the bottom.
  * Statements are split on `;` (quotes and comments respected). DELIMITER
    blocks (procedures/triggers) are not supported.
"""

import argparse
import getpass
import os
import re
import sys
from datetime import datetime
from pathlib import Path

import mysql.connector

from config.database import DB_HOST, DB_NAME, DB_PASSWORD, DB_PORT, DB_USER

MIGRATIONS_DIR = Path(__file__).resolve().parent.parent / "migrations"
TABLE = "ncb_migrations"
LOCK_NAME = "niabot_migrate"
FILE_RE = re.compile(r"^\d{4}_\d{2}_\d{2}_\d{6}_[a-z0-9_]+\.sql$")
GUARD_RE = re.compile(r"^--\s*@skip-if\s+(column|table|index)\s+(\S+)\s*$", re.I | re.M)

TEMPLATE = """-- {name}
--
-- What this changes and why (and which code needs it).

-- Optional: if ALL guards already exist the file is recorded as ran without
-- executing. Formats: column <table>.<column> | table <table> | index <table>.<index>
-- @skip-if column ncb_example.new_column

ALTER TABLE ncb_example
    ADD COLUMN new_column VARCHAR(64) NULL;

-- Rollback:
-- ALTER TABLE ncb_example DROP COLUMN new_column;
"""


# ─── SQL parsing ──────────────────────────────────────────────────────────────

def split_statements(sql: str) -> list[str]:
    """Split a script on `;`, ignoring ones inside quotes or comments.
    Comments are dropped from the returned statements."""
    statements, buf = [], []
    i, n = 0, len(sql)
    quote = None
    while i < n:
        c = sql[i]
        if quote:
            buf.append(c)
            if c == "\\" and quote != "`" and i + 1 < n:
                buf.append(sql[i + 1])
                i += 2
                continue
            if c == quote:
                if i + 1 < n and sql[i + 1] == quote:  # doubled quote '' inside string
                    buf.append(sql[i + 1])
                    i += 2
                    continue
                quote = None
            i += 1
            continue
        if c in ("'", '"', "`"):
            quote = c
            buf.append(c)
        elif c == "#" or (c == "-" and sql[i:i + 2] == "--" and (i + 2 >= n or sql[i + 2] in " \t\r\n")):
            end = sql.find("\n", i)
            i = n if end == -1 else end
            continue
        elif c == "/" and sql[i:i + 2] == "/*":
            end = sql.find("*/", i + 2)
            i = n if end == -1 else end + 2
            buf.append(" ")
            continue
        elif c == ";":
            stmt = "".join(buf).strip()
            if stmt:
                statements.append(stmt)
            buf = []
        else:
            buf.append(c)
        i += 1
    if quote:
        raise ValueError(f"unterminated {quote} quote")
    stmt = "".join(buf).strip()
    if stmt:
        statements.append(stmt)
    for s in statements:
        if re.match(r"^DELIMITER\b", s, re.I):
            raise ValueError("DELIMITER is not supported")
    return statements


def parse_guards(sql: str) -> list[tuple[str, str]]:
    return [(kind.lower(), target) for kind, target in GUARD_RE.findall(sql)]


# ─── Database helpers ─────────────────────────────────────────────────────────

def connect(user: str | None):
    if user:
        password = os.getenv("MIGRATE_DB_PASSWORD") or getpass.getpass(f"MySQL password for {user}: ")
    else:
        user, password = DB_USER, DB_PASSWORD
    return mysql.connector.connect(
        host=DB_HOST, port=int(DB_PORT), database=DB_NAME,
        user=user, password=password, autocommit=True,
    )


def query(conn, sql, params=()):
    cur = conn.cursor()
    try:
        cur.execute(sql, params)
        return cur.fetchall() if cur.with_rows else []
    finally:
        cur.close()


def table_exists(conn, table) -> bool:
    return bool(query(conn, "SELECT 1 FROM information_schema.tables "
                            "WHERE table_schema = DATABASE() AND table_name = %s", (table,)))


def guard_exists(conn, kind, target) -> bool:
    if kind == "table":
        return table_exists(conn, target)
    table, _, name = target.partition(".")
    if not name:
        raise ValueError(f"@skip-if {kind} needs <table>.<name>, got {target!r}")
    if kind == "column":
        sql = ("SELECT 1 FROM information_schema.columns "
               "WHERE table_schema = DATABASE() AND table_name = %s AND column_name = %s")
    else:
        sql = ("SELECT 1 FROM information_schema.statistics "
               "WHERE table_schema = DATABASE() AND table_name = %s AND index_name = %s")
    return bool(query(conn, sql, (table, name)))


def ensure_table(conn):
    query(conn, f"""CREATE TABLE IF NOT EXISTS {TABLE} (
        id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        migration VARCHAR(255) NOT NULL UNIQUE,
        batch INT UNSIGNED NOT NULL,
        skipped TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1 = guards matched, SQL not executed',
        ran_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) ENGINE = InnoDB""")


def ran_migrations(conn) -> dict[str, tuple[int, int, datetime]]:
    if not table_exists(conn, TABLE):
        return {}
    rows = query(conn, f"SELECT migration, batch, skipped, ran_at FROM {TABLE} ORDER BY id")
    return {m: (b, s, r) for m, b, s, r in rows}


def migration_files() -> list[Path]:
    files = sorted(MIGRATIONS_DIR.glob("*.sql"))
    bad = [f.name for f in files if not FILE_RE.match(f.name)]
    if bad:
        sys.exit("Migration file names must look like YYYY_MM_DD_HHMMSS_name.sql "
                 "(lowercase, underscores). Rename: " + ", ".join(bad))
    return files


# ─── Commands ─────────────────────────────────────────────────────────────────

def cmd_migrate(args):
    files = migration_files()
    conn = connect(args.user)
    try:
        done = ran_migrations(conn)
        pending = [f for f in files if f.stem not in done]
        if not pending:
            print("Nothing to migrate.")
            return 0

        if args.pretend:
            for f in pending:
                sql = f.read_text(encoding="utf-8")
                guards = parse_guards(sql)
                print(f"\n== {f.name}")
                if guards and all(guard_exists(conn, k, t) for k, t in guards):
                    print("   (would be SKIPPED: all @skip-if guards already exist)")
                    continue
                for stmt in split_statements(sql):
                    print(stmt + ";\n")
            return 0

        if query(conn, "SELECT GET_LOCK(%s, 0)", (LOCK_NAME,))[0][0] != 1:
            print("Another migrate run holds the lock; try again when it finishes.")
            return 1
        try:
            ensure_table(conn)
            batch = (query(conn, f"SELECT COALESCE(MAX(batch), 0) FROM {TABLE}")[0][0] or 0) + 1
            for f in pending:
                sql = f.read_text(encoding="utf-8")
                guards = parse_guards(sql)
                if guards and all(guard_exists(conn, k, t) for k, t in guards):
                    query(conn, f"INSERT INTO {TABLE} (migration, batch, skipped) VALUES (%s, %s, 1)",
                          (f.stem, batch))
                    print(f"SKIPPED  {f.name}  (already in the database)")
                    continue

                statements = split_statements(sql)
                print(f"Migrating {f.name} ({len(statements)} statements)")
                for idx, stmt in enumerate(statements, start=1):
                    try:
                        query(conn, stmt)
                    except mysql.connector.Error as e:
                        print(f"\nFAILED   {f.name}, statement {idx}/{len(statements)}:\n{stmt}\n\n{e}")
                        if idx > 1:
                            print(f"\nStatements 1-{idx - 1} of this file WERE applied (MySQL DDL "
                                  "cannot be rolled back). Fix the DB or the file, then run again.")
                        return 1
                query(conn, f"INSERT INTO {TABLE} (migration, batch) VALUES (%s, %s)", (f.stem, batch))
                print(f"DONE     {f.name}")
            print(f"\nBatch {batch} complete.")
            return 0
        finally:
            query(conn, "SELECT RELEASE_LOCK(%s)", (LOCK_NAME,))
    finally:
        conn.close()


def cmd_status(args):
    files = migration_files()
    conn = connect(args.user)
    try:
        done = ran_migrations(conn)
    finally:
        conn.close()
    names = {f.stem for f in files}
    width = max((len(f.stem) for f in files), default=20)
    print(f"{'Migration':<{width}}  Status")
    for f in files:
        if f.stem in done:
            batch, skipped, ran_at = done[f.stem]
            note = f"Ran (batch {batch}, {ran_at:%Y-%m-%d %H:%M})" + ("  [skipped: guards]" if skipped else "")
        else:
            note = "PENDING"
        print(f"{f.stem:<{width}}  {note}")
    for missing in (m for m in done if m not in names):
        print(f"{missing:<{width}}  Ran, but the file is missing from migrations/")
    return 0


def cmd_make(args):
    slug = re.sub(r"[^a-z0-9]+", "_", args.name.lower()).strip("_")
    if not slug:
        sys.exit("Give a name, e.g. add_rating_to_ncb_bot_sessions")
    path = MIGRATIONS_DIR / f"{datetime.now():%Y_%m_%d_%H%M%S}_{slug}.sql"
    path.write_text(TEMPLATE.format(name=slug), encoding="utf-8", newline="\n")
    print(f"Created {path.relative_to(MIGRATIONS_DIR.parent)}")
    return 0


def main(argv=None):
    p = argparse.ArgumentParser(prog="python -m scripts.migrate",
                                description="Run NiaBot SQL migrations (like php artisan migrate).")
    p.add_argument("command", nargs="?", default="migrate", choices=["migrate", "status", "make"])
    p.add_argument("name", nargs="?", help="migration name for `make`")
    p.add_argument("--pretend", action="store_true", help="print the SQL instead of running it")
    p.add_argument("--user", help="MySQL user with ALTER/CREATE rights (password: MIGRATE_DB_PASSWORD or prompt)")
    args = p.parse_args(argv)

    if args.command == "make":
        if not args.name:
            p.error("make needs a name, e.g. make add_rating_to_ncb_bot_sessions")
        return cmd_make(args)
    if args.command == "status":
        return cmd_status(args)
    return cmd_migrate(args)


if __name__ == "__main__":
    sys.exit(main())
