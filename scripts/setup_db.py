"""setup_db.py - Run SQL_SETUP.sql (NiaBot's base schema) without a SQL client.

Run from the project root (uses the DB_* settings from .env):

    python -m scripts.setup_db --pretend     print the statements, change nothing
    python -m scripts.setup_db               create the base ncb_* tables
    python -m scripts.setup_db --migrate     ...then run pending migrations too

    --user <name>   connect as another MySQL user (one with CREATE rights).
                    Password from MIGRATE_DB_PASSWORD, otherwise prompted.
    --yes           skip the "continue?" confirmation (for scripts/CI)

Safe to re-run: every table is CREATE TABLE IF NOT EXISTS and the view is
CREATE OR REPLACE, so existing tables and their data are left alone (an
existing table is NOT altered to match the file - that is what migrations
are for). Stops at the first failing statement.
"""

import argparse
import getpass
import os
import sys
from pathlib import Path

import mysql.connector

from config.database import DB_HOST, DB_NAME, DB_PORT, DB_USER
from scripts import migrate

SETUP_FILE = Path(__file__).resolve().parent.parent / "SQL_SETUP.sql"


def summarize(stmt: str) -> str:
    """First line of a statement, e.g. 'CREATE TABLE IF NOT EXISTS ncb_orders ('."""
    return " ".join(stmt.split())[:80]


def main(argv=None):
    p = argparse.ArgumentParser(prog="python -m scripts.setup_db",
                                description="Run SQL_SETUP.sql against the DB in .env.")
    p.add_argument("--pretend", action="store_true", help="print the SQL instead of running it")
    p.add_argument("--migrate", action="store_true", help="run pending migrations afterwards")
    p.add_argument("--user", help="MySQL user with CREATE rights (password: MIGRATE_DB_PASSWORD or prompt)")
    p.add_argument("--yes", "-y", action="store_true", help="do not ask for confirmation")
    args = p.parse_args(argv)

    statements = migrate.split_statements(SETUP_FILE.read_text(encoding="utf-8"))

    if args.pretend:
        for stmt in statements:
            print(stmt + ";\n")
        print(f"-- {len(statements)} statements (nothing executed)")
        return 0

    target = f"{args.user or DB_USER}@{DB_HOST}:{DB_PORT}/{DB_NAME}"
    print(f"About to run SQL_SETUP.sql ({len(statements)} statements) on {target}")
    if not args.yes and input("Continue? [y/N] ").strip().lower() not in ("y", "yes"):
        print("Cancelled.")
        return 1

    if args.user and not os.getenv("MIGRATE_DB_PASSWORD"):
        # Ask once; migrate.connect() (here and in --migrate) reads it from env.
        os.environ["MIGRATE_DB_PASSWORD"] = getpass.getpass(f"MySQL password for {args.user}: ")

    conn = migrate.connect(args.user)
    try:
        for idx, stmt in enumerate(statements, start=1):
            try:
                migrate.query(conn, stmt)
            except mysql.connector.Error as e:
                print(f"\nFAILED statement {idx}/{len(statements)}:\n{stmt}\n\n{e}")
                return 1
            print(f"OK  {summarize(stmt)}")
    finally:
        conn.close()
    print("\nSQL_SETUP.sql complete.")

    if args.migrate:
        print("\nRunning migrations...")
        margs = ["--user", args.user] if args.user else []
        return migrate.main(margs)
    print("Next: python -m scripts.migrate --pretend, then python -m scripts.migrate")
    return 0


if __name__ == "__main__":
    sys.exit(main())
