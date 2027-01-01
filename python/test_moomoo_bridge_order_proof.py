"""Regression proof: a terminal venue verdict must never become an unresolved claim.

On 2026-12-02 (EWT) and 2026-12-03 (LIN) the placement window spent the venue's
order-query quota (10 per 30s). The cancel was then refused because the order had
already finished, the confirming read was rate-limited, and the bridge raised
"still working" -- so a fully filled order became an `unknown` claim, which blocks
every later order on the whole account. Two days lost 78 orders that way.

The venue's own refusal states the outcome ("...当前状态为FILLED_ALL，不支持撤单操作").
This module proves the bridge now keeps that evidence, and equally proves it does not
invent a terminal verdict from a refusal that says nothing about the order.

Run with the interpreter that has the moomoo SDK:

    python/.local/moomoo-venv/bin/python python/test_moomoo_bridge_order_proof.py
"""

import importlib.util
import json
import os
import sys

BRIDGE_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "moomoo_bridge.py")

# The exact refusal the venue returned for the LIN order on 2026-12-03.
LIN_CANCEL_REFUSAL = "US.LIN的限价单841358，当前状态为FILLED_ALL，不支持撤单操作。"
RATE_LIMIT_REFUSAL = "moomoo order 841358 still working; query rate limited (10 per 30s)"


def load_bridge():
    spec = importlib.util.spec_from_file_location("moomoo_bridge_under_test", BRIDGE_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class _FakeFrame:
    """Minimal stand-in for the SDK's DataFrame (`data.iloc[0]`, `len(data)`)."""

    def __init__(self, rows):
        self._rows = rows

    def __len__(self):
        return len(self._rows)

    @property
    def iloc(self):
        return self._rows


class _FakeTradeContext:
    def __init__(self, order_id, quantity):
        self._row = {
            "order_id": order_id,
            "order_status": "SUBMITTED",
            "dealt_qty": 0,
            "create_time": "2026-12-03 10:14:27",
            "updated_time": "2026-12-03 10:14:27",
        }
        self._quantity = quantity

    def place_order(self, **_kwargs):
        return _FakeFrame([self._row])


def _install_fakes(bridge, cancel_message, order_id, quantity):
    """Drive _place_order without a live OpenD: every venue call is a stub."""
    context = _FakeTradeContext(order_id, quantity)
    bridge.time.sleep = lambda _seconds: None  # the real window waits 20s
    bridge._ensure_write_context = lambda: context
    bridge._ensure_live_unlocked = lambda *_args, **_kwargs: None
    bridge._resolve_account_id = lambda *_args, **_kwargs: "2942168"
    bridge._trd_env = lambda *_args, **_kwargs: "PAPER"
    bridge._iso_market_time = lambda *_args, **_kwargs: "2026-12-03T15:14:40Z"
    # The confirming read is rate-limited: exactly what happened on 12-03.
    bridge._order_row = lambda *_args, **_kwargs: None
    bridge._cancel = lambda *_args, **_kwargs: (bridge.SDK.RET_ERROR, cancel_message)
    # place_order returns (ret, data) in the real SDK; the stub returns the frame alone.
    bridge._bounded_sdk_call = lambda fn, *args, **kwargs: (
        bridge.SDK.RET_OK,
        fn(*args, **kwargs),
    )


def _place(bridge):
    return bridge._place_order(
        {
            "instrument": "LIN",
            "side": "buy",
            "orderType": "limit",
            "quantity": 51,
            "limitPrice": 529.03,
            "session": "rth",
            "mode": "paper",
        }
    )


def check_terminal_parsing(bridge):
    cases = [
        (LIN_CANCEL_REFUSAL, "FILLED_ALL"),
        ("US.EWT的限价单835502，当前状态为CANCELLED_ALL，不支持撤单操作。", "CANCELLED_ALL"),
        (RATE_LIMIT_REFUSAL, None),
        ("", None),
    ]
    for message, expected in cases:
        actual = bridge._terminal_status_from_message(message)
        if actual != expected:
            raise AssertionError(
                "terminal parse of %r: expected %r, got %r" % (message, expected, actual)
            )
    print("OK   terminal status parsing (and no verdict from a rate-limit message)")


def check_filled_proof(bridge):
    _install_fakes(bridge, LIN_CANCEL_REFUSAL, "841358", 51)
    result = _place(bridge)
    if result.get("filledQuantity") != 51 or result.get("status") != "filled":
        raise AssertionError("expected a 51-share fill, got %s" % json.dumps(result, default=str))
    if result.get("orderId") != "841358":
        raise AssertionError("expected order 841358, got %r" % result.get("orderId"))
    print("OK   FILLED_ALL refusal becomes a fill instead of an unknown claim")


def check_unproven_stays_unresolved(bridge):
    _install_fakes(bridge, RATE_LIMIT_REFUSAL, "841358", 51)
    try:
        _place(bridge)
    except RuntimeError as error:
        print("OK   unproven refusal stays unresolved (%s)" % str(error)[:48])
        return
    raise AssertionError("a refusal that proves nothing must not become a fill")


def check_235_sessions(bridge):
    sdk = bridge.SDK
    real = sdk.TrdEnv.REAL
    paper = sdk.TrdEnv.SIMULATE
    assert bridge._resolve_order_session({"session": "rth"}, real, "limit") == sdk.Session.RTH
    try:
        bridge._resolve_order_session({}, real, "limit")
    except ValueError:
        pass
    else:
        raise AssertionError("a missing session must never default to RTH")
    assert bridge._resolve_order_session({"session": "ETH"}, real, "limit") == sdk.Session.ETH
    assert (
        bridge._resolve_order_session({"session": "overnight"}, real, "limit")
        == sdk.Session.OVERNIGHT
    )
    assert bridge._resolve_order_session({"session": "ALL"}, real, "limit") == sdk.Session.ALL
    assert bridge._protection_session(real) == sdk.Session.ALL
    assert bridge._protection_session(paper) == sdk.Session.RTH
    # Official moomoo: plain STOP triggers only in RTH; All Sessions accepts limit-type
    # stops only. A live GTC protection must therefore be STOP_LIMIT with a limit below
    # its trigger, or the overnight position is unprotected.
    kwargs, fields = bridge._stop_order_spec(real, 100.0)
    assert kwargs["order_type"] == sdk.OrderType.STOP_LIMIT
    assert kwargs["aux_price"] == 100.0
    assert 0 < kwargs["price"] <= 100.0
    assert kwargs["time_in_force"] == sdk.TimeInForce.GTC
    assert fields == {"orderType": "stop_limit", "limitPrice": kwargs["price"], "timeInForce": "gtc"}
    restored_kwargs, _ = bridge._stop_order_spec(real, 100.0, 96.5)
    assert restored_kwargs["price"] == 96.5
    assert restored_kwargs["aux_price"] == 100.0
    for bad_limit in (0, -1, 100.01, float("nan")):
        try:
            bridge._stop_order_spec(real, 100.0, bad_limit)
        except ValueError:
            continue
        raise AssertionError("must reject invalid protective stop limit: %r" % bad_limit)
    for payload, env, order_type in [
        ({"session": "bogus"}, real, "limit"),
        ({"session": "eth"}, real, "market"),
        ({"session": "overnight"}, paper, "limit"),
        ({"session": "all"}, paper, "limit"),
    ]:
        try:
            bridge._resolve_order_session(payload, env, order_type)
        except ValueError:
            continue
        raise AssertionError("must refuse before dispatch: %r" % (payload, env, order_type))
    print("OK   23/5 session routing and live 23/5 protective stop")


def check_live_protection_dispatch(bridge):
    sdk = bridge.SDK
    captured = {}

    def fake_call(fn, *args, **kwargs):
        captured.update(kwargs)
        return sdk.RET_OK, _FakeFrame([{"order_id": "stop-9", "order_status": "SUBMITTED"}])

    bridge._ensure_write_context = lambda: _FakeTradeContext("stop-9", 10)
    bridge._trd_env = lambda *_args, **_kwargs: sdk.TrdEnv.REAL
    bridge._ensure_live_unlocked = lambda *_args, **_kwargs: None
    bridge._resolve_account_id = lambda *_args, **_kwargs: "283445328626195428"
    bridge._bounded_sdk_call = fake_call
    result = bridge._place_protection(
        {"instrument": "US.SPY", "quantity": 10, "stopPrice": 500.0, "mode": "live"}
    )
    assert captured["order_type"] == sdk.OrderType.STOP_LIMIT
    assert captured["session"] == sdk.Session.ALL
    assert captured["aux_price"] == 500.0
    assert 0 < captured["price"] <= 500.0
    assert result["orderType"] == "stop_limit"
    assert result["limitPrice"] == captured["price"]
    assert result["timeInForce"] == "gtc"
    print("OK   live protection dispatches a 23/5 stop-limit under session=ALL")


def main():
    try:
        import moomoo  # noqa: F401
    except Exception as error:  # pragma: no cover - depends on the interpreter
        print("SKIP moomoo SDK not importable: %s" % error)
        return 0
    bridge = load_bridge()
    bridge.SDK = sys.modules["moomoo"]
    check_terminal_parsing(bridge)
    check_filled_proof(bridge)
    check_unproven_stays_unresolved(bridge)
    check_235_sessions(bridge)
    check_live_protection_dispatch(bridge)
    print("PASS moomoo bridge order proof")
    return 0


if __name__ == "__main__":
    sys.exit(main())
