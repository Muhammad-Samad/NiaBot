"""service.py - Human-agent handoff flow.

  start()            - queue a handoff (after the detector fired or the AI
                       crashed), tell the customer, ask naheedopsv2 to assign
  find_active()      - the customer's waiting/open handoff, if any
  customer_message() - while a handoff is active the AI is paused: the
                       message is stored for the agent, no AI reply
  updates()          - agent replies / status for the widget (fetched when a
                       Reverb event arrives, or by fallback polling)

All handoff messages go into ncb_conversation_messages (with handoff_id), so
/api/history shows one continuous chat: NiaBot, the agent, then NiaBot again
once the agent closes the conversation in naheedopsv2.
"""

import hashlib
import hmac
import re
import threading
import time
from datetime import datetime, time as dtime, timedelta, timezone

import requests

from config.handoff import (
    HANDOFF_ENABLED,
    HANDOFF_SUPPORT_END,
    HANDOFF_SUPPORT_START,
    HANDOFF_SUPPORT_TIMEZONE,
    NIABOT_HANDOFF_SECRET,
    OPS_BASE_URL,
    OPS_REQUEST_TIMEOUT,
    POLL_INTERVAL_MS,
)
from domains.handoff import detector, realtime, repository
from domains.shopping import repository as chat_repository
from utils.logger import get_logger

logger = get_logger(__name__)

DOMAIN = "handoff"

TRANSFER_TEXT = (
    "I'm transferring you to our Naheed Customer Support team now. "
    "The agent will see our conversation so far, so you won't need to repeat yourself."
)
QUEUE_TEXT = (
    "All our agents are helping other customers at the moment - you are number {position} in the queue. "
    "Please stay in this chat; an agent will reply here as soon as possible."
)
CONNECTING_TEXT = "An agent will reply to you here in a moment."
# Customer asked for a human while live chat support is switched off (HANDOFF_ENABLED=false).
UNAVAILABLE_TEXT = (
    "I'm sorry, our Customer Support chat service is not available right now. We apologize for the "
    "inconvenience. If it's urgent, you can reach our Customer Support team directly at "
    "(021) 111-624-333, and they'll be happy to assist you further."
)


# Technical failure (AI/search down): NiaBot apologises and ASKS before
# transferring; the handoff starts only once the customer accepts. The
# numbered options render as buttons in the widget (static/js/options.js).
OFFER_TEXT = (
    "I'm really sorry, our AI assistant is not available right now due to a technical issue, so I'm "
    "unable to help with your request at the moment. We apologize for the inconvenience.\n\n"
    "If you'd like, I can connect you with our Naheed Customer Support team and an agent will assist "
    "you right here in this chat.\n\n"
    "Please choose an option:\n"
    "1. Yes, connect me to Customer Support\n"
    "2. No, thanks"
)
OFFER_DECLINED_TEXT = (
    "No problem. Sorry again for the trouble - please try again in a little while. "
    "If you need help sooner, just ask me to connect you with Customer Support."
)
# Key in ncb_bot_sessions.conversation_state holding a pending offer.
_OFFER_KEY = "handoff_offer"

_YES_RE = re.compile(
    r"^\s*(1|yes|y|yeah|yep|yup|sure|ok|okay|please|haan|han|ha|haa|ji|jee|jii|g|zaroor|zarur|"
    r"theek hai|thik hai|connect|connect me)\b",
    re.IGNORECASE,
)
_NO_RE = re.compile(
    r"^\s*(2|no|n|nope|nah|na|nahi|nahin|nai|not now|later|no thanks|no thank you)\b"
    r"|\b(don'?t|do not|nahi|nahin)\b",
    re.IGNORECASE,
)


def enabled() -> bool:
    return HANDOFF_ENABLED


# ─── Ask-first transfer (technical failure) ───────────────────────────────────
def needs_consent(reason: str) -> bool:
    """Reasons where the customer is asked before being transferred."""
    return reason == detector.TECHNICAL_FAILURE


def offer(
    sid: str,
    conversation_id: str,
    customer_id: int | None,
    user_msg: str,
    reason: str,
    detail: str | None,
) -> dict:
    """Apologises that the AI is unavailable and offers a transfer. The offer
    is remembered on the session; take_offer_reply() handles the answer."""
    state = chat_repository.get_conversation_state(sid)
    state[_OFFER_KEY] = {"reason": reason, "detail": detail}
    chat_repository.set_conversation_state(sid, state)
    logger.info(f"Handoff offered: reason={reason} sid={sid}")
    return _ai_reply(sid, conversation_id, customer_id, user_msg, OFFER_TEXT)


def take_offer_reply(sid: str, user_msg: str) -> tuple[str, tuple[str, str | None] | None] | None:
    """When a transfer offer is pending, consumes it (it is valid for one
    reply only) and returns:
      ("accept",  (reason, detail)) - customer agreed: start the handoff
      ("decline", None)             - customer said no
    None when no offer is pending or the reply is neither (the message then
    goes to NiaBot as usual)."""
    try:
        state = chat_repository.get_conversation_state(sid)
    except Exception:
        return None
    pending = state.pop(_OFFER_KEY, None)
    if not pending:
        return None
    chat_repository.set_conversation_state(sid, state)

    text = (user_msg or "").strip()
    if _NO_RE.search(text):
        return "decline", None
    if _YES_RE.search(text):
        return "accept", (pending.get("reason") or detector.TECHNICAL_FAILURE, pending.get("detail"))
    return None


def decline_response(
    sid: str, conversation_id: str, customer_id: int | None, user_msg: str
) -> dict:
    logger.info(f"Handoff offer declined: sid={sid}")
    return _ai_reply(sid, conversation_id, customer_id, user_msg, OFFER_DECLINED_TEXT)


# ─── Support working hours ────────────────────────────────────────────────────
def _parse_hhmm(value: str) -> dtime | None:
    try:
        hour, minute = value.split(":")
        return dtime(int(hour), int(minute))
    except (ValueError, AttributeError):
        return None


def _support_window() -> tuple[dtime, dtime] | None:
    """(start, end) from the env, None = open 24/7 (unset or invalid)."""
    start, end = _parse_hhmm(HANDOFF_SUPPORT_START), _parse_hhmm(HANDOFF_SUPPORT_END)
    if start is None or end is None or start == end:
        if HANDOFF_SUPPORT_START or HANDOFF_SUPPORT_END:
            logger.warning(
                "HANDOFF_SUPPORT_START/END invalid or equal - treating support as available 24/7"
            )
        return None
    return start, end


def _now_local() -> datetime:
    try:
        from zoneinfo import ZoneInfo

        return datetime.now(ZoneInfo(HANDOFF_SUPPORT_TIMEZONE))
    except Exception:
        logger.warning(f"Unknown timezone {HANDOFF_SUPPORT_TIMEZONE!r}, using UTC+5")
        return datetime.now(timezone(timedelta(hours=5)))


def support_open(now: datetime | None = None) -> bool:
    """Whether Customer Support is staffed right now (HANDOFF_SUPPORT_* env)."""
    window = _support_window()
    if window is None:
        return True
    start, end = window
    current = (now or _now_local()).time().replace(second=0, microsecond=0)
    if start < end:
        return start <= current < end
    return current >= start or current < end  # crosses midnight


def _clock(value: dtime) -> str:
    return value.strftime("%I:%M %p").lstrip("0")


def _hours_label() -> str:
    start, end = _support_window()
    return f"{_clock(start)} to {_clock(end)}"


def after_hours_response(
    sid: str,
    conversation_id: str,
    customer_id: int | None,
    user_msg: str,
    reason: str,
    ai_answer: str | None,
) -> dict | None:
    """When support is closed: no handoff is queued, NiaBot stays in charge and
    tells the customer when agents are available. Returns the /api/chat
    response (mode "ai"), or None while support is open."""
    if support_open():
        return None

    hours = _hours_label()
    if reason == detector.CUSTOMER_REQUEST:
        text = (
            f"I understand you'd like to speak with a support agent. Our Customer Support team is available "
            f"daily from {hours}, and it's currently outside these hours. Please message us again during "
            f"that time and an agent will be happy to help. In the meantime, I can still help you with "
            f"orders, products and general questions."
        )
    elif reason == detector.TECHNICAL_FAILURE:
        text = (
            f"Sorry, I ran into a problem while handling your request. Our Customer Support team is available "
            f"daily from {hours} and is currently offline, so please try again in a little while or contact "
            f"us during those hours."
        )
    else:
        preface = detector.strip_support_contact(ai_answer or "", reason)
        text = (
            (f"{preface}\n\n" if preface else "")
            + f"This needs help from our Customer Support team, who are available daily from {hours} and are "
            f"currently offline. Please reach out again during those hours and an agent will assist you. "
            f"I'm still here for anything else I can help with."
        )

    logger.info(f"Handoff skipped, support closed: reason={reason} sid={sid}")
    return _ai_reply(sid, conversation_id, customer_id, user_msg, text)


def unavailable_response(
    sid: str, conversation_id: str, customer_id: int | None, user_msg: str
) -> dict:
    """Customer asked for an agent while handoff is disabled: fixed apology
    with the helpline instead of the AI's own wording."""
    logger.info(f"Handoff disabled, customer asked for an agent: sid={sid}")
    return _ai_reply(sid, conversation_id, customer_id, user_msg, UNAVAILABLE_TEXT)


def _ai_reply(
    sid: str, conversation_id: str, customer_id: int | None, user_msg: str, text: str
) -> dict:
    """Stores the turn and returns a plain NiaBot (mode "ai") /api/chat response."""
    chat_repository.save_conversation_message(
        sid,
        conversation_id,
        "user",
        user_msg,
        domain=DOMAIN,
        customer_id=customer_id,
    )
    chat_repository.save_conversation_message(
        sid,
        conversation_id,
        "assistant",
        text,
        domain=DOMAIN,
        customer_id=customer_id,
    )
    return {
        "answer": text,
        "sid": sid,
        "conversation_id": conversation_id,
        "products": [],
        "cart_action": None,
        "mode": "ai",
    }


def detect(result: dict) -> tuple[str, str] | None:
    trigger = detector.detect(result)
    if not HANDOFF_ENABLED and (not trigger or trigger[0] != detector.CUSTOMER_REQUEST):
        # Disabled: only an explicit "talk to an agent" request is reported,
        # so the customer gets the "chat support unavailable" reply.
        return None
    return trigger


def find_active(sid: str, customer_id: int | None) -> dict | None:
    """Never raises: a handoff-table problem must not take the AI chat down."""
    if not HANDOFF_ENABLED:
        return None
    try:
        return repository.get_active(sid, customer_id)
    except Exception as e:
        logger.error(f"Handoff lookup failed, continuing with NiaBot (sid={sid}): {e}")
        return None


def start(
    sid: str,
    conversation_id: str,
    customer_key: str | None,
    customer_id: int | None,
    user_msg: str,
    reason: str,
    detail: str | None,
    ai_answer: str | None,
) -> dict:
    """Queues the handoff and returns the /api/chat response. Raises when the
    handoff can't be stored - the caller then falls back to NiaBot's reply."""
    handoff, created = repository.create(
        sid, conversation_id, customer_id, customer_key, reason, detail
    )
    if not handoff:
        raise RuntimeError("Handoff could not be created")
    if not created:
        # Already with support (concurrent request) - behave like a paused-AI turn.
        return customer_message(handoff, sid, conversation_id, user_msg, customer_id)

    logger.info(
        f"Handoff queued: id={handoff['id']} reason={reason} sid={sid} customer_id={customer_id}"
    )

    chat_repository.save_conversation_message(
        sid,
        conversation_id,
        "user",
        user_msg,
        domain=DOMAIN,
        customer_id=customer_id,
        handoff_id=handoff["id"],
    )
    repository.touch_customer_message(handoff["id"])

    state = _request_assignment(handoff)

    parts = []
    preface = detector.strip_support_contact(ai_answer or "", reason)
    if preface:
        parts.append(preface)
    parts.append(TRANSFER_TEXT)
    if state["status"] == "waiting" and state.get("queue_position"):
        parts.append(QUEUE_TEXT.format(position=state["queue_position"]))
    elif state["status"] == "waiting":
        parts.append(CONNECTING_TEXT)
    answer = "\n\n".join(parts)

    chat_repository.save_conversation_message(
        sid,
        conversation_id,
        "assistant",
        answer,
        domain=DOMAIN,
        customer_id=customer_id,
        handoff_id=handoff["id"],
    )

    return _response(answer, sid, conversation_id, handoff["id"], state)


def customer_message(
    handoff: dict,
    sid: str,
    conversation_id: str,
    user_msg: str,
    customer_id: int | None,
) -> dict:
    """The AI stays silent while a human owns the conversation."""
    message_id = chat_repository.save_conversation_message(
        sid,
        conversation_id,
        "user",
        user_msg,
        domain=DOMAIN,
        customer_id=customer_id,
        handoff_id=handoff["id"],
    )
    repository.touch_customer_message(handoff["id"])
    if handoff.get("agent_id"):
        # Tell the assigned agent's screen right away (Reverb). Off the
        # request thread: the customer's reply must not wait on it.
        threading.Thread(
            target=realtime.publish,
            args=(
                [realtime.agent_channel(handoff["agent_id"])],
                {
                    "handoff_id": handoff["id"],
                    "type": "message",
                    "status": handoff.get("status"),
                },
            ),
            daemon=True,
        ).start()
    response = _response("", sid, conversation_id, handoff["id"], _state_of(handoff))
    # The widget turns the customer's bubble from "sending" into "sent" (✓).
    response["message_id"] = message_id
    return response


def updates(
    sid: str, customer_id: int | None, handoff_id: int | None, after_id: int
) -> dict:
    """Widget polling. Returns the active (or the asked-for, just closed)
    handoff with agent/system messages newer than after_id."""
    handoff = None
    if handoff_id:
        candidate = repository.get_by_id(handoff_id)
        if candidate and _owned_by(candidate, sid, customer_id):
            handoff = candidate
    if not handoff:
        handoff = repository.get_active(sid, customer_id)
    if not handoff:
        # No active chat: still offer the rating for a chat an agent just closed
        # (e.g. the customer's mobile tab was suspended/reloaded meanwhile).
        rateable = repository.get_rateable(sid, customer_id)
        if rateable:
            return {
                "active": False,
                "handoff": {"id": rateable["id"], "status": "closed", "can_rate": True},
                "messages": [],
            }
        return {"active": False, "handoff": None, "messages": []}

    state = _state_of(handoff)
    return {
        "active": state["status"] in ("waiting", "open"),
        "handoff": {
            "id": handoff["id"],
            **state,
            "poll_ms": POLL_INTERVAL_MS,
            # Newest message id the agent has on screen: customer bubbles up to it show "Seen".
            "agent_last_read_id": int(handoff.get("agent_last_read_id") or 0),
            # Widget offers the optional star rating once an agent closed the chat.
            "can_rate": handoff.get("status") == "closed"
            and handoff.get("closed_by") == "agent"
            and handoff.get("rating") is None,
        },
        "messages": repository.support_messages_after(
            handoff["id"], max(0, int(after_id or 0))
        ),
        "realtime": realtime.client_config(),
    }


def mark_read(
    handoff_id: int, sid: str, customer_id: int | None, last_id: int
) -> bool | None:
    """The customer has the agent's messages on screen up to last_id. Moves
    customer_last_read_id forward and tells the agent's screen ("Seen").
    Returns None when the handoff is not this customer's, else whether the
    pointer moved."""
    handoff = repository.get_by_id(handoff_id)
    if not handoff or not _owned_by(handoff, sid, customer_id):
        return None
    if handoff.get("status") != "open":
        return False
    moved = repository.mark_customer_read(handoff_id, last_id)
    if moved and handoff.get("agent_id"):
        threading.Thread(
            target=realtime.publish,
            args=(
                [realtime.agent_channel(handoff["agent_id"])],
                {
                    "handoff_id": handoff_id,
                    "type": "read",
                    "status": handoff.get("status"),
                },
            ),
            daemon=True,
        ).start()
    return moved


def rate(
    handoff_id: int, sid: str, customer_id: int | None, rating: int, comment: str | None
) -> bool | None:
    """Optional 1-5 star rating after an agent closed the chat. Returns None
    when the handoff is not this customer's, else whether it was saved (False:
    already rated / not closed by an agent)."""
    handoff = repository.get_by_id(handoff_id)
    if not handoff or not _owned_by(handoff, sid, customer_id):
        return None
    comment = (comment or "").strip()[:1000] or None
    return repository.save_rating(handoff_id, rating, comment)


def can_access(handoff_id: int, sid: str, customer_id: int | None) -> bool:
    """Whether this customer/session may follow the handoff (realtime auth)."""
    handoff = repository.get_by_id(handoff_id)
    return bool(handoff) and _owned_by(handoff, sid, customer_id)


def _owned_by(handoff: dict, sid: str, customer_id: int | None) -> bool:
    if customer_id and handoff.get("customer_id") == customer_id:
        return True
    return handoff.get("session_id") == sid


def _accepted(handoff: dict) -> bool:
    """An open handoff the agent has accepted. Assignment only reserves the
    agent (accepted_at NULL) while they read the history; the customer sees
    the agent's name only once they accept (naheedopsv2 Accept Chat). Rows
    from before the accepted_at column existed count as accepted."""
    return "accepted_at" not in handoff or handoff.get("accepted_at") is not None


def _state_of(handoff: dict) -> dict:
    status = handoff.get("status")
    if status == "open" and not _accepted(handoff):
        # Reserved for an agent who hasn't accepted yet: still "waiting" for
        # the customer (no queue position - they're next - and no name).
        return {"status": "waiting", "queue_position": None, "agent_name": None}
    return {
        "status": status,
        "queue_position": (
            repository.queue_position(handoff) if status == "waiting" else None
        ),
        "agent_name": (
            repository.agent_name(handoff.get("agent_id")) if status == "open" else None
        ),
    }


def _response(
    answer: str, sid: str, conversation_id: str, handoff_id: int, state: dict
) -> dict:
    return {
        "answer": answer,
        "sid": sid,
        "conversation_id": conversation_id,
        "products": [],
        "cart_action": None,
        "mode": "human",
        "handoff": {"id": handoff_id, **state, "poll_ms": POLL_INTERVAL_MS},
        # Socket settings for instant agent replies (None = poll only).
        "realtime": realtime.client_config(),
    }


def _request_assignment(handoff: dict) -> dict:
    """Asks naheedopsv2 to assign an available agent now. If the call fails
    the handoff simply waits for naheedopsv2's every-minute assignment run."""
    if OPS_BASE_URL and NIABOT_HANDOFF_SECRET:
        path = f"/niabot/handoffs/{handoff['id']}/assign"
        timestamp = str(int(time.time()))
        signature = hmac.new(
            NIABOT_HANDOFF_SECRET.encode(),
            f"{timestamp}.{path}".encode(),
            hashlib.sha256,
        ).hexdigest()
        try:
            res = requests.post(
                OPS_BASE_URL + path,
                headers={
                    "X-NiaBot-Timestamp": timestamp,
                    "X-NiaBot-Signature": signature,
                    "Accept": "application/json",
                },
                timeout=OPS_REQUEST_TIMEOUT,
            )
            if res.ok:
                data = res.json()
                return {
                    "status": data.get("status") or "waiting",
                    "queue_position": data.get("queue_position"),
                    "agent_name": data.get("agent_name"),
                }
            logger.warning(
                f"naheedopsv2 assign call failed: HTTP {res.status_code} (handoff={handoff['id']})"
            )
        except Exception as e:
            logger.warning(
                f"naheedopsv2 assign call failed: {e} (handoff={handoff['id']})"
            )
    else:
        logger.warning(
            "OPS_BASE_URL / NIABOT_HANDOFF_SECRET not set - handoff waits for the ops scheduler"
        )

    fresh = repository.get_by_id(handoff["id"]) or handoff
    return _state_of(fresh)
