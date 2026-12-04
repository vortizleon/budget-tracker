"""Database configuration and session management."""
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.orm import declarative_base
from sqlalchemy.orm import sessionmaker
import os
from pathlib import Path

# Get the project root directory
BASE_DIR = Path(__file__).resolve().parent.parent

# A profile is a separate person's data (own database file, own server port):
# BUDGET_PROFILE=friend -> profiles/friend.db. No profile = the default budgeting.db.
PROFILE = os.getenv("BUDGET_PROFILE", "").strip().lower()
if PROFILE and not PROFILE.isalnum():
    raise SystemExit(f"Invalid profile name {PROFILE!r}: use letters and digits only.")


def _default_database_url() -> str:
    if PROFILE:
        (BASE_DIR / "profiles").mkdir(exist_ok=True)
        return f"sqlite:///{BASE_DIR}/profiles/{PROFILE}.db"
    return f"sqlite:///{BASE_DIR}/budgeting.db"


# Database URL - an explicit DATABASE_URL wins, then the profile, then the default file.
DATABASE_URL = os.getenv("DATABASE_URL") or _default_database_url()

# Create engine
engine = create_engine(
    DATABASE_URL,
    connect_args={"check_same_thread": False},  # Needed for SQLite
    echo=False
)

# Session factory
SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

# Base class for models
Base = declarative_base()


def get_db():
    """Dependency for FastAPI routes to get DB session."""
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def init_db():
    """Initialize database - create all tables."""
    Base.metadata.create_all(bind=engine)
    _add_missing_columns()
    print(f"✓ Database initialized at: {DATABASE_URL}")


def _add_missing_columns():
    """create_all() only creates missing tables, not columns added to
    existing ones - add those here (idempotent, runs every startup)."""
    statement_columns = {c["name"] for c in inspect(engine).get_columns("statements")}
    if "paid_on" not in statement_columns:
        with engine.begin() as conn:
            conn.execute(text("ALTER TABLE statements ADD COLUMN paid_on DATE"))

    transaction_columns = {c["name"] for c in inspect(engine).get_columns("transactions")}
    if "excluded" not in transaction_columns:
        with engine.begin() as conn:
            conn.execute(text("ALTER TABLE transactions ADD COLUMN excluded BOOLEAN NOT NULL DEFAULT 0"))

    plan_columns = {c["name"] for c in inspect(engine).get_columns("card_payoff_plans")}
    if "auto_update" not in plan_columns:
        with engine.begin() as conn:
            conn.execute(text("ALTER TABLE card_payoff_plans ADD COLUMN auto_update BOOLEAN NOT NULL DEFAULT 0"))

    settings_columns = {c["name"] for c in inspect(engine).get_columns("budget_settings")}
    if "cards_by_cycle" not in settings_columns:
        with engine.begin() as conn:
            conn.execute(text("ALTER TABLE budget_settings ADD COLUMN cards_by_cycle BOOLEAN NOT NULL DEFAULT 1"))

    income_columns = {c["name"] for c in inspect(engine).get_columns("income_entries")}
    if "pending" not in income_columns:
        with engine.begin() as conn:
            conn.execute(text("ALTER TABLE income_entries ADD COLUMN pending BOOLEAN NOT NULL DEFAULT 0"))
    if "is_extra" not in income_columns:
        with engine.begin() as conn:
            conn.execute(text("ALTER TABLE income_entries ADD COLUMN is_extra BOOLEAN NOT NULL DEFAULT 0"))

    columns = {c["name"] for c in inspect(engine).get_columns("budgets")}
    if "is_protected" not in columns:
        with engine.begin() as conn:
            conn.execute(text("ALTER TABLE budgets ADD COLUMN is_protected BOOLEAN NOT NULL DEFAULT 0"))
            # Rent and utilities are the essentials the suggestions protect too.
            conn.execute(text(
                "UPDATE budgets SET is_protected = 1 WHERE category_id IN ("
                "SELECT id FROM categories WHERE lower(name) IN "
                "('rent', 'rent/mortgage', 'home/utilities', 'utilities'))"
            ))

    # Card payments and point redemptions aren't spending, so they carry no
    # category (older syncs gave them "Uncategorized" or a rule's category).
    with engine.begin() as conn:
        conn.execute(text(
            "UPDATE transactions SET category_id = NULL "
            "WHERE transaction_type != 'purchase' AND category_id IS NOT NULL"
        ))
