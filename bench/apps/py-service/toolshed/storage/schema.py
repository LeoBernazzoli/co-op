"""The SQLite tables. Dates are ISO strings, booleans 0 or 1."""

SCHEMA = """
CREATE TABLE IF NOT EXISTS items (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    retired INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS members (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    level TEXT NOT NULL,
    blocked INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS loans (
    id TEXT PRIMARY KEY,
    item_id TEXT NOT NULL REFERENCES items(id),
    member_id TEXT NOT NULL REFERENCES members(id),
    taken TEXT NOT NULL,
    due TEXT NOT NULL,
    returned TEXT,
    renewals INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS loans_by_member ON loans(member_id);
CREATE INDEX IF NOT EXISTS loans_by_item ON loans(item_id);
"""
