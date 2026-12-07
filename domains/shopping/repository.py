"""repository.py - Shopping domain persistence: per-chat session state
(ncb_bot_sessions) and the unified chat history table
(ncb_conversation_messages), used for every domain's turns so /api/history
can restore the whole conversation.

`ts_conversation_id` is Typesense's conversational-search thread id (or the
fallback id app.py mints when no domain produced one). `customer_id` is the
numeric Naheed customer id of a verified logged-in customer, else NULL.

There is no cart here: product cards add straight to the host website's
(Magento) cart through static/niabot-widget.js - see static/js/host-cart.js.

Ported from npk_shopping_chatbot/app.py's inline DB helpers, adapted to use
the shared connection pool (database/connection.py, originally from the
operations bot) instead of shopping's own separate MySQLConnectionPool — both
domains now read/write the same database.
"""

import json
import decimal
from datetime import datetime

from database.connection import DatabaseManager
from utils.logger import get_logger

logger = get_logger(__name__)


def to_json_safe(val):
    """Convert MySQL non-JSON-safe types."""
    if isinstance(val, decimal.Decimal):
        return float(val)
    if isinstance(val, bytes):
        return val.decode("utf-8", errors="replace")
    if isinstance(val, datetime):
        return val.isoformat()
    return val


# ─── Session / conversation bookkeeping ───────────────────────────────────────
def ensure_bot_session(sid, ts_conversation_id=None):
    with DatabaseManager() as conn:
        cur = conn.cursor()
        cur.execute(
            "INSERT IGNORE INTO ncb_bot_sessions (session_id, ts_conversation_id) VALUES (%s, %s)",
            (sid, ts_conversation_id),
        )
        if ts_conversation_id:
            cur.execute(
                "UPDATE ncb_bot_sessions SET ts_conversation_id=%s WHERE session_id=%s",
                (ts_conversation_id, sid),
            )
        conn.commit()
        cur.close()


def save_conversation_message(sid, ts_conversation_id, role, message, products=None, cart_action=None,
                              domain=None, customer_id=None, handoff_id=None):
    """Persist one chat turn (user or assistant), from ANY domain, so
    /api/history can restore the full unified chat UI on page reload.
    `domain` is the domain that handled the turn (shopping / operations /
    policy / menu / handoff); `customer_id` the verified numeric customer id
    or None; `handoff_id` links the turn to a human-support handoff
    (domains/handoff) - the column only exists once naheedopsv2's migrations
    ran, so it is only written when set.

    Returns the new row id (the handoff widget uses it for sent/seen ticks),
    or None when the write failed."""
    columns = ["session_id", "ts_conversation_id", "customer_id", "role", "message",
               "products_json", "cart_action_json", "domain"]
    values = [
        sid,
        ts_conversation_id,
        customer_id,
        role,
        message,
        json.dumps(products) if products else None,
        json.dumps(cart_action) if cart_action else None,
        domain,
    ]
    if handoff_id:
        columns.append("handoff_id")
        values.append(handoff_id)
    try:
        with DatabaseManager() as conn:
            cur = conn.cursor()
            cur.execute(
                f"""INSERT INTO ncb_conversation_messages ({", ".join(columns)})
                    VALUES ({", ".join(["%s"] * len(columns))})""",
                tuple(values),
            )
            message_id = cur.lastrowid
            conn.commit()
            cur.close()
        return message_id
    except Exception as e:
        # Logging is best-effort — never let a history-write failure break the
        # actual chat response the user is waiting on.
        logger.error(f"Failed to save conversation message for session {sid}: {e}")
        return None


def session_owner(sid):
    """ncb_bot_sessions.customer_key for this sid ("cust:..." / "dev:..."), or None."""
    with DatabaseManager() as conn:
        cur = conn.cursor(dictionary=True)
        cur.execute("SELECT customer_key FROM ncb_bot_sessions WHERE session_id=%s", (sid,))
        row = cur.fetchone()
        cur.close()
    return row["customer_key"] if row else None


def latest_session_for(customer_key):
    """The customer's session with the newest message (any device), or None."""
    with DatabaseManager() as conn:
        cur = conn.cursor(dictionary=True)
        cur.execute(
            """SELECT cs.session_id
               FROM ncb_bot_sessions cs
               JOIN ncb_conversation_messages cm ON cm.session_id = cs.session_id
               WHERE cs.customer_key = %s
               GROUP BY cs.session_id
               ORDER BY MAX(cm.id) DESC
               LIMIT 1""",
            (customer_key,),
        )
        row = cur.fetchone()
        cur.close()
    return row["session_id"] if row else None


def get_history(sid):
    with DatabaseManager() as conn:
        cur = conn.cursor(dictionary=True)
        cur.execute(
            "SELECT ts_conversation_id FROM ncb_bot_sessions WHERE session_id=%s",
            (sid,),
        )
        row = cur.fetchone()
        conversation_id = row["ts_conversation_id"] if row else None

        # SELECT *: handoff_id / agent_id only exist once naheedopsv2's
        # migrations ran (human-agent handoff).
        cur.execute(
            """SELECT *
               FROM ncb_conversation_messages
               WHERE session_id=%s
               ORDER BY id ASC""",
            (sid,),
        )
        rows = cur.fetchall()
        cur.close()

    agent_ids = {r.get("agent_id") for r in rows if r["role"] == "agent" and r.get("agent_id")}
    agent_names = {}
    if agent_ids:
        from domains.handoff import repository as handoff_repository
        try:
            agent_names = handoff_repository.agent_names(agent_ids)
        except Exception as e:
            logger.warning(f"Could not load agent names for history (sid={sid}): {e}")

    messages = []
    for r in rows:
        try:
            products = json.loads(r["products_json"]) if r["products_json"] else []
        except (TypeError, ValueError):
            products = []
        try:
            cart_action = json.loads(r["cart_action_json"]) if r["cart_action_json"] else None
        except (TypeError, ValueError):
            cart_action = None

        messages.append({
            "id":          r["id"],
            "role":        r["role"],
            "message":     r["message"],
            "products":    products,
            "cart_action": cart_action,
            "handoff_id":  r.get("handoff_id"),
            "agent_name":  agent_names.get(r.get("agent_id")) if r["role"] == "agent" else None,
        })

    return conversation_id, messages


# ─── Follow-up resolution helpers (shopping-specific) ─────────────────────────
def get_last_shown_products(sid):
    with DatabaseManager() as conn:
        cur = conn.cursor(dictionary=True)
        cur.execute(
            """SELECT products_json FROM ncb_conversation_messages
               WHERE session_id=%s AND role='assistant' AND products_json IS NOT NULL
               ORDER BY id DESC LIMIT 1""",
            (sid,),
        )
        row = cur.fetchone()
        cur.close()

    if not row or not row.get("products_json"):
        return []
    try:
        return json.loads(row["products_json"])
    except (TypeError, ValueError):
        return []


def get_last_topic(sid):
    with DatabaseManager() as conn:
        cur = conn.cursor(dictionary=True)
        cur.execute("SELECT last_topic FROM ncb_bot_sessions WHERE session_id=%s", (sid,))
        row = cur.fetchone()
        cur.close()
    return (row or {}).get("last_topic") or None


def set_last_topic(sid, topic):
    with DatabaseManager() as conn:
        cur = conn.cursor()
        cur.execute(
            "UPDATE ncb_bot_sessions SET last_topic=%s WHERE session_id=%s",
            (topic[:512], sid),
        )
        conn.commit()
        cur.close()


def get_conversation_state(sid) -> dict:
    """Structured shopping state for this session (see
    domains/shopping/conversation.py). {} when none yet or unreadable."""
    try:
        with DatabaseManager() as conn:
            cur = conn.cursor(dictionary=True)
            cur.execute("SELECT conversation_state FROM ncb_bot_sessions WHERE session_id=%s", (sid,))
            row = cur.fetchone()
            cur.close()
        raw = (row or {}).get("conversation_state")
        state = json.loads(raw) if raw else {}
        return state if isinstance(state, dict) else {}
    except Exception as e:
        logger.error(f"Failed to read conversation state for session {sid}: {e}")
        return {}


def set_conversation_state(sid, state: dict):
    try:
        with DatabaseManager() as conn:
            cur = conn.cursor()
            cur.execute(
                "UPDATE ncb_bot_sessions SET conversation_state=%s WHERE session_id=%s",
                (json.dumps(state, ensure_ascii=False), sid),
            )
            conn.commit()
            cur.close()
    except Exception as e:
        logger.error(f"Failed to save conversation state for session {sid}: {e}")


def get_recent_messages(sid, limit: int):
    """The last `limit` chat messages of this session, oldest first, from
    every domain. Assistant messages carry the names of the product cards
    they showed, so the conversation model knows what the customer saw."""
    with DatabaseManager() as conn:
        cur = conn.cursor(dictionary=True)
        cur.execute(
            # age_minutes is computed on the DB clock, the same clock that
            # stamped created_at, so app-server timezone can't skew it.
            """SELECT id, role, message, products_json, domain, created_at,
                      TIMESTAMPDIFF(MINUTE, created_at, NOW()) AS age_minutes
               FROM ncb_conversation_messages
               WHERE session_id=%s AND role <> 'system'
               ORDER BY id DESC LIMIT %s""",
            (sid, limit),
        )
        rows = cur.fetchall()
        cur.close()

    messages = []
    for r in reversed(rows):
        try:
            products = json.loads(r["products_json"]) if r["products_json"] else []
        except (TypeError, ValueError):
            products = []
        messages.append({
            "id":         r["id"],
            "role":       r["role"],
            "message":    r["message"],
            "products":   [p.get("product_name", "") for p in products if isinstance(p, dict)],
            "domain":      r["domain"],
            "created_at":  r["created_at"],
            "age_minutes": r["age_minutes"],
        })
    return messages


def get_recently_shown_product_ids(sid, turns: int = 3) -> set:
    """Product ids shown in the last `turns` assistant replies — excluded
    from a "show more" search so the customer sees new products."""
    with DatabaseManager() as conn:
        cur = conn.cursor(dictionary=True)
        cur.execute(
            """SELECT products_json FROM ncb_conversation_messages
               WHERE session_id=%s AND role='assistant' AND products_json IS NOT NULL
               ORDER BY id DESC LIMIT %s""",
            (sid, turns),
        )
        rows = cur.fetchall()
        cur.close()

    ids = set()
    for r in rows:
        try:
            ids.update(str(p.get("product_id")) for p in json.loads(r["products_json"]) if isinstance(p, dict))
        except (TypeError, ValueError):
            continue
    return ids


def get_last_shown_price_range(sid):
    prices = [float(p["price"]) for p in get_last_shown_products(sid) if p.get("price") is not None]
    if not prices:
        return None
    return min(prices), max(prices)
