#!/usr/bin/env python3
"""Gochuchat — Always-connected 2-user direct chat server.

Serves a mobile-first Progressive Web App (PWA) with one-time passcode
authentication, persistent client tokens, recent SQLite history, real-time
SSE messaging/presence/typing, and optional Web Push notifications.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import mimetypes
import os
import queue
import re
import secrets
import socket
import sqlite3
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

try:
    from cryptography.hazmat.primitives import serialization as _crypto_serialization
    from py_vapid import Vapid as _Vapid
    from py_vapid.utils import b64urlencode as _b64urlencode
    from pywebpush import WebPushException as _WebPushException
    from pywebpush import webpush as _webpush

    PUSH_LIBRARY_AVAILABLE = True
except ImportError:
    PUSH_LIBRARY_AVAILABLE = False

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
DEFAULT_DB_PATH = BASE_DIR / "data" / "chat.db"

MAIN_ROOM_CODE = "MAIN"
MAX_MESSAGE_LENGTH = 2000
MAX_NAME_LENGTH = 32
MIN_PASSCODE_LENGTH = 4
MAX_PASSCODE_LENGTH = 64
HISTORY_LIMIT = 150
MAX_ROOM_PARTICIPANTS = 2

mimetypes.add_type("application/manifest+json", ".webmanifest")
mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("image/svg+xml", ".svg")


class ChatStore:
    """Thread-safe SQLite storage, passcode auth, and SSE hub for a 2-user chat."""

    def __init__(self, db_path: Path, env_passcode: str = "") -> None:
        self.db_path = db_path
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._env_passcode = env_passcode.strip()
        self._db_lock = threading.Lock()
        self._hub_lock = threading.Lock()
        # room_code -> dict[client_id, dict]
        self._subscribers: dict[str, dict[str, dict[str, Any]]] = {}
        self._init_db()
        self.vapid_private_pem, self.vapid_public_key = self._init_vapid_keys()

    @property
    def push_supported(self) -> bool:
        return bool(
            PUSH_LIBRARY_AVAILABLE
            and self.vapid_private_pem
            and self.vapid_public_key
        )

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA foreign_keys=ON")
        return conn

    def _init_db(self) -> None:
        with self._db_lock:
            conn = self._connect()
            try:
                conn.executescript(
                    """
                    CREATE TABLE IF NOT EXISTS rooms (
                        code TEXT PRIMARY KEY,
                        created_at REAL NOT NULL
                    );

                    CREATE TABLE IF NOT EXISTS messages (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        room_code TEXT NOT NULL,
                        sender_id TEXT NOT NULL,
                        sender_name TEXT NOT NULL,
                        body TEXT NOT NULL,
                        created_at REAL NOT NULL,
                        FOREIGN KEY (room_code) REFERENCES rooms(code) ON DELETE CASCADE
                    );

                    CREATE INDEX IF NOT EXISTS idx_messages_room_id
                        ON messages(room_code, id);

                    CREATE TABLE IF NOT EXISTS app_config (
                        key TEXT PRIMARY KEY,
                        value TEXT NOT NULL
                    );

                    CREATE TABLE IF NOT EXISTS push_subscriptions (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        room_code TEXT NOT NULL,
                        client_id TEXT NOT NULL,
                        endpoint TEXT NOT NULL UNIQUE,
                        subscription_json TEXT NOT NULL,
                        updated_at REAL NOT NULL,
                        FOREIGN KEY (room_code) REFERENCES rooms(code) ON DELETE CASCADE
                    );

                    CREATE INDEX IF NOT EXISTS idx_push_room_client
                        ON push_subscriptions(room_code, client_id);
                    """
                )
                conn.execute(
                    "INSERT OR IGNORE INTO rooms (code, created_at) VALUES (?, ?)",
                    (MAIN_ROOM_CODE, time.time()),
                )
                conn.commit()
            finally:
                conn.close()

    def _init_vapid_keys(self) -> tuple[str | None, str | None]:
        if not PUSH_LIBRARY_AVAILABLE:
            return None, None

        env_priv = os.environ.get("VAPID_PRIVATE_KEY", "").strip()
        env_pub = os.environ.get("VAPID_PUBLIC_KEY", "").strip()
        if env_priv and env_pub:
            return env_priv.replace("\\n", "\n"), env_pub

        with self._db_lock:
            conn = self._connect()
            try:
                rows = conn.execute(
                    "SELECT key, value FROM app_config WHERE key IN ('vapid_private_pem', 'vapid_public_b64')"
                ).fetchall()
                existing = {r["key"]: r["value"] for r in rows}
                if "vapid_private_pem" in existing and "vapid_public_b64" in existing:
                    return existing["vapid_private_pem"], existing["vapid_public_b64"]

                vapid = _Vapid()
                vapid.generate_keys()
                priv_pem = vapid.private_pem().decode("utf-8")
                raw_pub = vapid.public_key.public_bytes(
                    _crypto_serialization.Encoding.X962,
                    _crypto_serialization.PublicFormat.UncompressedPoint,
                )
                pub_b64 = _b64urlencode(raw_pub)
                conn.execute(
                    "INSERT OR REPLACE INTO app_config (key, value) VALUES (?, ?)",
                    ("vapid_private_pem", priv_pem),
                )
                conn.execute(
                    "INSERT OR REPLACE INTO app_config (key, value) VALUES (?, ?)",
                    ("vapid_public_b64", pub_b64),
                )
                conn.commit()
                return priv_pem, pub_b64
            finally:
                conn.close()

    @staticmethod
    def _derive_hmac_key(passcode: str) -> bytes:
        return hashlib.sha256(f"gochuchat-auth-v1:{passcode}".encode("utf-8")).digest()

    @staticmethod
    def _hash_passcode(passcode: str, salt_hex: str) -> str:
        dk = hashlib.pbkdf2_hmac(
            "sha256",
            passcode.encode("utf-8"),
            bytes.fromhex(salt_hex),
            120_000,
        )
        return dk.hex()

    def needs_passcode_setup(self) -> bool:
        if self._env_passcode:
            return False
        with self._db_lock:
            conn = self._connect()
            try:
                row = conn.execute(
                    "SELECT 1 FROM app_config WHERE key = 'chat_passcode_hash'"
                ).fetchone()
                return row is None
            finally:
                conn.close()

    def _get_hmac_key(self) -> bytes | None:
        if self._env_passcode:
            return self._derive_hmac_key(self._env_passcode)
        with self._db_lock:
            conn = self._connect()
            try:
                row = conn.execute(
                    "SELECT value FROM app_config WHERE key = 'chat_hmac_key'"
                ).fetchone()
                return bytes.fromhex(row["value"]) if row else None
            finally:
                conn.close()

    def authenticate(self, client_id: str, passcode: str) -> tuple[str | None, str | None]:
        """Verify (or initialize on first run) the one-time passcode and return a persistent token."""
        if len(passcode) < MIN_PASSCODE_LENGTH or len(passcode) > MAX_PASSCODE_LENGTH:
            return None, f"Passcode must be {MIN_PASSCODE_LENGTH}-{MAX_PASSCODE_LENGTH} characters."

        if self._env_passcode:
            if not hmac.compare_digest(passcode, self._env_passcode):
                return None, "Incorrect passcode."
            hmac_key = self._derive_hmac_key(self._env_passcode)
            return self._sign_client_token(hmac_key, client_id), None

        with self._db_lock:
            conn = self._connect()
            try:
                rows = conn.execute(
                    "SELECT key, value FROM app_config WHERE key IN ('chat_passcode_salt', 'chat_passcode_hash', 'chat_hmac_key')"
                ).fetchall()
                cfg = {r["key"]: r["value"] for r in rows}

                if "chat_passcode_hash" not in cfg:
                    salt_hex = secrets.token_hex(16)
                    pw_hash = self._hash_passcode(passcode, salt_hex)
                    hmac_key = self._derive_hmac_key(passcode)
                    conn.execute(
                        "INSERT OR REPLACE INTO app_config (key, value) VALUES (?, ?)",
                        ("chat_passcode_salt", salt_hex),
                    )
                    conn.execute(
                        "INSERT OR REPLACE INTO app_config (key, value) VALUES (?, ?)",
                        ("chat_passcode_hash", pw_hash),
                    )
                    conn.execute(
                        "INSERT OR REPLACE INTO app_config (key, value) VALUES (?, ?)",
                        ("chat_hmac_key", hmac_key.hex()),
                    )
                    conn.commit()
                    return self._sign_client_token(hmac_key, client_id), None

                expected_hash = cfg["chat_passcode_hash"]
                actual_hash = self._hash_passcode(passcode, cfg["chat_passcode_salt"])
                if not hmac.compare_digest(actual_hash, expected_hash):
                    return None, "Incorrect passcode."

                hmac_key = bytes.fromhex(cfg["chat_hmac_key"])
                return self._sign_client_token(hmac_key, client_id), None
            finally:
                conn.close()

    @staticmethod
    def _sign_client_token(hmac_key: bytes, client_id: str) -> str:
        return hmac.new(hmac_key, client_id.encode("utf-8"), hashlib.sha256).hexdigest()

    def verify_token(self, client_id: str | None, token: str | None) -> bool:
        if not client_id or not token:
            return False
        hmac_key = self._get_hmac_key()
        if hmac_key is None:
            return False
        expected = self._sign_client_token(hmac_key, client_id)
        return hmac.compare_digest(expected, token.strip())

    def get_messages(
        self, after_id: int = 0, limit: int = HISTORY_LIMIT
    ) -> list[dict[str, Any]]:
        with self._db_lock:
            conn = self._connect()
            try:
                if after_id > 0:
                    rows = conn.execute(
                        """
                        SELECT id, room_code, sender_id, sender_name, body, created_at
                        FROM messages
                        WHERE room_code = ? AND id > ?
                        ORDER BY id ASC
                        LIMIT ?
                        """,
                        (MAIN_ROOM_CODE, after_id, limit),
                    ).fetchall()
                else:
                    rows = conn.execute(
                        """
                        SELECT id, room_code, sender_id, sender_name, body, created_at
                        FROM (
                            SELECT id, room_code, sender_id, sender_name, body, created_at
                            FROM messages
                            WHERE room_code = ?
                            ORDER BY id DESC
                            LIMIT ?
                        )
                        ORDER BY id ASC
                        """,
                        (MAIN_ROOM_CODE, limit),
                    ).fetchall()
                return [dict(r) for r in rows]
            finally:
                conn.close()

    def add_message(
        self, sender_id: str, sender_name: str, body: str
    ) -> dict[str, Any]:
        now = time.time()
        with self._db_lock:
            conn = self._connect()
            try:
                cursor = conn.execute(
                    """
                    INSERT INTO messages (room_code, sender_id, sender_name, body, created_at)
                    VALUES (?, ?, ?, ?, ?)
                    """,
                    (MAIN_ROOM_CODE, sender_id, sender_name, body, now),
                )
                msg_id = cursor.lastrowid
                conn.commit()
            finally:
                conn.close()

        message = {
            "id": msg_id,
            "room_code": MAIN_ROOM_CODE,
            "sender_id": sender_id,
            "sender_name": sender_name,
            "body": body,
            "created_at": now,
        }
        self._broadcast(MAIN_ROOM_CODE, "message", message)
        if self.push_supported:
            threading.Thread(
                target=self._dispatch_push_notifications,
                args=(sender_id, sender_name, body),
                daemon=True,
            ).start()
        return message

    def save_push_subscription(
        self, client_id: str, subscription: dict[str, Any]
    ) -> bool:
        endpoint = subscription.get("endpoint")
        if not isinstance(endpoint, str) or not endpoint.startswith("https://"):
            return False
        sub_json = json.dumps(subscription)
        now = time.time()
        with self._db_lock:
            conn = self._connect()
            try:
                conn.execute(
                    """
                    INSERT INTO push_subscriptions (room_code, client_id, endpoint, subscription_json, updated_at)
                    VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(endpoint) DO UPDATE SET
                        room_code = excluded.room_code,
                        client_id = excluded.client_id,
                        subscription_json = excluded.subscription_json,
                        updated_at = excluded.updated_at
                    """,
                    (MAIN_ROOM_CODE, client_id, endpoint, sub_json, now),
                )
                conn.commit()
                return True
            finally:
                conn.close()

    def delete_push_subscription(
        self, client_id: str, endpoint: str | None = None
    ) -> None:
        with self._db_lock:
            conn = self._connect()
            try:
                if endpoint:
                    conn.execute(
                        "DELETE FROM push_subscriptions WHERE client_id = ? AND endpoint = ?",
                        (client_id, endpoint),
                    )
                else:
                    conn.execute(
                        "DELETE FROM push_subscriptions WHERE client_id = ?",
                        (client_id,),
                    )
                conn.commit()
            finally:
                conn.close()

    def _delete_push_endpoint(self, endpoint: str) -> None:
        with self._db_lock:
            conn = self._connect()
            try:
                conn.execute(
                    "DELETE FROM push_subscriptions WHERE endpoint = ?", (endpoint,)
                )
                conn.commit()
            finally:
                conn.close()

    def _dispatch_push_notifications(
        self, sender_id: str, sender_name: str, body: str
    ) -> None:
        if not self.push_supported or not self.vapid_private_pem:
            return
        with self._db_lock:
            conn = self._connect()
            try:
                rows = conn.execute(
                    """
                    SELECT endpoint, subscription_json
                    FROM push_subscriptions
                    WHERE room_code = ? AND client_id != ?
                    """,
                    (MAIN_ROOM_CODE, sender_id),
                ).fetchall()
            finally:
                conn.close()

        if not rows:
            return

        preview = body if len(body) <= 140 else body[:137] + "..."
        payload = json.dumps(
            {
                "title": f"{sender_name} • Gochuchat",
                "body": preview,
                "url": "/",
            }
        )
        subject = os.environ.get("VAPID_SUBJECT", "mailto:admin@gochuchat.app")

        for row in rows:
            endpoint = row["endpoint"]
            try:
                sub_info = json.loads(row["subscription_json"])
                _webpush(
                    subscription_info=sub_info,
                    data=payload,
                    vapid_private_key=self.vapid_private_pem,
                    vapid_claims={"sub": subject},
                    ttl=86400,
                )
            except _WebPushException as exc:
                status = getattr(getattr(exc, "response", None), "status_code", None)
                if status in (404, 410):
                    self._delete_push_endpoint(endpoint)
            except Exception:
                pass

    def _presence_payload_locked(self, code: str) -> dict[str, Any]:
        subs = self._subscribers.get(code, {})
        users = [
            {"id": cid, "name": entry["name"]}
            for cid, entry in subs.items()
        ]
        return {
            "online_count": len(users),
            "max_users": MAX_ROOM_PARTICIPANTS,
            "users": users,
        }

    def get_presence(self) -> dict[str, Any]:
        with self._hub_lock:
            return self._presence_payload_locked(MAIN_ROOM_CODE)

    def join_stream(
        self, client_id: str, client_name: str
    ) -> tuple[queue.Queue[tuple[str, dict[str, Any]]] | None, str | None, int]:
        """Register an SSE subscriber, enforcing the 2-user limit."""
        q: queue.Queue[tuple[str, dict[str, Any]]] = queue.Queue(maxsize=128)
        with self._hub_lock:
            subs = self._subscribers.setdefault(MAIN_ROOM_CODE, {})
            if client_id not in subs and len(subs) >= MAX_ROOM_PARTICIPANTS:
                return None, "This 1-on-1 chat already has 2 people connected.", 0

            generation = (subs[client_id]["generation"] + 1) if client_id in subs else 1
            old_entry = subs.get(client_id)
            if old_entry is not None:
                try:
                    old_entry["queue"].put_nowait(("replaced", {"generation": generation}))
                except queue.Full:
                    pass

            subs[client_id] = {
                "name": client_name,
                "queue": q,
                "generation": generation,
            }
            presence = self._presence_payload_locked(MAIN_ROOM_CODE)

        self._broadcast(MAIN_ROOM_CODE, "presence", presence, exclude_client_id=client_id)
        return q, None, generation

    def leave_stream(self, client_id: str, generation: int) -> None:
        presence: dict[str, Any] | None = None
        with self._hub_lock:
            subs = self._subscribers.get(MAIN_ROOM_CODE)
            if subs and client_id in subs and subs[client_id]["generation"] == generation:
                del subs[client_id]
                if not subs:
                    del self._subscribers[MAIN_ROOM_CODE]
                    presence = {
                        "online_count": 0,
                        "max_users": MAX_ROOM_PARTICIPANTS,
                        "users": [],
                    }
                else:
                    presence = self._presence_payload_locked(MAIN_ROOM_CODE)

        if presence is not None:
            self._broadcast(MAIN_ROOM_CODE, "presence", presence)

    def send_typing(self, client_id: str, client_name: str, is_typing: bool) -> None:
        self._broadcast(
            MAIN_ROOM_CODE,
            "typing",
            {
                "sender_id": client_id,
                "sender_name": client_name,
                "is_typing": is_typing,
            },
            exclude_client_id=client_id,
        )

    def _broadcast(
        self,
        code: str,
        event: str,
        data: dict[str, Any],
        exclude_client_id: str | None = None,
    ) -> None:
        with self._hub_lock:
            subs = self._subscribers.get(code, {})
            targets = [
                (cid, entry["queue"])
                for cid, entry in subs.items()
                if cid != exclude_client_id
            ]
        for _, q in targets:
            try:
                q.put_nowait((event, data))
            except queue.Full:
                pass


class ChatHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, server_address: tuple[str, int], store: ChatStore) -> None:
        self.store = store
        super().__init__(server_address, ChatRequestHandler)


class ChatRequestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server: ChatHTTPServer

    def log_message(self, format: str, *args: Any) -> None:
        timestamp = time.strftime("%H:%M:%S")
        print(f"[{timestamp}] {self.address_string()} - {format % args}")

    def _send_json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _read_json_body(self) -> dict[str, Any] | None:
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            return None
        if length <= 0 or length > 32_768:
            return None
        raw = self.rfile.read(length)
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            return None
        return data if isinstance(data, dict) else None

    @staticmethod
    def _clean_name(raw: Any) -> str:
        if not isinstance(raw, str):
            return "Guest"
        cleaned = " ".join(raw.strip().split())[:MAX_NAME_LENGTH]
        return cleaned or "Guest"

    @staticmethod
    def _clean_client_id(raw: Any) -> str | None:
        if not isinstance(raw, str):
            return None
        cleaned = re.sub(r"[^A-Za-z0-9_-]", "", raw.strip())
        if len(cleaned) < 4 or len(cleaned) > 64:
            return None
        return cleaned

    def _get_token(self, query: dict[str, list[str]] | None = None, payload: dict[str, Any] | None = None) -> str | None:
        header_token = self.headers.get("X-Auth-Token")
        if header_token:
            return header_token.strip()
        if payload and isinstance(payload.get("token"), str):
            return payload["token"].strip()
        if query:
            vals = query.get("token")
            if vals and vals[0]:
                return vals[0].strip()
        return None

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        query = parse_qs(parsed.query)

        if path == "/healthz":
            self._send_json(HTTPStatus.OK, {"status": "ok"})
            return

        if path == "/api/push/config":
            self._send_json(
                HTTPStatus.OK,
                {
                    "supported": self.server.store.push_supported,
                    "public_key": self.server.store.vapid_public_key,
                },
            )
            return

        if path == "/api/auth/status":
            client_id = self._clean_client_id(query.get("client_id", [""])[0])
            token = self._get_token(query=query)
            needs_setup = self.server.store.needs_passcode_setup()
            authenticated = (
                not needs_setup
                and self.server.store.verify_token(client_id, token)
            )
            self._send_json(
                HTTPStatus.OK,
                {
                    "authenticated": authenticated,
                    "needs_setup": needs_setup,
                },
            )
            return

        if path == "/api/chat":
            client_id = self._clean_client_id(query.get("client_id", [""])[0])
            token = self._get_token(query=query)
            if not self.server.store.verify_token(client_id, token):
                self._send_json(
                    HTTPStatus.UNAUTHORIZED,
                    {
                        "error": "Passcode required",
                        "needs_setup": self.server.store.needs_passcode_setup(),
                    },
                )
                return

            try:
                after_id = int(query.get("after_id", ["0"])[0])
            except ValueError:
                after_id = 0
            messages = self.server.store.get_messages(after_id=max(0, after_id))
            presence = self.server.store.get_presence()
            self._send_json(
                HTTPStatus.OK,
                {"messages": messages, "presence": presence},
            )
            return

        if path == "/api/chat/events":
            client_id = self._clean_client_id(query.get("client_id", [""])[0])
            token = self._get_token(query=query)
            if not client_id or not self.server.store.verify_token(client_id, token):
                accept = self.headers.get("Accept", "")
                if "text/event-stream" in accept:
                    self.send_response(HTTPStatus.OK)
                    self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                    self.send_header("Cache-Control", "no-cache")
                    self.end_headers()
                    frame = f"event: auth_required\ndata: {json.dumps({'error': 'Passcode required'})}\n\n".encode("utf-8")
                    self.wfile.write(frame)
                    self.wfile.flush()
                else:
                    self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Passcode required"})
                return

            client_name = self._clean_name(query.get("name", ["Guest"])[0])
            try:
                after_id = int(query.get("after_id", ["0"])[0])
            except ValueError:
                after_id = 0
            self._stream_events(client_id, client_name, max(0, after_id))
            return

        self._serve_static(path)

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path

        if path == "/api/auth":
            payload = self._read_json_body()
            if payload is None:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid JSON body"})
                return
            client_id = self._clean_client_id(payload.get("client_id"))
            if not client_id:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid client_id"})
                return
            client_name = self._clean_name(payload.get("name"))
            raw_passcode = payload.get("passcode")
            if not isinstance(raw_passcode, str):
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Passcode required"})
                return
            passcode = raw_passcode.strip()
            token, err = self.server.store.authenticate(client_id, passcode)
            if token is None:
                status = (
                    HTTPStatus.BAD_REQUEST
                    if err and "must be" in err
                    else HTTPStatus.UNAUTHORIZED
                )
                self._send_json(status, {"error": err or "Incorrect passcode"})
                return
            self._send_json(HTTPStatus.OK, {"token": token, "name": client_name})
            return

        if not path.startswith("/api/chat/"):
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})
            return

        payload = self._read_json_body()
        if payload is None:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid JSON body"})
            return

        client_id = self._clean_client_id(payload.get("client_id"))
        token = self._get_token(payload=payload)
        if not client_id or not self.server.store.verify_token(client_id, token):
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Passcode required"})
            return
        client_name = self._clean_name(payload.get("name"))

        if path == "/api/chat/messages":
            raw_body = payload.get("body")
            if not isinstance(raw_body, str):
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Message body required"})
                return
            body = raw_body.strip()
            if not body:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Message cannot be empty"})
                return
            if len(body) > MAX_MESSAGE_LENGTH:
                self._send_json(
                    HTTPStatus.BAD_REQUEST,
                    {"error": f"Message too long (max {MAX_MESSAGE_LENGTH} characters)"},
                )
                return

            message = self.server.store.add_message(client_id, client_name, body)
            self._send_json(HTTPStatus.CREATED, {"message": message})
            return

        if path == "/api/chat/typing":
            is_typing = bool(payload.get("is_typing", False))
            self.server.store.send_typing(client_id, client_name, is_typing)
            self._send_json(HTTPStatus.OK, {"ok": True})
            return

        if path == "/api/chat/push/subscribe":
            subscription = payload.get("subscription")
            if not isinstance(subscription, dict):
                self._send_json(
                    HTTPStatus.BAD_REQUEST, {"error": "Valid push subscription required"}
                )
                return
            ok = self.server.store.save_push_subscription(client_id, subscription)
            if not ok:
                self._send_json(
                    HTTPStatus.BAD_REQUEST, {"error": "Invalid push subscription endpoint"}
                )
                return
            self._send_json(HTTPStatus.OK, {"ok": True})
            return

        if path == "/api/chat/push/unsubscribe":
            endpoint = payload.get("endpoint")
            self.server.store.delete_push_subscription(
                client_id, endpoint if isinstance(endpoint, str) else None
            )
            self._send_json(HTTPStatus.OK, {"ok": True})
            return

        self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})

    def _stream_events(
        self, client_id: str, client_name: str, after_id: int
    ) -> None:
        q, err, generation = self.server.store.join_stream(client_id, client_name)
        if q is None:
            accept = self.headers.get("Accept", "")
            if "text/event-stream" in accept:
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Cache-Control", "no-cache")
                self.end_headers()
                frame = f"event: room_full\ndata: {json.dumps({'error': err or 'Chat is full'})}\n\n".encode("utf-8")
                self.wfile.write(frame)
                self.wfile.flush()
            else:
                self._send_json(HTTPStatus.CONFLICT, {"error": err or "Chat is full"})
            return

        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache, no-transform")
        self.send_header("Connection", "keep-alive")
        self.send_header("X-Accel-Buffering", "no")
        self.end_headers()

        def write_event(event_name: str, data: dict[str, Any]) -> None:
            frame = f"event: {event_name}\ndata: {json.dumps(data)}\n\n".encode("utf-8")
            self.wfile.write(frame)
            self.wfile.flush()

        try:
            if after_id > 0:
                missed = self.server.store.get_messages(after_id=after_id)
                for msg in missed:
                    write_event("message", msg)

            write_event("presence", self.server.store.get_presence())

            while True:
                try:
                    event_name, data = q.get(timeout=15.0)
                    if event_name == "replaced":
                        break
                    write_event(event_name, data)
                except queue.Empty:
                    write_event("ping", {"ts": time.time()})
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            self.server.store.leave_stream(client_id, generation)

    def _serve_static(self, req_path: str) -> None:
        if req_path == "/" or req_path == "":
            rel_path = "index.html"
        else:
            rel_path = req_path.lstrip("/")

        target = (STATIC_DIR / rel_path).resolve()
        try:
            target.relative_to(STATIC_DIR.resolve())
        except ValueError:
            self._send_json(HTTPStatus.FORBIDDEN, {"error": "Forbidden"})
            return

        if not target.is_file():
            if "." not in Path(rel_path).name:
                target = STATIC_DIR / "index.html"
            else:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "File not found"})
                return

        mime, _ = mimetypes.guess_type(str(target))
        content_type = mime or "application/octet-stream"
        if content_type.startswith("text/") or content_type in (
            "application/javascript",
            "application/manifest+json",
        ):
            content_type = f"{content_type}; charset=utf-8"

        data = target.read_bytes()
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        if target.suffix in (".html", ".css", ".js", ".webmanifest"):
            self.send_header("Cache-Control", "no-cache, no-store, must-revalidate")
        else:
            self.send_header("Cache-Control", "public, max-age=3600")
        self.end_headers()
        self.wfile.write(data)


def get_lan_ip() -> str | None:
    """Best-effort detection of the local Wi-Fi IP address for phone testing."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.connect(("8.8.8.8", 80))
        return sock.getsockname()[0]
    except OSError:
        return None
    finally:
        sock.close()


def main() -> None:
    host = os.environ.get("HOST", "0.0.0.0")
    port = int(os.environ.get("PORT", "8080"))
    db_path = Path(os.environ.get("CHAT_DB_PATH", str(DEFAULT_DB_PATH)))
    env_passcode = os.environ.get("CHAT_PASSCODE", "")

    store = ChatStore(db_path, env_passcode=env_passcode)
    server = ChatHTTPServer((host, port), store)

    lan_ip = get_lan_ip()
    print("=" * 56)
    print("Gochuchat Server Running")
    print(f"Local URL:   http://localhost:{port}")
    if lan_ip:
        print(f"Wi-Fi URL:   http://{lan_ip}:{port}  (open on iPhone/Android)")
    print(f"Database:    {db_path}")
    print(f"Passcode:    {'from CHAT_PASSCODE env' if env_passcode.strip() else 'in-app first-run setup'}")
    print(f"Web Push:    {'enabled' if store.push_supported else 'browser alerts only (install pywebpush for closed-app push)'}")
    print("=" * 56)

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down Gochuchat server...")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
