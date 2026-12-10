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
        db_path = Path(self.tmpdir.name) / "test.db"
        self.store = ChatStore(db_path)
        self.server = ChatHTTPServer(("127.0.0.1", 0), self.store)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.tmpdir.cleanup()

    def _request(self, method: str, path: str, body: dict | None = None) -> tuple[int, dict, bytes]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        headers = {}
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

    def test_health_and_pwa_assets(self) -> None:
        status, _, raw = self._request("GET", "/healthz")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(raw)["status"], "ok")

        for path in (
            "/",
            "/styles.css",
            "/app.js",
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

    def test_push_config_and_subscription(self) -> None:
        status, _, raw = self._request("GET", "/api/push/config")
        self.assertEqual(status, 200)
        cfg = json.loads(raw)
        self.assertIn("supported", cfg)
        self.assertIn("public_key", cfg)

        _, _, room_raw = self._request("POST", "/api/rooms")
        code = json.loads(room_raw)["code"]

        # Reject non-HTTPS push endpoint
        status_bad, _, _ = self._request(
            "POST",
            f"/api/rooms/{code}/push/subscribe",
            {
                "client_id": "user_one",
                "subscription": {"endpoint": "http://insecure.example/push"},
            },
        )
        self.assertEqual(status_bad, 400)

        # Save and unsubscribe valid HTTPS subscription
        endpoint = "https://push.example.com/sub/abc123"
        status_ok, _, _ = self._request(
            "POST",
            f"/api/rooms/{code}/push/subscribe",
            {
                "client_id": "user_one",
                "name": "Alice",
                "subscription": {
                    "endpoint": endpoint,
                    "keys": {"p256dh": "test", "auth": "test"},
                },
            },
        )
        self.assertEqual(status_ok, 200)

        status_unsub, _, _ = self._request(
            "POST",
            f"/api/rooms/{code}/push/unsubscribe",
            {"client_id": "user_one", "endpoint": endpoint},
        )
        self.assertEqual(status_unsub, 200)

    def test_room_messages_and_after_id_history(self) -> None:
        status, _, raw = self._request("POST", "/api/rooms")
        self.assertEqual(status, 201)
        code = json.loads(raw)["code"]
        self.assertEqual(len(code), 6)

        # Empty message rejected
        status, _, _ = self._request(
            "POST",
            f"/api/rooms/{code}/messages",
            {"client_id": "user_one", "name": "Alice", "body": "   "},
        )
        self.assertEqual(status, 400)

        # Send two messages
        status, _, raw1 = self._request(
            "POST",
            f"/api/rooms/{code}/messages",
            {"client_id": "user_one", "name": "Alice", "body": "Hey there!"},
        )
        self.assertEqual(status, 201)
        msg1 = json.loads(raw1)["message"]

        status, _, raw2 = self._request(
            "POST",
            f"/api/rooms/{code}/messages",
            {"client_id": "user_two", "name": "Bob", "body": "Hi Alice!"},
        )
        self.assertEqual(status, 201)
        msg2 = json.loads(raw2)["message"]
        self.assertGreater(msg2["id"], msg1["id"])

        # Full history
        status, _, raw_room = self._request("GET", f"/api/rooms/{code}")
        self.assertEqual(status, 200)
        data = json.loads(raw_room)
        self.assertEqual([m["body"] for m in data["messages"]], ["Hey there!", "Hi Alice!"])

        # Incremental catch-up via after_id
        status, _, raw_catchup = self._request(
            "GET", f"/api/rooms/{code}?after_id={msg1['id']}"
        )
        self.assertEqual(status, 200)
        catchup = json.loads(raw_catchup)
        self.assertEqual([m["body"] for m in catchup["messages"]], ["Hi Alice!"])

    def test_realtime_sse_and_two_user_limit(self) -> None:
        _, _, raw = self._request("POST", "/api/rooms")
        code = json.loads(raw)["code"]

        conn_a = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        conn_a.request(
            "GET",
            f"/api/rooms/{code}/events?client_id=alice_1234&name=Alice",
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
            f"/api/rooms/{code}/events?client_id=bob_5678&name=Bob",
            headers={"Accept": "text/event-stream"},
        )
        resp_b = conn_b.getresponse()
        self.assertEqual(resp_b.status, 200)
        ev_b, payload_b = read_sse_event(resp_b)
        self.assertEqual(ev_b, "presence")
        self.assertEqual(payload_b["online_count"], 2)

        # Alice also receives updated presence = 2
        ev_a2, payload_a2 = read_sse_event(resp_a)
        self.assertEqual(ev_a2, "presence")
        self.assertEqual(payload_a2["online_count"], 2)

        # 3rd user gets room_full over EventSource
        conn_c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        conn_c.request(
            "GET",
            f"/api/rooms/{code}/events?client_id=charlie_99&name=Charlie",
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
            "GET", f"/api/rooms/{code}/events?client_id=charlie_99&name=Charlie"
        )
        self.assertEqual(status_c, 409)

        # Send message from Alice and confirm Bob receives it live over SSE
        status_msg, _, _ = self._request(
            "POST",
            f"/api/rooms/{code}/messages",
            {"client_id": "alice_1234", "name": "Alice", "body": "Live ping!"},
        )
        self.assertEqual(status_msg, 201)

        ev_b_msg, msg_payload = read_sse_event(resp_b)
        self.assertEqual(ev_b_msg, "message")
        self.assertEqual(msg_payload["body"], "Live ping!")
        self.assertEqual(msg_payload["sender_name"], "Alice")

        conn_a.close()
        conn_b.close()


if __name__ == "__main__":
    unittest.main()
