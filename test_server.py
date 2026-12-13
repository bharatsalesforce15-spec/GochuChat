from __future__ import annotations

import http.client
import json
import tempfile
import threading
import unittest
from pathlib import Path

from server import ChatHTTPServer, ChatStore


def read_sse_event(resp: http.client.HTTPResponse) -> tuple[str, dict]:
    """Read a single SSE event (skipping heartbeat comments)."""
    event_name = "message"
    data_lines: list[str] = []
    while True:
        raw_line = resp.fp.readline()
        if not raw_line:
            raise EOFError("SSE stream closed")
        line = raw_line.decode("utf-8").rstrip("\r\n")
        if line == "":
            if data_lines:
                return event_name, json.loads("\n".join(data_lines))
            continue
        if line.startswith(":"):
            continue
        if line.startswith("event:"):
            event_name = line[len("event:") :].strip()
        elif line.startswith("data:"):
            data_lines.append(line[len("data:") :].strip())


class GochuchatServerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.db_path = Path(self.tmpdir.name) / "test.db"
        self.store = ChatStore(self.db_path)
        self.server = ChatHTTPServer(("127.0.0.1", 0), self.store)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.tmpdir.cleanup()

    def _request(
        self,
        method: str,
        path: str,
        body: dict | None = None,
        token: str | None = None,
    ) -> tuple[int, dict, bytes]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        headers: dict[str, str] = {}
        if token:
            headers["X-Auth-Token"] = token
        payload = None
        if body is not None:
            payload = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
            headers["Content-Length"] = str(len(payload))
        conn.request(method, path, body=payload, headers=headers)
        resp = conn.getresponse()
        raw = resp.read()
        resp_headers = {k.lower(): v for k, v in resp.getheaders()}
        conn.close()
        return resp.status, resp_headers, raw

    def _authenticate(self, client_id: str, name: str, passcode: str = "secret12") -> str:
        status, _, raw = self._request(
            "POST",
            "/api/auth",
            {"client_id": client_id, "name": name, "passcode": passcode},
        )
        self.assertEqual(status, 200, f"Auth failed: {raw}")
        return json.loads(raw)["token"]

    def test_health_and_pwa_assets(self) -> None:
        status, _, raw = self._request("GET", "/healthz")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(raw)["status"], "ok")

        for path in (
            "/",
            "/styles.css?v=8",
            "/app.js?v=8",
            "/manifest.webmanifest",
            "/sw.js",
            "/icon-192.png",
            "/icon-512.png",
            "/apple-touch-icon.png",
        ):
            status, headers, content = self._request("GET", path)
            self.assertEqual(status, 200, f"Failed fetching {path}")
            self.assertGreater(len(content), 0, f"Empty body for {path}")
            if path.endswith(".png"):
                self.assertEqual(content[:8], b"\x89PNG\r\n\x1a\n")
            if path == "/manifest.webmanifest":
                self.assertIn("application/manifest+json", headers["content-type"])
                manifest = json.loads(content.decode("utf-8"))
                self.assertEqual(manifest["short_name"], "Gochuchat")

    def test_one_time_passcode_and_env_token_persistence(self) -> None:
        # Initially needs first-run setup
        status, _, raw = self._request("GET", "/api/auth/status?client_id=user_one")
        self.assertEqual(status, 200)
        info = json.loads(raw)
        self.assertFalse(info["authenticated"])
        self.assertTrue(info["needs_setup"])

        # Unauthenticated chat access blocked
        status_unauth, _, _ = self._request("GET", "/api/chat?client_id=user_one")
        self.assertEqual(status_unauth, 401)

        # Too-short passcode rejected
        status_short, _, _ = self._request(
            "POST",
            "/api/auth",
            {"client_id": "user_one", "name": "Alice", "passcode": "12"},
        )
        self.assertEqual(status_short, 400)

        # First user sets one-time passcode
        token_a = self._authenticate("user_one", "Alice", "gochu99")

        # Status now reports authenticated and setup complete
        status, _, raw_ok = self._request(
            "GET", f"/api/auth/status?client_id=user_one&token={token_a}"
        )
        info_ok = json.loads(raw_ok)
        self.assertTrue(info_ok["authenticated"])
        self.assertFalse(info_ok["needs_setup"])

        # Wrong passcode rejected for second user
        status_bad, _, _ = self._request(
            "POST",
            "/api/auth",
            {"client_id": "user_two", "name": "Bob", "passcode": "wrong"},
        )
        self.assertEqual(status_bad, 401)

        # Correct passcode works for second user
        token_b = self._authenticate("user_two", "Bob", "gochu99")
        self.assertNotEqual(token_a, token_b)

        # Env-configured passcode tokens survive fresh DB/server restarts
        fresh_db = Path(self.tmpdir.name) / "ephemeral.db"
        store1 = ChatStore(fresh_db, env_passcode="mysecret")
        tok, err = store1.authenticate("phone_1", "mysecret")
        self.assertIsNone(err)
        self.assertIsNotNone(tok)

        fresh_db2 = Path(self.tmpdir.name) / "ephemeral_restarted.db"
        store2 = ChatStore(fresh_db2, env_passcode="mysecret")
        self.assertTrue(store2.verify_token("phone_1", tok))

    def test_messages_and_after_id_history(self) -> None:
        token_a = self._authenticate("user_one", "Alice", "secret12")
        token_b = self._authenticate("user_two", "Bob", "secret12")

        # Empty message rejected
        status, _, _ = self._request(
            "POST",
            "/api/chat/messages",
            {"client_id": "user_one", "name": "Alice", "body": "   "},
            token=token_a,
        )
        self.assertEqual(status, 400)

        status, _, raw1 = self._request(
            "POST",
            "/api/chat/messages",
            {"client_id": "user_one", "name": "Alice", "body": "Hey there!"},
            token=token_a,
        )
        self.assertEqual(status, 201)
        msg1 = json.loads(raw1)["message"]

        status, _, raw2 = self._request(
            "POST",
            "/api/chat/messages",
            {"client_id": "user_two", "name": "Bob", "body": "Hi Alice!"},
            token=token_b,
        )
        self.assertEqual(status, 201)
        msg2 = json.loads(raw2)["message"]
        self.assertGreater(msg2["id"], msg1["id"])

        status, _, raw_chat = self._request(
            "GET", "/api/chat?client_id=user_one", token=token_a
        )
        self.assertEqual(status, 200)
        data = json.loads(raw_chat)
        self.assertEqual([m["body"] for m in data["messages"]], ["Hey there!", "Hi Alice!"])

        status, _, raw_catchup = self._request(
            "GET",
            f"/api/chat?client_id=user_one&after_id={msg1['id']}",
            token=token_a,
        )
        self.assertEqual(status, 200)
        catchup = json.loads(raw_catchup)
        self.assertEqual([m["body"] for m in catchup["messages"]], ["Hi Alice!"])

    def test_realtime_sse_and_two_user_limit(self) -> None:
        token_a = self._authenticate("alice_1234", "Alice", "secret12")
        token_b = self._authenticate("bob_5678", "Bob", "secret12")
        token_c = self._authenticate("charlie_99", "Charlie", "secret12")

        conn_a = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        conn_a.request(
            "GET",
            f"/api/chat/events?client_id=alice_1234&token={token_a}&name=Alice",
            headers={"Accept": "text/event-stream"},
        )
        resp_a = conn_a.getresponse()
        self.assertEqual(resp_a.status, 200)
        ev, payload = read_sse_event(resp_a)
        self.assertEqual(ev, "presence")
        self.assertEqual(payload["online_count"], 1)

        conn_b = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        conn_b.request(
            "GET",
            f"/api/chat/events?client_id=bob_5678&token={token_b}&name=Bob",
            headers={"Accept": "text/event-stream"},
        )
        resp_b = conn_b.getresponse()
        self.assertEqual(resp_b.status, 200)
        ev_b, payload_b = read_sse_event(resp_b)
        self.assertEqual(ev_b, "presence")
        self.assertEqual(payload_b["online_count"], 2)

        ev_a2, payload_a2 = read_sse_event(resp_a)
        self.assertEqual(ev_a2, "presence")
        self.assertEqual(payload_a2["online_count"], 2)

        # 3rd user gets room_full over EventSource
        conn_c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        conn_c.request(
            "GET",
            f"/api/chat/events?client_id=charlie_99&token={token_c}&name=Charlie",
            headers={"Accept": "text/event-stream"},
        )
        resp_c = conn_c.getresponse()
        self.assertEqual(resp_c.status, 200)
        ev_c, payload_c = read_sse_event(resp_c)
        self.assertEqual(ev_c, "room_full")
        self.assertIn("2 people", payload_c["error"])
        conn_c.close()

        # Non-SSE client gets 409 Conflict
        status_c, _, _ = self._request(
            "GET",
            f"/api/chat/events?client_id=charlie_99&token={token_c}&name=Charlie",
        )
        self.assertEqual(status_c, 409)

        # Send message from Alice and confirm Bob receives it live over SSE
        status_msg, _, _ = self._request(
            "POST",
            "/api/chat/messages",
            {"client_id": "alice_1234", "name": "Alice", "body": "Live ping!"},
            token=token_a,
        )
        self.assertEqual(status_msg, 201)

        ev_b_msg, msg_payload = read_sse_event(resp_b)
        self.assertEqual(ev_b_msg, "message")
        self.assertEqual(msg_payload["body"], "Live ping!")
        self.assertEqual(msg_payload["sender_name"], "Alice")

        conn_a.close()
        conn_b.close()

    def test_push_config_and_subscription(self) -> None:
        status, _, raw = self._request("GET", "/api/push/config")
        self.assertEqual(status, 200)
        cfg = json.loads(raw)
        self.assertIn("supported", cfg)
        self.assertIn("public_key", cfg)

        token_a = self._authenticate("user_one", "Alice", "secret12")

        status_bad, _, _ = self._request(
            "POST",
            "/api/chat/push/subscribe",
            {
                "client_id": "user_one",
                "subscription": {"endpoint": "http://insecure.example/push"},
            },
            token=token_a,
        )
        self.assertEqual(status_bad, 400)

        endpoint = "https://push.example.com/sub/abc123"
        status_ok, _, _ = self._request(
            "POST",
            "/api/chat/push/subscribe",
            {
                "client_id": "user_one",
                "name": "Alice",
                "subscription": {
                    "endpoint": endpoint,
                    "keys": {"p256dh": "test", "auth": "test"},
                },
            },
            token=token_a,
        )
        self.assertEqual(status_ok, 200)

        status_unsub, _, _ = self._request(
            "POST",
            "/api/chat/push/unsubscribe",
            {"client_id": "user_one", "endpoint": endpoint},
            token=token_a,
        )
        self.assertEqual(status_unsub, 200)


if __name__ == "__main__":
    unittest.main()
