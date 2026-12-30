#!/usr/bin/env python3
# GATE (memory/finance-system-map.md G1 G2 G3 G8): the only code that talks to the moomoo SDK.
# Call only methods in REQUIRED_* (checked against the official document and enforced by
# finance-moomoo-sdk-contract.test.ts); writes go through _ensure_write_context and are never retried.
"""
Moomoo OpenAPI bridge (Python side).

This process is spawned by the TypeScript `MoomooBridgeClient` (see
`src/agents/finance-moomoo-bridge.ts`) and speaks newline-delimited JSON over
stdio:

    request : {"id": <int>, "type": "<place_order|get_account|get_positions|get_deals>", "payload": <obj>}
    response: {"id": <int>, "ok": true,  "result": <obj>}
            or {"id": <int>, "ok": false, "error": "<string>"}

moomoo ships an official Python SDK (`moomoo`, pip package `moomoo-api`). This
bridge wraps it so the TypeScript side never reimplements the protocol. The
package is not the Futu SDK: the trade context has no `is_sync` argument and
account/position reads use `accinfo_query` / `position_list_query`.

OpenD connection settings come from the environment:

    MOOMOO_OPENAPI_ACCOUNT_ID  optional explicit account filter
    MOOMOO_OPENAPI_HOST        default 127.0.0.1 (the OpenD gateway)
    MOOMOO_OPENAPI_PORT        default 11111

There is no app id/key: the SDK talks to a locally logged-in moomoo OpenD.
The trade environment is taken from each request's `mode` (`paper` -> SIMULATE,
`live` -> REAL), never from an ambient environment variable. There is exactly
one switch, so a `moomoo:paper` run cannot reach a real account.

The process never invents data: account/position/order numbers are read straight
from the SDK. If the SDK is missing or OpenD is not reachable, the first request
returns a clear error (it does not hang silently) so the TS caller can surface it.

Only US equities are targeted (TrdMarket.US), per the integration decision.
"""

import json
import math
import os
import re
import sys
import time
import traceback
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeoutError
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

ACCOUNT_ID = os.environ.get("MOOMOO_OPENAPI_ACCOUNT_ID", "").strip()
HOST = os.environ.get("MOOMOO_OPENAPI_HOST", "127.0.0.1")
PORT = int(os.environ.get("MOOMOO_OPENAPI_PORT", "11111"))
# US real-money accounts live under FUTUINC. The SDK default (FUTUSECURITIES) exposes only
# the simulation account, so a live probe failed with the misleading "网络中断" instead of
# "no REAL account is visible".
SECURITY_FIRM = os.environ.get("MOOMOO_SECURITY_FIRM", "FUTUINC").strip().upper()

SDK = None
CTX = None
QCTX = None
STARTUP_ERROR = None

# Diagnostic-only record of the last order this process placed and of every failed
# request. It never changes a response: the TS caller still receives the same error.
# It exists because an order path that threw after the venue accepted the order left
# no order id and no cause anywhere (2026-11-16 SPY, 2026-11-19 IEFA).
_LAST_PLACED = {}
_FAILURE_LOG = os.environ.get(
    "MOOMOO_BRIDGE_FAILURE_LOG",
    os.path.join(os.path.expanduser("~"), ".openclaw", "logs", "moomoo-bridge-failures.jsonl"),
)


def _log_failure(req, exc):
    try:
        entry = {
            "at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
            "type": req.get("type") if isinstance(req, dict) else None,
            "error": "%s" % exc,
            "errorType": type(exc).__name__,
            "traceback": traceback.format_exc()[-4000:],
        }
        if isinstance(req, dict) and req.get("type") == "place_order":
            payload = req.get("payload") or {}
            entry["request"] = {
                k: payload.get(k)
                for k in ("instrument", "side", "orderType", "quantity", "mode", "stopPrice")
            }
            entry["lastPlaced"] = dict(_LAST_PLACED)
        os.makedirs(os.path.dirname(_FAILURE_LOG), exist_ok=True)
        with open(_FAILURE_LOG, "a", encoding="utf-8") as handle:
            handle.write(json.dumps(entry, default=str) + "\n")
    except Exception:
        pass

# An order that the venue reports in one of these states did not (and will not)
# execute. Recording it as a placement would turn a rejection into a phantom fill.
FAILED_ORDER_STATUSES = {
    "FAILED",
    "SUBMIT_FAILED",
    "TIMEOUT",
    "CANCELLED_ALL",
    "CANCELLED_PART",
    "FILL_CANCELLED",
    "DELETED",
    "DISABLED",
    "UNSUBMITTED",
}

# Orders in one of these states still carry working quantity at the venue.
OPEN_ORDER_STATUSES = {
    "submitting",
    "submitted",
    "waiting_submit",
    "partially_filled",
    "cancelling_part",
}

# A market order during the regular session normally settles within this window.
# A timeout leaves the order working; the TS safety gate treats it as unresolved.
# 20 s: a marketable limit on the simulation venue did not report a fill within 10 s
# (BRK.B, 2026-11-24); cancelling a working order is a worse outcome than waiting.
# The venue limits `order_list_query` to 10 calls per 30 s (2026-12-02 error:
# "查询未完成订单频率太高，请求失败，每30秒最多10次"). The old 40 x 0.5 s poll made 40
# calls in 20 s, exhausted that quota, and the poll went blind; the cancel refusal
# ("FILLED_ALL, cannot cancel") then met a rate-limited re-read, so a filled order became
# an unknown claim that locked the account for the rest of the day (EWT 12-02, LIN 12-03).
# 4 x 5 s keeps the 20 s window while leaving quota for the cancel-path reads.
PLACE_POLL_ATTEMPTS = 4
PLACE_POLL_INTERVAL_SECONDS = 5.0
# After the placement window the order may still be working. Cancel it and prove the
# terminal state rather than handing an unresolved order to the ledger as a fill.
# 3 x 4 s: the cancel path shares the same `order_list_query` quota as placement.
CANCEL_POLL_ATTEMPTS = 3
CANCEL_POLL_INTERVAL_SECONDS = 4.0


def _bootstrap():
    """Import the SDK and open a trade context once. Records any failure."""
    global SDK, CTX, STARTUP_ERROR
    try:
        import moomoo  # type: ignore
    except Exception as exc:  # pragma: no cover - depends on install
        STARTUP_ERROR = (
            "moomoo OpenAPI SDK is not installed; "
            "install it with `pip install moomoo-api` and run moomoo OpenD. (%s)" % exc
        )
        return
    SDK = moomoo
    try:
        firm = getattr(moomoo.SecurityFirm, SECURITY_FIRM, None)
        if firm is None:
            raise RuntimeError("unknown MOOMOO_SECURITY_FIRM=%s" % SECURITY_FIRM)
        # The moomoo SDK has no `is_sync` argument (that is the Futu SDK).
        CTX = moomoo.OpenSecTradeContext(
            filter_trdmarket=moomoo.TrdMarket.US,
            host=HOST,
            port=PORT,
            security_firm=firm,
        )
    except Exception as exc:  # pragma: no cover - depends on OpenD
        STARTUP_ERROR = (
            "moomoo OpenD trade context unavailable at %s:%d firm=%s (%s)"
            % (HOST, PORT, SECURITY_FIRM, exc)
        )


# GATE (2026-11-25): every SDK method and enum this bridge touches, each checked against the
# official moomoo Python API document (line numbers refer to Moomoo_API_Doc_zh_Python) or against
# a successful production call. The contract test finance-moomoo-sdk-contract.test.ts fails if
# the bridge calls anything not listed here, and every write refuses before sending anything if
# the installed SDK lacks one of them. A missing method used to surface only after an order was
# accepted (cancel_order, 2026-11-24), which left an order the system could not manage.
REQUIRED_TRADE_METHODS = (
    "place_order",  # doc 21083
    "modify_order",  # doc 21350; cancel = ModifyOrderOp.CANCEL, doc 21441
    "order_list_query",  # doc 21585; today's working + 24h filled/cancelled orders
    "history_order_list_query",  # doc 21783; simulation-safe fill history
    "position_list_query",  # doc 20601
    "accinfo_query",  # doc 20090
    "get_acc_list",  # production-verified
    "unlock_trade",  # doc 20008; real orders are rejected until this succeeds, paper never needs it (doc 20065)
)
REQUIRED_QUOTE_METHODS = (
    "get_market_snapshot",  # doc 3621
    "request_history_kline",  # production-verified 2026-12-08: K_5M bars for the intraday monitor
)
REQUIRED_SDK_ENUMS = (
    "ModifyOrderOp.CANCEL",
    "OrderType.NORMAL",
    "OrderType.MARKET",
    "OrderType.STOP",
    "OrderType.STOP_LIMIT",
    "Session.RTH",  # doc 16640
    "Session.ETH",  # doc 21083: US extended hours
    "Session.OVERNIGHT",  # doc 21083: US overnight
    "Session.ALL",  # doc 21083: 24-hour orders and 23/5 protective stops
    "TimeInForce.DAY",
    "TimeInForce.GTC",
    "TrdEnv.REAL",
    "TrdEnv.SIMULATE",
    "TrdSide.BUY",
    "TrdSide.SELL",
    "TrdSide.SELL_SHORT",
)


def _sdk_contract_issues(ctx):
    missing = [name for name in REQUIRED_TRADE_METHODS if not callable(getattr(ctx, name, None))]
    for dotted in REQUIRED_SDK_ENUMS:
        holder, _, member = dotted.partition(".")
        if not hasattr(getattr(SDK, holder, None), member):
            missing.append("SDK." + dotted)
    return missing



# GATE (memory/finance-system-map.md G1): every synchronous SDK call goes through here, never
# ctx.<method>(...) directly. OpenD can go silent on a dead connection without ever raising --
# the SDK sets no read timeout -- so a plain call can block far longer than any caller expects.
# Measured 2026-11-25..12-01: a single scheduled "day" attempt ran 14+ hours while OpenD was
# unreachable, which stalled the resident loop and silently dropped that night's cycle. A hard
# per-call ceiling turns a dead connection into a fast, bounded, retried failure instead: the
# "timeout" wording below is already a recognized transport token (see _TRANSPORT_TOKENS and the
# place_order transport-vs-rejection split), so this is retried like any other disconnect and is
# never misread as a clean no-fill or a confirmed write.
_SDK_CALL_TIMEOUT_SECONDS = 20
_SDK_EXECUTOR = None


def _sdk_executor():
    global _SDK_EXECUTOR
    if _SDK_EXECUTOR is None:
        _SDK_EXECUTOR = ThreadPoolExecutor(max_workers=4, thread_name_prefix="moomoo-sdk-call")
    return _SDK_EXECUTOR


def _bounded_sdk_call(fn, *args, **kwargs):
    future = _sdk_executor().submit(fn, *args, **kwargs)
    try:
        return future.result(timeout=_SDK_CALL_TIMEOUT_SECONDS)
    except FutureTimeoutError:
        # The call keeps running in its worker thread; its eventual result is discarded. A write
        # (place_order/modify_order) that later lands at the venue is unaffected by this: it
        # reaches the venue exactly as sent, and the existing "unknown claim" reconciliation path
        # (TS execution-safety + resolveMoomooClaimFromDeals) is what resolves it, same as any
        # other transport-ambiguous write today.
        raise RuntimeError(
            "moomoo SDK call timeout after %ss (OpenD unresponsive)" % _SDK_CALL_TIMEOUT_SECONDS
        ) from None


def _ensure_context():
    if CTX is None:
        raise RuntimeError(STARTUP_ERROR or "moomoo trade context unavailable")
    return CTX


def _ensure_write_context():
    """Trade context for a write. Refuses before anything is sent when the SDK contract is broken,
    with the definite-no-fill prefix: nothing reached the venue, so nothing must lock."""
    ctx = _ensure_context()
    missing = _sdk_contract_issues(ctx)
    if missing:
        raise RuntimeError(
            "MOOMOO_ORDER_REJECTED_NO_FILL: moomoo SDK contract broken, refusing before send: missing %s"
            % ", ".join(missing)
        )
    return ctx


def _trd_env(payload):
    """The request's declared mode is the only switch between simulation and real money."""
    mode = payload.get("mode")
    if mode not in ("paper", "live"):
        raise ValueError("mode must be paper or live")
    return SDK.TrdEnv.REAL if mode == "live" else SDK.TrdEnv.SIMULATE


# GATE (memory/finance-system-map.md G1 G2): a real-account order is rejected by OpenD until the
# connection is unlocked with the trading password; a paper order never needs this (doc 20065,
# 20067). Nothing in this bridge called unlock_trade before 2026-12-02 -- harmless on paper
# (which is all that has run so far) but it would have rejected every live order the moment Live
# is armed, silently, since the SDK's own rejection reads as an ordinary place_order failure with
# no hint that the real cause was "never unlocked". Unlocking is OpenD-wide and sticky (any one
# client unlocking unlocks every connection), so this is attempted at most once per bridge
# process. The password is read only from the environment, held only in a local variable, and is
# never written to _log_failure, _LAST_PLACED, or any raised message.
_LIVE_UNLOCKED = False


def _ensure_live_unlocked(ctx, trd_env):
    global _LIVE_UNLOCKED
    if trd_env != SDK.TrdEnv.REAL or _LIVE_UNLOCKED:
        return
    password_md5 = os.environ.get("MOOMOO_TRADE_PASSWORD_MD5", "").strip()
    password = os.environ.get("MOOMOO_TRADE_PASSWORD", "").strip()
    if not password_md5 and not password:
        raise RuntimeError(
            "MOOMOO_ORDER_REJECTED_NO_FILL: live order requires a trading-password unlock, but "
            "neither MOOMOO_TRADE_PASSWORD_MD5 nor MOOMOO_TRADE_PASSWORD is set; refusing before send"
        )
    kwargs = {"password_md5": password_md5} if password_md5 else {"password": password}
    ret, data = _bounded_sdk_call(ctx.unlock_trade, is_unlock=True, **kwargs)
    if ret != SDK.RET_OK:
        raise RuntimeError("MOOMOO_ORDER_REJECTED_NO_FILL: moomoo unlock_trade failed: %s" % data)
    _LIVE_UNLOCKED = True


def _protection_time_in_force(trd_env):
    """Validity for a protective stop, and the name the ledger records.

    Real money keeps GTC, which is the only validity that protects a position overnight.
    A simulation account accepts only NORMAL and MARKET orders, so it never holds a venue-side
    stop at all: `_place_order` strips `stopPrice` on SIMULATE and the TS capability map sets
    `MOOMOO_SUPPORTS_PROTECTIVE_STOPS.paper = false`. The DAY branch below is defence in depth,
    not an active paper stop that a later cycle re-arms.
    """
    if trd_env == SDK.TrdEnv.SIMULATE:
        return SDK.TimeInForce.DAY, "day"
    return SDK.TimeInForce.GTC, "gtc"


PROTECTIVE_STOP_SLIPPAGE_RATIO = 0.02


def _protective_stop_limit(stop_price, requested_limit=None):
    """Limit price for a 23/5-capable protective stop-limit.

    moomoo's All Sessions accepts limit-type stops (STOP_LIMIT, LIMIT_IF_TOUCHED,
    TRAILING_STOP_LIMIT, OCO) but not plain stop-market: its trigger is evaluated only
    during RTH (official moomoo help "The stop order will only be triggered during regular
    trading hours"), so a `session=ALL` plain STOP still leaves an overnight position naked.
    A sell STOP_LIMIT needs a limit below its trigger so it can fill across an overnight gap
    while capping the worst exit price; 2% is the default when no prior limit is restored.
    """
    limit = (
        stop_price * (1.0 - PROTECTIVE_STOP_SLIPPAGE_RATIO)
        if requested_limit is None
        else float(requested_limit)
    )
    if not math.isfinite(limit) or limit <= 0 or limit > stop_price:
        raise ValueError("protective stop limit must be in (0, stopPrice]")
    tick = 0.0001 if stop_price < 1.0 else 0.01
    limit = round(math.floor(limit / tick + 1e-9) * tick, 4 if tick == 0.0001 else 2)
    if limit <= 0 or limit > stop_price:
        raise ValueError("protective stop limit rounds outside (0, stopPrice]")
    return limit


def _stop_order_spec(trd_env, stop_price, requested_limit=None):
    """place_order kwargs plus the response fields for one protective sell stop.

    Live uses a GTC STOP_LIMIT under `session=ALL` (the only stop form moomoo supports
    in All Sessions). A simulation account refuses every venue STOP / STOP_LIMIT order (only
    NORMAL and MARKET are supported), so the paper branch is defence in depth, not the paper
    stop path: `_place_order` strips `stopPrice` on SIMULATE, the TS bridge never sends it,
    and the paper policy sets `requireProtectiveStop = false`.
    """
    tif, tif_name = _protection_time_in_force(trd_env)
    if trd_env == SDK.TrdEnv.SIMULATE:
        limit = _protective_stop_limit(stop_price, requested_limit)
        return (
            {
                "order_type": SDK.OrderType.STOP_LIMIT,
                "price": limit,
                "aux_price": stop_price,
                "time_in_force": tif,
            },
            {"orderType": "stop_limit", "limitPrice": limit, "timeInForce": tif_name},
        )
    limit = _protective_stop_limit(stop_price, requested_limit)
    return (
        {
            "order_type": SDK.OrderType.STOP_LIMIT,
            "price": limit,
            "aux_price": stop_price,
            "time_in_force": tif,
        },
        {"orderType": "stop_limit", "limitPrice": limit, "timeInForce": tif_name},
    )


def _resolve_account_id(payload, trd_env):
    """Select the account for this mode instead of relying on a venue-side default."""
    explicit = str(payload.get("accountId") or ACCOUNT_ID).strip()
    if explicit:
        return int(explicit)
    ctx = _ensure_context()
    ret, data = _bounded_sdk_call(ctx.get_acc_list)
    if ret != SDK.RET_OK:
        raise RuntimeError("moomoo get_acc_list failed: %s" % data)
    rows = data[data["trd_env"] == trd_env]
    if len(rows) == 0:
        raise RuntimeError("no moomoo %s account is visible; sign in to OpenD with that account" % trd_env)
    if len(rows) > 1:
        raise RuntimeError(
            "multiple moomoo %s accounts are visible; set MOOMOO_OPENAPI_ACCOUNT_ID" % trd_env
        )
    return int(rows.iloc[0]["acc_id"])


_MARKET_PREFIXES = ("US.", "HK.", "SH.", "SZ.", "SG.", "JP.", "AU.", "MY.", "CA.")

# OCC option symbol: root (1-6 letters, optionally space-padded), YYMMDD, C/P, strike*1000
# padded to eight digits — e.g. "AAPL261211C00345000".
_OCC_OPTION_RE = re.compile(r"^([A-Z]{1,6})\s{0,6}(\d{6})([CP])(\d{8})$")


def _occ_to_moomoo(value):
    """Rewrite an OCC option symbol to the form OpenD accepts, or return it unchanged.

    OCC pads the strike to eight digits (`AAPL261211C00345000`); OpenD wants the same
    strike*1000 with no padding (`AAPL261211C345000`). Before 2026-12-07 the padded form
    went to the venue verbatim and every option order was refused with "美股找不到" —
    the contract existed, the code was simply wrong. Verified against the paper account:
    `US.AAPL261211C345000` and `US.F261218C13000` are accepted, the padded forms are not.
    """
    match = _OCC_OPTION_RE.match(value)
    if match is None:
        return value
    root, expiry, right, strike = match.groups()
    return "%s%s%s%d" % (root, expiry, right, int(strike))


def _to_code(instrument):
    """AAPL -> US.AAPL, BRK.B -> US.BRK.B; an already market-qualified code is passed through.

    A dot alone does not mean "qualified": US share classes (BRK.B, BF.B) contain one. Before
    2026-11-24 BRK.B went to OpenD as the code "BRK.B", which matches no market, so its quote
    failed every day and a top-weighted target could never be bought.

    An OCC option symbol is normalised to OpenD's unpadded strike form first; see
    `_occ_to_moomoo`. The prefix is split off before normalising so `US.AAPL261211C00345000`
    and `AAPL261211C00345000` both reach the venue as `US.AAPL261211C345000`.
    """
    value = str(instrument).strip().upper()
    prefix = ""
    for candidate in _MARKET_PREFIXES:
        if value.startswith(candidate):
            prefix = candidate
            value = value[len(candidate) :]
            break
    value = _occ_to_moomoo(value)
    return prefix + value if prefix else "US." + value


def _ensure_quote_context():
    """The quote context is separate from the trade context; open it lazily."""
    global QCTX
    if QCTX is not None:
        return QCTX
    if SDK is None:
        raise RuntimeError(STARTUP_ERROR or "moomoo SDK unavailable")
    try:
        QCTX = SDK.OpenQuoteContext(host=HOST, port=PORT)
    except Exception as exc:  # pragma: no cover - depends on OpenD
        raise RuntimeError("moomoo quote context unavailable at %s:%d (%s)" % (HOST, PORT, exc))
    return QCTX


def _iso_market_time(value, field):
    """Normalize an OpenD order timestamp to UTC ISO.

    OpenD reports order times in the account market's local time without an offset.
    A naive value is interpreted in New York; an explicit offset is preserved.
    """
    raw = str(value or "").strip()
    if not raw:
        raise RuntimeError("moomoo order has no parseable %s: %r" % (field, raw))
    parsed = None
    try:
        parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        pass
    if parsed is None:
        for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M:%S.%f"):
            try:
                parsed = datetime.strptime(raw, fmt)
                break
            except ValueError:
                continue
    if parsed is None:
        raise RuntimeError("moomoo order has no parseable %s: %r" % (field, raw))
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=ZoneInfo("America/New_York"))
    return parsed.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _quote_time(value):
    """OpenD reports the US quote time in New York local time; normalize to UTC ISO."""
    raw = str(value or "").strip()
    try:
        parsed = datetime.strptime(raw, "%Y-%m-%d %H:%M:%S")
    except ValueError:
        raise RuntimeError("moomoo quote has no parseable update_time: %r" % raw)
    return parsed.replace(tzinfo=ZoneInfo("America/New_York")).astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _order_row(ctx, order_id, trd_env, acc_id):
    ret, data = _bounded_sdk_call(
        ctx.order_list_query,
        order_id=order_id,
        trd_env=trd_env,
        acc_id=acc_id,
        refresh_cache=True,
    )
    if ret != SDK.RET_OK or data is None or len(data) == 0:
        return None
    return data.iloc[0]


def _cancel(ctx, order_id, trd_env, acc_id):
    """Cancel one order. The SDK has no `cancel_order`: cancellation is `modify_order` with
    ModifyOrderOp.CANCEL (quantity and price are ignored and passed as 0). Calling the
    non-existent method raised AttributeError after the order was accepted, so the first
    marketable limit that did not fill within the placement window (BRK.B, 2026-11-24) left an
    unknown claim and locked the account."""
    return _bounded_sdk_call(
        ctx.modify_order,
        SDK.ModifyOrderOp.CANCEL,
        order_id,
        0,
        0,
        trd_env=trd_env,
        acc_id=acc_id,
    )


def _order_status(raw):
    value = str(raw or "").strip().upper()
    if value == "FILLED_ALL":
        return "filled"
    if value == "FILLED_PART":
        return "partially_filled"
    return value.lower()


def _terminal_status_from_message(message):
    """Recover the venue's own terminal verdict from a refusal message.

    When a cancel is refused because the order already finished, the venue answers with
    the order's current state ("...当前状态为FILLED_ALL，不支持撤单操作"). That sentence is
    broker evidence of a terminal outcome. It used to be discarded as "still working",
    which turned a fully filled order into an unresolved claim that blocks every later
    order on the account (2026-12-02 EWT, 2026-12-03 LIN).

    Only statuses this module already treats as terminal are accepted, and the token must
    appear in a cancel refusal rather than anywhere in the payload. Anything else stays
    unresolved, because a wrong terminal verdict here would fabricate a fill.
    """
    text = str(message or "").upper()
    if not text:
        return None
    for token in ("FILLED_ALL", *sorted(FAILED_ORDER_STATUSES)):
        if token in text:
            return token
    return None


ORDER_SESSIONS = ("rth", "eth", "overnight", "all")


def _resolve_order_session(payload, trd_env, order_type):
    """Map the declared 23/5 session to moomoo's US session enum, or refuse before dispatch.

    Official moomoo OpenAPI place_order docs: 24-hour orders allow only limit orders, and
    paper trading does not support irregular hours. Refusing here avoids sending an order the
    venue would reject while leaving an unresolved claim that locks the account.
    """
    raw = str(payload.get("session") or "").strip().lower()
    if not raw:
        raise ValueError("trading session is required; refusing to default to RTH")
    if raw not in ORDER_SESSIONS:
        raise ValueError("unsupported trading session: %s" % raw)
    if raw != "rth" and trd_env == SDK.TrdEnv.SIMULATE:
        raise ValueError("moomoo paper trading does not support extended-hours or overnight orders")
    if raw != "rth" and order_type != "limit":
        raise ValueError("moomoo 24-hour trading allows limit orders only")
    # Resolve lazily: the SDK is optional at import time (readiness and offline proof tests
    # load this module without the package installed).
    return getattr(SDK.Session, raw.upper())


def _protection_session(trd_env):
    """A live GTC protective stop must be able to fill during 23/5, not only RTH."""
    return SDK.Session.ALL if trd_env == SDK.TrdEnv.REAL else SDK.Session.RTH


def _place_order(payload):
    _LAST_PLACED.clear()
    ctx = _ensure_write_context()
    instrument = _to_code(payload["instrument"])
    side = payload["side"]
    order_type = payload["orderType"]
    qty = float(payload["quantity"])

    if side == "buy":
        trd_side = SDK.TrdSide.BUY
    elif payload.get("positionEffect") == "open":
        trd_side = SDK.TrdSide.SELL_SHORT
    else:
        trd_side = SDK.TrdSide.SELL

    if order_type == "limit":
        futu_order_type = SDK.OrderType.NORMAL
        price = float(payload["limitPrice"])
    elif order_type == "market":
        futu_order_type = SDK.OrderType.MARKET
        price = 0.0
    else:
        raise ValueError("unsupported order type: %s" % order_type)

    trd_env = _trd_env(payload)
    _ensure_live_unlocked(ctx, trd_env)
    acc_id = _resolve_account_id(payload, trd_env)
    ret, data = _bounded_sdk_call(
        ctx.place_order,
        price=price,
        qty=qty,
        code=instrument,
        trd_side=trd_side,
        order_type=futu_order_type,
        trd_env=trd_env,
        acc_id=acc_id,
        # Explicit session instead of the SDK default ('N/A'). RTH stays the default for
        # backward compatibility; an extended-hours/overnight order must declare its session
        # and be a limit order on a real account.
        session=_resolve_order_session(payload, trd_env, order_type),
    )
    if ret != SDK.RET_OK:
        # The venue refused the order before assigning an id. That is a definite no-fill
        # (e.g. a short the account cannot borrow, an unsupported order), so it must not
        # become an unresolved claim that locks the account. A transport failure is different:
        # the request may have reached the venue, so it stays unresolved for reconciliation.
        message = "%s" % data
        transport = any(
            token in message.lower()
            for token in ("timeout", "time out", "disconnect", "packeterr", "network", "超时", "网络", "断开")
        )
        if transport:
            raise RuntimeError("moomoo place_order failed: %s" % message)
        raise RuntimeError(
            "MOOMOO_ORDER_REJECTED_NO_FILL: moomoo place_order refused before an order id: %s"
            % message
        )

    row = data.iloc[0] if data is not None and len(data) else {}
    order_id = str(row.get("order_id", "") if hasattr(row, "get") else "")
    if not order_id:
        raise RuntimeError("moomoo place_order returned no order id")
    _LAST_PLACED.update(
        {"orderId": order_id, "instrument": instrument, "quantity": qty, "stage": "accepted"}
    )

    status = _order_status(row.get("order_status", ""))
    for _ in range(PLACE_POLL_ATTEMPTS):
        raw = str(row.get("order_status", "")).strip().upper()
        # A partial fill is not terminal: the remainder is still working until FILLED_ALL
        # or a confirmed cancellation.
        if raw in FAILED_ORDER_STATUSES or status == "filled":
            break
        time.sleep(PLACE_POLL_INTERVAL_SECONDS)
        latest = _order_row(ctx, order_id, trd_env, acc_id)
        if latest is None:
            continue
        row = latest
        status = _order_status(row.get("order_status", ""))

    status_raw = str(row.get("order_status", "")).strip().upper()
    if status_raw in FAILED_ORDER_STATUSES:
        dealt = float(row.get("dealt_qty", 0) or 0)
        if dealt > 0:
            # A cancelled or otherwise failed order can still carry a partial fill.
            status = "partially_filled"
        else:
            raise RuntimeError(
                "MOOMOO_ORDER_REJECTED_NO_FILL: moomoo place_order rejected: %s %s"
                % (status_raw, row.get("last_err_msg", "") if hasattr(row, "get") else "")
            )
    elif status != "filled":
        # The placement window expired while the order was still working (including a
        # partial fill). Cancel it and prove the terminal state; a timeout is not a fill.
        ret_cancel, cancel_data = _cancel(ctx, order_id, trd_env, acc_id)
        terminal_proven = False
        if ret_cancel != SDK.RET_OK:
            # The order can fill between the last poll and the cancel, and the venue then refuses
            # to cancel a finished order. Read it once more: a terminal order is an outcome, not
            # an unknown. Only an order that is still working stays unresolved.
            latest = _order_row(ctx, order_id, trd_env, acc_id)
            latest_raw = (
                str(latest.get("order_status", "")).strip().upper() if latest is not None else ""
            )
            if latest is not None and (
                latest_raw in FAILED_ORDER_STATUSES or latest_raw == "FILLED_ALL"
            ):
                row = latest
                status = _order_status(latest_raw)
                terminal_proven = True
            else:
                # The confirming read can fail for a reason unrelated to the order: the
                # placement window spends the venue's order-query quota, so the read is
                # rate-limited exactly when the cancel is refused. The refusal itself names
                # the order's terminal status, which is evidence rather than a guess.
                proven = _terminal_status_from_message(cancel_data)
                if proven is None:
                    raise RuntimeError(
                        "moomoo order %s still working after %.1fs; cancel failed: %s"
                        % (
                            order_id,
                            PLACE_POLL_ATTEMPTS * PLACE_POLL_INTERVAL_SECONDS,
                            cancel_data,
                        )
                    )
                settled = dict(latest) if latest is not None else {}
                settled["order_status"] = proven
                if proven == "FILLED_ALL":
                    # FILLED_ALL is the whole requested quantity trading, so the dealt
                    # quantity is exact even when the confirming read never arrived.
                    settled["dealt_qty"] = qty
                row = settled
                status = _order_status(proven)
                terminal_proven = True
        for _ in range(0 if terminal_proven else CANCEL_POLL_ATTEMPTS):
            latest = _order_row(ctx, order_id, trd_env, acc_id)
            if latest is not None:
                row = latest
                status = _order_status(row.get("order_status", ""))
                status_raw = str(row.get("order_status", "")).strip().upper()
                if status_raw in FAILED_ORDER_STATUSES or status == "filled":
                    break
            time.sleep(CANCEL_POLL_INTERVAL_SECONDS)
        status_raw = str(row.get("order_status", "")).strip().upper()
        dealt = float(row.get("dealt_qty", 0) or 0)
        if status_raw in FAILED_ORDER_STATUSES:
            if dealt > 0:
                status = "partially_filled"
            else:
                raise RuntimeError(
                    "MOOMOO_ORDER_CANCELLED_NO_FILL: moomoo order %s timed out and was cancelled with no fill"
                    % order_id
                )
        elif status != "filled":
            # A partial fill whose cancel has not been confirmed is still working.
            raise RuntimeError(
                "moomoo order %s unresolved after cancel attempt (status=%s)"
                % (order_id, status_raw)
            )
    try:
        filled_at = _iso_market_time(
            row.get("updated_time") or row.get("create_time"), "filledAt"
        )
    except RuntimeError:
        filled_at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    filled_qty = float(row.get("dealt_qty", 0) or 0)
    protection = None
    protection_skipped = None
    _LAST_PLACED.update(
        {"stage": "entry_settled", "status": status, "filledQuantity": filled_qty}
    )
    stop_price_raw = payload.get("stopPrice")
    # moomoo simulation accepts only NORMAL (limit) and MARKET orders (official API doc,
    # "模拟交易中，仅支持限价单(NORMAL)和市价单(MARKET)"). A venue STOP on a paper account is
    # always rejected, which turned every filled paper entry into an unresolved claim and
    # locked the account (2026-11-16 SPY, 2026-11-19 IEFA). Paper therefore reports the
    # filled entry without a venue-side stop; the paper cycle policy does not require one
    # (requireProtectiveStop=false). Live keeps the GTC stop below.
    if trd_env == SDK.TrdEnv.SIMULATE and stop_price_raw not in (None, "", 0, 0.0):
        protection_skipped = "paper_venue_rejects_stop_orders"
        stop_price_raw = None
    # A long entry without a venue-side stop is unprotected overnight. The stop is a
    # separate sell-stop order; if it cannot be placed, the entry outcome is unresolved.
    if side == "buy" and filled_qty > 0 and stop_price_raw not in (None, "", 0, 0.0):
        stop_price = float(stop_price_raw)
        if not math.isfinite(stop_price) or stop_price <= 0:
            raise RuntimeError("MOOMOO_PROTECTION_FAILED: invalid protective stop price")
        stop_kwargs, stop_fields = _stop_order_spec(trd_env, stop_price)
        # A 23/5-capable stop carries its trigger in `aux_price` and a limit below it in
        # `price`; a plain stop-market would only be evaluated during RTH.
        ret_stop, stop_data = _bounded_sdk_call(
            ctx.place_order,
            qty=filled_qty,
            code=instrument,
            trd_side=SDK.TrdSide.SELL,
            trd_env=trd_env,
            acc_id=acc_id,
            session=_protection_session(trd_env),
            **stop_kwargs,
        )
        if ret_stop != SDK.RET_OK:
            raise RuntimeError(
                "MOOMOO_PROTECTION_FAILED: moomoo protective stop rejected: %s" % stop_data
            )
        stop_row = stop_data.iloc[0] if stop_data is not None and len(stop_data) else {}
        stop_order_id = str(stop_row.get("order_id", "") if hasattr(stop_row, "get") else "")
        if not stop_order_id:
            raise RuntimeError("MOOMOO_PROTECTION_FAILED: protective stop returned no order id")
        protection = {
            "orderId": stop_order_id,
            "status": _order_status(stop_row.get("order_status", "")),
            "quantity": filled_qty,
            "stopPrice": stop_price,
            **stop_fields,
        }
    # FILLED_ALL is terminal; a partial quantity is terminal only after the cancel above
    # produced a cancelled status. The TS mapper must not stamp a working remainder as terminal.
    terminal = status == "filled" or status_raw in FAILED_ORDER_STATUSES
    result = {
        "orderId": order_id,
        "status": status,
        "filledQuantity": filled_qty,
        "fillPrice": float(row.get("dealt_avg_price", 0) or 0),
        "filledAt": filled_at,
        "terminal": terminal,
    }
    if protection is not None:
        result["protection"] = protection
    return result


def _cancel_order(payload):
    """Cancel one working order and prove its final state."""
    ctx = _ensure_write_context()
    trd_env = _trd_env(payload)
    _ensure_live_unlocked(ctx, trd_env)
    acc_id = _resolve_account_id(payload, trd_env)
    order_id = str(payload.get("orderId", "")).strip()
    if not order_id:
        raise ValueError("cancel_order requires an orderId")
    ret, data = _cancel(ctx, order_id, trd_env, acc_id)
    if ret != SDK.RET_OK:
        raise RuntimeError("moomoo cancel_order failed: %s" % data)
    row = _order_row(ctx, order_id, trd_env, acc_id)
    for _ in range(CANCEL_POLL_ATTEMPTS):
        if row is not None:
            status = _order_status(row.get("order_status", ""))
            status_raw = str(row.get("order_status", "")).strip().upper()
            if status_raw in FAILED_ORDER_STATUSES or status == "filled":
                break
        time.sleep(CANCEL_POLL_INTERVAL_SECONDS)
        row = _order_row(ctx, order_id, trd_env, acc_id)
    if row is None:
        return {"orderId": order_id, "status": "unknown", "terminal": False}
    status = _order_status(row.get("order_status", ""))
    status_raw = str(row.get("order_status", "")).strip().upper()
    return {
        "orderId": order_id,
        "status": status,
        "filledQuantity": float(row.get("dealt_qty", 0) or 0),
        "fillPrice": float(row.get("dealt_avg_price", 0) or 0),
        "terminal": status == "filled" or status_raw in FAILED_ORDER_STATUSES,
    }


def _place_protection(payload):
    """Place a sell stop for an existing long position (GTC live, session-only paper)."""
    ctx = _ensure_write_context()
    trd_env = _trd_env(payload)
    acc_id = _resolve_account_id(payload, trd_env)
    _ensure_live_unlocked(ctx, trd_env)
    instrument = _to_code(payload["instrument"])
    quantity = float(payload["quantity"])
    stop_price = float(payload["stopPrice"])
    if not math.isfinite(quantity) or quantity <= 0:
        raise ValueError("place_protection requires a positive quantity")
    if not math.isfinite(stop_price) or stop_price <= 0:
        raise ValueError("place_protection requires a positive stop price")
    order_kwargs, response_fields = _stop_order_spec(
        trd_env, stop_price, payload.get("limitPrice")
    )
    ret, data = _bounded_sdk_call(
        ctx.place_order,
        qty=quantity,
        code=instrument,
        trd_side=SDK.TrdSide.SELL,
        trd_env=trd_env,
        acc_id=acc_id,
        session=_protection_session(trd_env),
        **order_kwargs,
    )
    if ret != SDK.RET_OK:
        raise RuntimeError("MOOMOO_PROTECTION_FAILED: moomoo protective stop rejected: %s" % data)
    row = data.iloc[0] if data is not None and len(data) else {}
    order_id = str(row.get("order_id", "") if hasattr(row, "get") else "")
    if not order_id:
        raise RuntimeError("MOOMOO_PROTECTION_FAILED: protective stop returned no order id")
    return {
        "orderId": order_id,
        "status": _order_status(row.get("order_status", "")),
        "quantity": quantity,
        "stopPrice": stop_price,
        **response_fields,
    }


def _get_account(payload):
    ctx = _ensure_context()
    trd_env = _trd_env(payload)
    acc_id = _resolve_account_id(payload, trd_env)
    ret, data = _bounded_sdk_call(
        ctx.accinfo_query,
        trd_env=trd_env,
        acc_id=acc_id,
        refresh_cache=True,
        currency="USD",
    )
    if ret != SDK.RET_OK:
        raise RuntimeError("moomoo accinfo_query failed: %s" % data)
    row = data.iloc[0]
    currency = str(row.get("currency", "")).strip()
    if currency.upper() in ("", "N/A", "NONE"):
        # The simulation account reports N/A; this integration targets US equities.
        currency = "USD"
    status = "ACTIVE"
    ret_list, accounts = _bounded_sdk_call(ctx.get_acc_list)
    if ret_list == SDK.RET_OK:
        for _, account in accounts.iterrows():
            if int(account.get("acc_id", 0)) == acc_id:
                status = str(account.get("acc_status", "ACTIVE")).upper()
                break
    return {
        "accountId": str(acc_id),
        "cash": float(row.get("cash", 0.0)),
        "equity": float(row.get("total_assets", 0.0)),
        "currency": currency,
        "status": status,
        "tradingBlocked": status != "ACTIVE",
        "buyingPower": float(row.get("power", 0.0) or 0.0),
    }


def _get_positions(payload):
    ctx = _ensure_context()
    trd_env = _trd_env(payload)
    acc_id = _resolve_account_id(payload, trd_env)
    ret, data = _bounded_sdk_call(
        ctx.position_list_query,
        trd_env=trd_env,
        acc_id=acc_id,
        refresh_cache=True,
        currency="USD",
    )
    if ret != SDK.RET_OK:
        raise RuntimeError("moomoo position_list_query failed: %s" % data)
    out = []
    for _, row in data.iterrows():
        out.append(
            {
                "symbol": str(row.get("code", "")),
                "quantity": float(row.get("qty", 0.0)),
                "avgPrice": float(row.get("cost_price", 0.0)),
                "marketValue": float(row.get("market_val", 0.0) or 0.0),
                "side": str(row.get("position_side", "")).lower(),
            }
        )
    return out


def _get_deals(payload):
    """Executed orders from the last 30 days plus today's 24h list, deduplicated by order id."""
    ctx = _ensure_context()
    trd_env = _trd_env(payload)
    acc_id = _resolve_account_id(payload, trd_env)
    end = datetime.now()
    start = end - timedelta(days=30)
    # `deal_list_query` is not supported by the simulation account; the order
    # history carries the same dealt quantity/price fields for both environments.
    # `end` is tomorrow: a bare date can read as that day's 00:00, which would drop today's
    # orders, and an unknown claim is resolved from exactly those (2026-11-25).
    ret, data = _bounded_sdk_call(
        ctx.history_order_list_query,
        start=start.strftime("%Y-%m-%d"),
        end=(end + timedelta(days=1)).strftime("%Y-%m-%d"),
        trd_env=trd_env,
        acc_id=acc_id,
    )
    if ret != SDK.RET_OK:
        raise RuntimeError("moomoo history_order_list_query failed: %s" % data)
    rows_by_id = {}
    for _, row in data.iterrows():
        rows_by_id[str(row.get("order_id", ""))] = row
    # The 24-hour order list carries today's filled and cancelled orders even where the
    # history query lags; the newer row wins for an order present in both.
    ret_today, today = _bounded_sdk_call(
        ctx.order_list_query, trd_env=trd_env, acc_id=acc_id, refresh_cache=True
    )
    if ret_today == SDK.RET_OK and today is not None:
        for _, row in today.iterrows():
            rows_by_id[str(row.get("order_id", ""))] = row
    out = []
    for row in rows_by_id.values():
        dealt = float(row.get("dealt_qty", 0) or 0)
        if dealt <= 0:
            continue
        side_raw = str(row.get("trd_side", "")).upper()
        side = "buy" if "BUY" in side_raw else "sell"
        created = str(row.get("create_time", ""))
        updated = row.get("updated_time") or created
        order_type_raw = str(row.get("order_type", "")).upper()
        order_type = "market" if "MARKET" in order_type_raw else "limit"
        out.append(
            {
                "dealId": "%s:%s" % (str(row.get("order_id", "")), created),
                "orderId": str(row.get("order_id", "")),
                "code": str(row.get("code", "")),
                "side": side,
                "quantity": dealt,
                "price": float(row.get("dealt_avg_price", 0) or 0),
                "tradedAt": _iso_market_time(updated, "tradedAt"),
                "orderType": order_type,
                "status": str(row.get("order_status", "")).strip().upper(),
            }
        )
    return out


def _get_quote(payload):
    instrument = _to_code(payload["instrument"])
    ctx = _ensure_quote_context()
    ret, data = _bounded_sdk_call(ctx.get_market_snapshot, [instrument])
    if ret != SDK.RET_OK:
        raise RuntimeError("moomoo get_market_snapshot failed: %s" % data)
    if data is None or len(data) == 0:
        raise RuntimeError("moomoo get_market_snapshot returned no quote for %s" % instrument)
    row = data.iloc[0]
    last = float(row.get("last_price", 0) or 0)
    bid = float(row.get("bid_price", 0) or 0)
    ask = float(row.get("ask_price", 0) or 0)
    if last <= 0 and bid <= 0 and ask <= 0:
        raise RuntimeError("moomoo quote has no positive price for %s" % instrument)
    result = {
        "instrument": str(row.get("code", instrument)),
        "price": last if last > 0 else (ask if ask > 0 else bid),
        "observedAt": _quote_time(row.get("update_time")),
        "currency": "USD",
    }
    if bid > 0:
        result["bidPrice"] = bid
    if ask > 0:
        result["askPrice"] = ask
    return result


def _get_klines(payload):
    """Read US-equity minute bars from moomoo OpenD for the intraday monitor.

    Alpaca was retired as a venue and its data endpoint now returns 401, so the
    resident intraday monitor cannot keep using it as its bar source. moomoo's
    quote context exposes the same 5Min history. `time_key` is New York local
    time and is normalized to UTC with the existing `_quote_time` helper so the
    downstream ledger sees the same instant Alpaca bars used to provide.
    """
    instrument = _to_code(payload["instrument"])
    start = str(payload.get("start") or "").strip()
    end = str(payload.get("end") or "").strip()
    if not start or not end:
        raise RuntimeError("moomoo get_klines requires start and end")
    interval = int(payload.get("intervalSeconds") or 300)
    ktype = {60: "K_1M", 300: "K_5M", 900: "K_15M"}.get(interval)
    if ktype is None:
        raise RuntimeError("moomoo get_klines supports 60, 300 or 900 second intervals")
    ctx = _ensure_quote_context()
    # request_history_kline returns a 3-tuple (ret, data, page_req_key); the
    # 2-tuple shape belongs to the older request_history_kline overload.
    result = _bounded_sdk_call(
        ctx.request_history_kline,
        instrument,
        start=start[:10],
        end=end[:10],
        ktype=ktype,
        autype="qfq",
        max_count=2000,
    )
    ret = result[0]
    data = result[1]
    if ret != SDK.RET_OK:
        raise RuntimeError("moomoo request_history_kline failed: %s" % data)
    if data is None or not hasattr(data, "iloc"):
        raise RuntimeError("moomoo request_history_kline returned no bar table for %s" % instrument)
    bars = []
    for _, row in data.iterrows():
        price_open = float(row.get("open", 0) or 0)
        price_high = float(row.get("high", 0) or 0)
        price_low = float(row.get("low", 0) or 0)
        price_close = float(row.get("close", 0) or 0)
        volume = float(row.get("volume", 0) or 0)
        if price_open <= 0 or price_close <= 0 or price_high <= 0 or price_low <= 0:
            continue
        bars.append({
            "startAt": _quote_time(row.get("time_key")),
            "open": price_open,
            "high": price_high,
            "low": price_low,
            "close": price_close,
            "volume": volume,
        })
    return {"instrument": instrument, "intervalSeconds": interval, "bars": bars}


def _get_open_orders(payload):
    ctx = _ensure_context()
    trd_env = _trd_env(payload)
    acc_id = _resolve_account_id(payload, trd_env)
    rows_by_id = {}

    def collect(ret, data, source):
        if ret != SDK.RET_OK:
            raise RuntimeError("moomoo %s failed: %s" % (source, data))
        for _, row in data.iterrows():
            rows_by_id[str(row.get("order_id", ""))] = row

    collect(
        *_bounded_sdk_call(ctx.order_list_query, trd_env=trd_env, acc_id=acc_id, refresh_cache=True),
        "order_list_query",
    )
    # A GTC/working order from an earlier session is not in today's list; include the
    # open-status history window so "no open orders" is not a same-day-only claim.
    end = datetime.now()
    start = end - timedelta(days=7)
    collect(
        *_bounded_sdk_call(
            ctx.history_order_list_query,
            start=start.strftime("%Y-%m-%d"),
            end=end.strftime("%Y-%m-%d"),
            status_filter_list=[
                SDK.OrderStatus.SUBMITTING,
                SDK.OrderStatus.SUBMITTED,
                SDK.OrderStatus.WAITING_SUBMIT,
                SDK.OrderStatus.FILLED_PART,
                SDK.OrderStatus.CANCELLING_PART,
            ],
            trd_env=trd_env,
            acc_id=acc_id,
        ),
        "history_order_list_query",
    )
    out = []
    for row in rows_by_id.values():
        status = _order_status(row.get("order_status", ""))
        if status not in OPEN_ORDER_STATUSES:
            continue
        qty = float(row.get("qty", 0) or 0)
        dealt = float(row.get("dealt_qty", 0) or 0)
        remaining = qty - dealt
        if remaining <= 0:
            continue
        side_raw = str(row.get("trd_side", "")).upper()
        order_type_raw = str(row.get("order_type", "")).upper()
        if "STOP_LIMIT" in order_type_raw or "STOP" in order_type_raw:
            order_type = "stop_limit" if "STOP_LIMIT" in order_type_raw else "stop"
        elif "MARKET" in order_type_raw:
            order_type = "market"
        else:
            order_type = "limit"
        stop_price = None
        for key in ("aux_price", "stop_price", "price"):
            candidate = row.get(key)
            if candidate is None:
                continue
            try:
                value = float(candidate)
            except (TypeError, ValueError):
                continue
            if math.isfinite(value) and value > 0:
                stop_price = value
                break
        limit_price = None
        if order_type == "stop_limit":
            for key in ("price", "limit_price"):
                candidate = row.get(key)
                if candidate is None:
                    continue
                try:
                    value = float(candidate)
                except (TypeError, ValueError):
                    continue
                if math.isfinite(value) and value > 0:
                    limit_price = value
                    break
        out.append(
            {
                "orderId": str(row.get("order_id", "")),
                "instrument": str(row.get("code", "")),
                "side": "buy" if "BUY" in side_raw else "sell",
                "quantity": remaining,
                "status": status,
                "orderType": order_type,
                **({"stopPrice": stop_price} if stop_price is not None else {}),
                **({"limitPrice": limit_price} if limit_price is not None else {}),
            }
        )
    return out


HANDLERS = {
    "place_order": _place_order,
    "cancel_order": _cancel_order,
    "place_protection": _place_protection,
    "get_account": _get_account,
    "get_positions": _get_positions,
    "get_deals": _get_deals,
    "get_quote": _get_quote,
    "get_klines": _get_klines,
    "get_open_orders": _get_open_orders,
}


# Read-only requests are retried on a transport failure (OpenD disconnect, packet timeout,
# 网络中断): observed several times a day, each one failing a whole idle reconciliation.
# A write (place/cancel/protection) is never retried here: a retry could duplicate an order
# that already reached the venue, which the TS safety gate must reconcile instead.
_READ_REQUESTS = {"get_account", "get_positions", "get_deals", "get_quote", "get_klines", "get_open_orders"}
_TRANSPORT_TOKENS = ("timeout", "time out", "disconnect", "packeterr", "network", "超时", "网络", "断开")


def _call_with_read_retry(request_type, handler, payload, attempts=3, delay_seconds=1.5):
    if request_type not in _READ_REQUESTS:
        return handler(payload)
    last = None
    for attempt in range(attempts):
        try:
            return handler(payload)
        except Exception as exc:
            message = ("%s" % exc).lower()
            if not any(token in message for token in _TRANSPORT_TOKENS) or attempt == attempts - 1:
                raise
            last = exc
            time.sleep(delay_seconds * (attempt + 1))
    raise last


def main():
    _bootstrap()
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            continue
        if not isinstance(req, dict) or "id" not in req or "type" not in req:
            continue
        req_id = req["id"]
        handler = HANDLERS.get(req.get("type"))
        if handler is None:
            _emit(req_id, False, "unknown request type: %s" % req.get("type"))
            continue
        try:
            result = _call_with_read_retry(req.get("type"), handler, req.get("payload") or {})
            _emit(req_id, True, result)
        except Exception as exc:  # surface every failure, never hang silently
            _log_failure(req, exc)
            _emit(req_id, False, "%s" % exc)


def _emit(req_id, ok, payload):
    body = {"id": req_id, "ok": ok, "result": payload}
    if not ok:
        # The TypeScript client reads the reason from `error` (its declared response type);
        # before this key existed every venue failure arrived as an empty message and was
        # rewritten to "ok:false without an error message", hiding the real cause (for
        # example `moomoo accinfo_query failed: 网络中断`) from every caller. `result` is
        # kept so the payload shape stays backward compatible for older readers.
        body["error"] = payload
    sys.stdout.write(json.dumps(body) + "\n")
    sys.stdout.flush()


if __name__ == "__main__":
    try:
        main()
    except Exception:
        # Last-resort guard so the process exits loudly instead of hanging.
        sys.stderr.write(traceback.format_exc())
        sys.exit(1)
