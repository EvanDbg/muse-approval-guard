#!/usr/bin/env python3
"""Reliable Muse chat sender using muse_cli.gateway with HTTP ACK + history confirmation.

Works around upstream `muse-cli send --wait 0` closing the WebSocket before
`POST /chat/stream` is acknowledged and persisted by the Muse VM daemon.
"""
import argparse
import json
import sys
import time

from muse_cli.cli import connect, fmt_event, is_reply, load_config
from muse_cli.gateway import AuthError, GatewayError


def wait_stream_ack(gw, stream_sid, timeout=12.0):
    """Wait for the HTTP response frame of POST /chat/stream."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        sf = gw._read_frame(deadline=deadline)
        if sf.stream_id != stream_sid:
            continue
        kind = sf.WhichOneof("kind")
        if kind == "reset":
            raise GatewayError(-1, f"chat.stream reset {sf.reset.code}: {sf.reset.reason}")
        if kind == "response":
            status = sf.response.status
            body = bytes(sf.response.body or b"")
            if status < 200 or status >= 300:
                raise GatewayError(status, body[:300].decode("utf-8", "replace"))
            return status
    raise TimeoutError("chat.stream acknowledgement timed out")


def find_user_event(events, baseline):
    for ev in sorted(events, key=lambda e: e.get("seq") or 0):
        if (ev.get("seq") or 0) > baseline and ev.get("event_name") == "message.user":
            return ev
    return None


def main(argv=None):
    ap = argparse.ArgumentParser(description="Send a Muse chat message with delivery ACK")
    ap.add_argument("--thread", default=None)
    ap.add_argument("--wait", type=int, default=0)
    ap.add_argument("text")
    args = ap.parse_args(argv)

    cfg = load_config()
    gw = connect(cfg)
    try:
        scope = {"session_id": args.thread} if args.thread else {}
        h = gw.call_json("chat.history", body={"limit": 1, **scope})
        baseline = max((e.get("seq") or 0 for e in h.get("chat_events", [])), default=0)

        params = {
            "items": [{"type": "text", "text": args.text}],
            "node_id": cfg["node_id"],
            "capabilities": {},
            **scope,
        }
        stream_sid = gw._open("chat.stream", body=params)
        ack_status = wait_stream_ack(gw, stream_sid, timeout=12.0)

        # Confirm the user message actually landed in chat.history before closing WS.
        user_seq = None
        reply = None
        confirm_deadline = time.monotonic() + max(8.0, float(args.wait))
        while time.monotonic() < confirm_deadline:
            try:
                h = gw.call_json("chat.history", body={"limit": 10, **scope})
            except (GatewayError, TimeoutError):
                time.sleep(0.5)
                continue
            evs = h.get("chat_events", [])
            if user_seq is None:
                u = find_user_event(evs, baseline)
                if u is not None:
                    user_seq = u.get("seq")
            if args.wait > 0:
                for ev in sorted(evs, key=lambda e: e.get("seq") or 0):
                    if is_reply(ev, baseline):
                        reply = fmt_event(ev)
                        break
            if user_seq is not None and (args.wait <= 0 or reply is not None):
                break
            time.sleep(0.5 if user_seq is None else 1.0)

        if user_seq is None:
            raise GatewayError(-1, "chat.stream accepted but message did not appear in chat.history")

        result = {
            "sent": True,
            "delivered": True,
            "ack_status": ack_status,
            "stream": stream_sid,
            "user_seq": user_seq,
        }
        if reply is not None:
            result["reply"] = reply
        elif args.wait > 0:
            result["note"] = f"delivered (seq {user_seq}); no reply within {args.wait}s"
        print(json.dumps(result, ensure_ascii=False))
        sys.stdout.flush()
    finally:
        gw.close()


if __name__ == "__main__":
    try:
        main()
    except AuthError as e:
        print(f"auth error: {e}", file=sys.stderr)
        sys.exit(2)
    except GatewayError as e:
        print(f"gateway error: {e}", file=sys.stderr)
        sys.exit(3)
    except TimeoutError as e:
        print(f"timeout: {e}", file=sys.stderr)
        sys.exit(4)
