import base64
import binascii
import getpass
import hashlib
import hmac
import http.cookies
import ipaddress
import json
import os
import re
import secrets
import sqlite3
import socket
import sys
import threading
import time
from contextlib import contextmanager
from datetime import date, datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit


APP_DIR = Path(__file__).resolve().parent
DATABASE_PATH = APP_DIR / "dogrelationships.sqlite3"
MAX_REQUEST_BYTES = 16_384
PASSWORD_HASH_ITERATIONS = 310_000
SESSION_LIFETIME_SECONDS = 12 * 60 * 60
SESSION_COOKIE_NAME = "dog_tracker_session"
LAN_ACCESS_ENABLED = os.environ.get("DOG_TRACKER_LAN") == "1"
ACCESS_PIN = "".join(secrets.choice("0123456789") for _ in range(10))
USER_SESSIONS = {}
USER_SESSIONS_LOCK = threading.Lock()
STATIC_ASSETS = {
    "/storage.js": ("storage.js", "text/javascript; charset=utf-8"),
    "/pwa-register.js": ("pwa-register.js", "text/javascript; charset=utf-8"),
    "/service-worker.js": ("service-worker.js", "text/javascript; charset=utf-8"),
    "/manifest.webmanifest": ("manifest.webmanifest", "application/manifest+json; charset=utf-8"),
    "/icon.svg": ("icon.svg", "image/svg+xml"),
    "/apple-touch-icon.png": ("apple-touch-icon.png", "image/png"),
}


def connect_database():
    connection = sqlite3.connect(DATABASE_PATH)
    connection.row_factory = sqlite3.Row
    return connection


@contextmanager
def database_connection():
    connection = connect_database()
    try:
        with connection:
            yield connection
    finally:
        connection.close()


def initialize_database():
    with database_connection() as connection:
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT NOT NULL UNIQUE,
                password_salt BLOB NOT NULL,
                password_hash BLOB NOT NULL,
                created_at TEXT NOT NULL,
                is_admin INTEGER NOT NULL DEFAULT 0 CHECK (is_admin IN (0, 1)),
                disabled_at TEXT
            )
            """
        )
        user_columns = {
            row["name"] for row in
            connection.execute("PRAGMA table_info(users)").fetchall()
        }
        if "is_admin" not in user_columns:
            connection.execute(
                "ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0"
            )
        if "disabled_at" not in user_columns:
            connection.execute("ALTER TABLE users ADD COLUMN disabled_at TEXT")
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                dog TEXT NOT NULL CHECK (dog IN ('A', 'B')),
                behavior TEXT NOT NULL CHECK (behavior IN ('friendly', 'aggressive')),
                timestamp TEXT NOT NULL
            )
            """
        )
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            )
            """
        )
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS training_sessions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                dog TEXT NOT NULL CHECK (dog IN ('A', 'B', 'both')),
                activity TEXT NOT NULL CHECK (length(activity) BETWEEN 1 AND 80),
                success TEXT NOT NULL CHECK (
                    success IN ('great', 'good', 'practicing', 'difficult')
                ),
                duration_minutes INTEGER NOT NULL CHECK (
                    duration_minutes BETWEEN 1 AND 600
                ),
                notes TEXT NOT NULL DEFAULT '' CHECK (length(notes) <= 1000),
                timestamp TEXT NOT NULL
            )
            """
        )
        for table in ("events", "training_sessions"):
            columns = {
                row["name"] for row in
                connection.execute(f"PRAGMA table_info({table})").fetchall()
            }
            if "user_id" not in columns:
                connection.execute(
                    f"ALTER TABLE {table} ADD COLUMN user_id INTEGER REFERENCES users(id)"
                )
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS user_settings (
                user_id INTEGER NOT NULL REFERENCES users(id),
                key TEXT NOT NULL,
                value TEXT NOT NULL,
                PRIMARY KEY (user_id, key)
            )
            """
        )
        connection.executemany(
            "INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)",
            (("dog_a_name", "Dog A"), ("dog_b_name", "Dog B")),
        )


def account_names(connection, user_id):
    settings = dict(connection.execute(
        "SELECT key, value FROM user_settings WHERE user_id = ?", (user_id,)
    ).fetchall())
    return {
        "A": settings.get("dog_a_name", "Dog A"),
        "B": settings.get("dog_b_name", "Dog B"),
    }


def revoke_user_sessions(user_id):
    with USER_SESSIONS_LOCK:
        tokens = [
            token_hash for token_hash, (session_user_id, _) in USER_SESSIONS.items()
            if session_user_id == user_id
        ]
        for token_hash in tokens:
            USER_SESSIONS.pop(token_hash, None)


def parse_report_range(query):
    if len(query.get("date", [])) != 1 or len(query.get("start", [])) != 1 or \
            len(query.get("end", [])) != 1:
        raise ValueError("Choose a date to export.")
    report_date = date.fromisoformat(query["date"][0])
    start = datetime.fromisoformat(query["start"][0].replace("Z", "+00:00"))
    end = datetime.fromisoformat(query["end"][0].replace("Z", "+00:00"))
    if start.utcoffset() is None or end.utcoffset() is None or end <= start or \
            end - start > timedelta(hours=26):
        raise ValueError("The selected report range is invalid.")
    return report_date, start, end


class TrackerHandler(BaseHTTPRequestHandler):
    server_version = "DogRelationshipTracker/1.0"

    def log_message(self, format_string, *args):
        print(f"{self.address_string()} - {format_string % args}", flush=True)

    def session_user_id(self):
        cookies = http.cookies.SimpleCookie()
        try:
            cookies.load(self.headers.get("Cookie", ""))
        except http.cookies.CookieError:
            return None
        cookie = cookies.get(SESSION_COOKIE_NAME)
        if cookie is None:
            return None

        token_hash = hashlib.sha256(cookie.value.encode("ascii", "ignore")).digest()
        now = time.time()
        with USER_SESSIONS_LOCK:
            session = USER_SESSIONS.get(token_hash)
            if session is None:
                return None
            user_id, expires_at = session
            if expires_at <= now:
                USER_SESSIONS.pop(token_hash, None)
                return None
        return user_id

    def require_account(self):
        self.user_id = self.session_user_id()
        if self.user_id is None:
            self.send_json(401, {"error": "Sign in to access this account."})
            return False
        try:
            with database_connection() as connection:
                account = connection.execute(
                    "SELECT is_admin, disabled_at FROM users WHERE id = ?",
                    (self.user_id,),
                ).fetchone()
        except sqlite3.Error as error:
            print(f"Unable to verify local account: {error}", flush=True)
            self.send_json(500, {"error": "Unable to verify this account."})
            return False
        if account is None or account["disabled_at"] is not None:
            revoke_user_sessions(self.user_id)
            self.user_id = None
            self.send_json(401, {"error": "This account is disabled or no longer exists."})
            return False
        self.is_admin = bool(account["is_admin"])
        return True

    def require_admin(self):
        if not self.require_account():
            return False
        if not self.is_admin:
            self.send_json(403, {"error": "Administrator access is required."})
            return False
        return True

    def redirect_to_login(self):
        self.send_response(303)
        self.send_header("Location", "/login.html")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def authorize_request(self):
        if not LAN_ACCESS_ENABLED or ipaddress.ip_address(self.client_address[0]).is_loopback:
            return True

        authorization = self.headers.get("Authorization", "")
        scheme, separator, encoded_credentials = authorization.partition(" ")
        if scheme.lower() == "basic" and separator:
            try:
                decoded = base64.b64decode(
                    encoded_credentials, validate=True
                ).decode("ascii")
                username, separator, password = decoded.partition(":")
                if separator and hmac.compare_digest(username, "dog") and \
                        hmac.compare_digest(password, ACCESS_PIN):
                    return True
            except (binascii.Error, UnicodeDecodeError):
                pass

        self.send_response(401)
        self.send_header(
            "WWW-Authenticate",
            'Basic realm="Dog Relationship Tracker", charset="UTF-8"',
        )
        self.send_header("Content-Length", "0")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        return False

    def send_json(self, status, payload, headers=()):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for name, value in headers:
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(body)

    def read_json(self):
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError as error:
            raise ValueError("Invalid request length.") from error
        if length < 1 or length > MAX_REQUEST_BYTES:
            raise ValueError("Request body is empty or too large.")
        try:
            return json.loads(self.rfile.read(length).decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise ValueError("Request body must be valid JSON.") from error

    def do_GET(self):
        if not self.authorize_request():
            return
        request = urlsplit(self.path)
        if request.path in ("/login", "/login.html"):
            self.serve_login()
        elif request.path == "/api/auth/session":
            self.get_auth_session()
        elif request.path.startswith("/api/admin/") and not self.require_admin():
            return
        elif request.path.startswith("/api/") and not self.require_account():
            return
        elif request.path in ("/admin", "/admin.html"):
            if self.session_user_id() is None:
                self.redirect_to_login()
                return
            if not self.require_admin():
                return
            self.serve_admin()
        elif request.path in ("/", "/index.html", "/training", "/training.html",
                              "/reports", "/reports.html"):
            if self.session_user_id() is None:
                self.redirect_to_login()
                return
            if not self.require_account():
                return
            if request.path in ("/", "/index.html"):
                self.serve_index()
            elif request.path in ("/training", "/training.html"):
                self.serve_training()
            else:
                self.serve_reports()
        elif request.path == "/api/state":
            self.get_state()
        elif request.path == "/api/training":
            self.get_training()
        elif request.path == "/api/admin/users":
            self.get_admin_users()
        elif request.path == "/api/backup/export":
            self.export_backup()
        elif request.path == "/api/training/daily-report":
            self.export_daily_training_report(parse_qs(request.query))
        elif request.path == "/api/training/export":
            self.export_training_log()
        elif request.path == "/api/export":
            self.export_relationship_report(parse_qs(request.query))
        elif request.path in STATIC_ASSETS:
            self.serve_asset(request.path)
        else:
            self.send_json(404, {"error": "Not found."})

    def do_POST(self):
        if not self.authorize_request():
            return
        request = urlsplit(self.path)
        if request.path == "/api/auth/register":
            self.register_account()
            return
        if request.path == "/api/auth/login":
            self.login_account()
            return
        if request.path == "/api/auth/logout":
            self.logout_account()
            return
        if request.path.startswith("/api/admin/"):
            if not self.require_admin():
                return
            match = re.fullmatch(
                r"/api/admin/users/([1-9][0-9]*)/enable", request.path
            )
            if match is None:
                self.send_json(404, {"error": "Not found."})
                return
            self.set_user_enabled(int(match.group(1)), True)
            return
        if request.path.startswith("/api/") and not self.require_account():
            return
        if request.path == "/api/events":
            self.create_event()
        elif request.path == "/api/names":
            self.update_names()
        elif request.path == "/api/training":
            self.create_training()
        else:
            self.send_json(404, {"error": "Not found."})

    def do_DELETE(self):
        if not self.authorize_request():
            return
        request = urlsplit(self.path)
        if request.path.startswith("/api/admin/"):
            if not self.require_admin():
                return
            match = re.fullmatch(r"/api/admin/users/([1-9][0-9]*)", request.path)
            if match is None:
                self.send_json(404, {"error": "Not found."})
                return
            self.set_user_enabled(int(match.group(1)), False)
            return
        if not self.require_account():
            return
        match = re.fullmatch(r"/api/events/([1-9][0-9]*)", request.path)
        if match is None:
            training_match = re.fullmatch(r"/api/training/([1-9][0-9]*)", request.path)
            if training_match is None:
                self.send_json(404, {"error": "Not found."})
                return
            self.delete_training(int(training_match.group(1)))
            return
        self.delete_event(int(match.group(1)))

    def serve_login(self):
        try:
            body = (APP_DIR / "login.html").read_bytes()
        except OSError as error:
            print(f"Unable to read login.html: {error}", flush=True)
            self.send_json(500, {"error": "Unable to load the login page."})
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def get_auth_session(self):
        user_id = self.session_user_id()
        if user_id is None:
            self.send_json(200, {"user": None})
            return
        try:
            with database_connection() as connection:
                row = connection.execute(
                    """
                    SELECT id, username, is_admin, disabled_at
                    FROM users WHERE id = ?
                    """,
                    (user_id,),
                ).fetchone()
        except sqlite3.Error as error:
            print(f"Unable to read account session: {error}", flush=True)
            self.send_json(500, {"error": "Unable to read the account session."})
            return
        if row is None or row["disabled_at"] is not None:
            revoke_user_sessions(user_id)
            self.send_json(200, {"user": None})
            return
        self.send_json(200, {
            "user": {
                "id": row["id"],
                "username": row["username"],
                "is_admin": bool(row["is_admin"]),
            }
        })

    def create_account_session(self, user_id):
        token = secrets.token_urlsafe(32)
        token_hash = hashlib.sha256(token.encode("ascii")).digest()
        with USER_SESSIONS_LOCK:
            USER_SESSIONS[token_hash] = (user_id, time.time() + SESSION_LIFETIME_SECONDS)
        return (
            f"{SESSION_COOKIE_NAME}={token}; Path=/; Max-Age={SESSION_LIFETIME_SECONDS}; "
            "HttpOnly; SameSite=Strict"
        )

    def register_account(self):
        try:
            payload = self.read_json()
        except ValueError as error:
            self.send_json(400, {"error": str(error)})
            return
        if not isinstance(payload, dict):
            self.send_json(400, {"error": "Provide a username and password."})
            return
        username = payload.get("username")
        password = payload.get("password")
        if not isinstance(username, str) or not re.fullmatch(
            r"[A-Za-z0-9_.-]{3,32}", username.strip()
        ):
            self.send_json(400, {
                "error": "Use a username of 3 to 32 letters, numbers, dots, underscores, or hyphens."
            })
            return
        if not isinstance(password, str) or not 8 <= len(password) <= 128:
            self.send_json(400, {"error": "Use a password of 8 to 128 characters."})
            return

        username = username.strip().lower()
        salt = secrets.token_bytes(16)
        password_hash = hashlib.pbkdf2_hmac(
            "sha256", password.encode("utf-8"), salt, PASSWORD_HASH_ITERATIONS
        )
        try:
            with database_connection() as connection:
                user_count = connection.execute(
                    "SELECT COUNT(*) FROM users WHERE is_admin = 0"
                ).fetchone()[0]
                cursor = connection.execute(
                    """
                    INSERT INTO users (username, password_salt, password_hash, created_at)
                    VALUES (?, ?, ?, ?)
                    """,
                    (
                        username, salt, password_hash,
                        datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
                    ),
                )
                user_id = cursor.lastrowid
                if user_count == 0:
                    connection.execute(
                        "UPDATE events SET user_id = ? WHERE user_id IS NULL", (user_id,)
                    )
                    connection.execute(
                        "UPDATE training_sessions SET user_id = ? WHERE user_id IS NULL",
                        (user_id,),
                    )
                    legacy_settings = dict(
                        connection.execute("SELECT key, value FROM settings").fetchall()
                    )
                else:
                    legacy_settings = {}
                names = (
                    legacy_settings.get("dog_a_name", "Dog A"),
                    legacy_settings.get("dog_b_name", "Dog B"),
                )
                connection.executemany(
                    "INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?)",
                    (
                        (user_id, "dog_a_name", names[0]),
                        (user_id, "dog_b_name", names[1]),
                    ),
                )
        except sqlite3.IntegrityError:
            self.send_json(409, {"error": "That username is already registered."})
            return
        except sqlite3.Error as error:
            print(f"Unable to register local account: {error}", flush=True)
            self.send_json(500, {"error": "Unable to register this account."})
            return

        cookie = self.create_account_session(user_id)
        self.send_json(201, {
            "user": {"id": user_id, "username": username, "is_admin": False}
        }, (("Set-Cookie", cookie),))

    def login_account(self):
        try:
            payload = self.read_json()
        except ValueError as error:
            self.send_json(400, {"error": str(error)})
            return
        if not isinstance(payload, dict) or not isinstance(payload.get("username"), str) or \
                not isinstance(payload.get("password"), str):
            self.send_json(400, {"error": "Provide a username and password."})
            return
        username = payload["username"].strip().lower()
        password = payload["password"]
        try:
            with database_connection() as connection:
                row = connection.execute(
                    """
                    SELECT id, username, password_salt, password_hash,
                           is_admin, disabled_at
                    FROM users WHERE username = ?
                    """,
                    (username,),
                ).fetchone()
        except sqlite3.Error as error:
            print(f"Unable to verify local account: {error}", flush=True)
            self.send_json(500, {"error": "Unable to sign in right now."})
            return
        if row is None or not 8 <= len(password) <= 128:
            self.send_json(401, {"error": "Username or password is incorrect."})
            return
        candidate = hashlib.pbkdf2_hmac(
            "sha256", password.encode("utf-8"), row["password_salt"],
            PASSWORD_HASH_ITERATIONS
        )
        if not hmac.compare_digest(candidate, row["password_hash"]):
            self.send_json(401, {"error": "Username or password is incorrect."})
            return
        if row["disabled_at"] is not None:
            self.send_json(401, {"error": "Username or password is incorrect."})
            return
        cookie = self.create_account_session(row["id"])
        self.send_json(200, {
            "user": {
                "id": row["id"],
                "username": row["username"],
                "is_admin": bool(row["is_admin"]),
            }
        }, (("Set-Cookie", cookie),))

    def logout_account(self):
        cookies = http.cookies.SimpleCookie()
        try:
            cookies.load(self.headers.get("Cookie", ""))
        except http.cookies.CookieError:
            cookies = http.cookies.SimpleCookie()
        cookie = cookies.get(SESSION_COOKIE_NAME)
        if cookie is not None:
            token_hash = hashlib.sha256(cookie.value.encode("ascii", "ignore")).digest()
            with USER_SESSIONS_LOCK:
                USER_SESSIONS.pop(token_hash, None)
        self.send_json(200, {"ok": True}, ((
            "Set-Cookie",
            f"{SESSION_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict"
        ),))

    def get_admin_users(self):
        try:
            with database_connection() as connection:
                rows = connection.execute(
                    """
                    SELECT id, username, created_at, disabled_at, is_admin
                    FROM users
                    ORDER BY username COLLATE NOCASE, id
                    """
                ).fetchall()
        except sqlite3.Error as error:
            print(f"Unable to list local accounts: {error}", flush=True)
            self.send_json(500, {"error": "Unable to load local accounts."})
            return
        self.send_json(200, {
            "users": [
                {
                    "id": row["id"],
                    "username": row["username"],
                    "created_at": row["created_at"],
                    "disabled_at": row["disabled_at"],
                    "is_admin": bool(row["is_admin"]),
                }
                for row in rows
            ]
        })

    def set_user_enabled(self, user_id, enabled):
        if user_id == self.user_id:
            self.send_json(409, {"error": "You cannot disable your own account."})
            return
        try:
            with database_connection() as connection:
                account = connection.execute(
                    """
                    SELECT id, username, created_at, disabled_at, is_admin
                    FROM users WHERE id = ?
                    """,
                    (user_id,),
                ).fetchone()
                if account is None:
                    self.send_json(404, {"error": "That account was not found."})
                    return
                if account["is_admin"]:
                    self.send_json(409, {
                        "error": "Administrator accounts cannot be disabled here."
                    })
                    return
                disabled_at = None if enabled else (
                    datetime.now(timezone.utc)
                    .isoformat(timespec="seconds")
                    .replace("+00:00", "Z")
                )
                connection.execute(
                    "UPDATE users SET disabled_at = ? WHERE id = ?",
                    (disabled_at, user_id),
                )
        except sqlite3.Error as error:
            print(f"Unable to update local account access: {error}", flush=True)
            self.send_json(500, {"error": "Unable to update this account."})
            return
        if not enabled:
            revoke_user_sessions(user_id)
        self.send_json(200, {
            "user": {
                "id": account["id"],
                "username": account["username"],
                "created_at": account["created_at"],
                "disabled_at": disabled_at,
                "is_admin": False,
            }
        })

    def serve_index(self):
        try:
            body = (APP_DIR / "index.html").read_bytes()
        except OSError as error:
            print(f"Unable to read index.html: {error}", flush=True)
            self.send_json(500, {"error": "Unable to load the app page."})
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def serve_training(self):
        try:
            body = (APP_DIR / "training.html").read_bytes()
        except OSError as error:
            print(f"Unable to read training.html: {error}", flush=True)
            self.send_json(500, {"error": "Unable to load the training page."})
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def serve_reports(self):
        try:
            body = (APP_DIR / "reports.html").read_bytes()
        except OSError as error:
            print(f"Unable to read reports.html: {error}", flush=True)
            self.send_json(500, {"error": "Unable to load the reports page."})
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def serve_admin(self):
        try:
            body = (APP_DIR / "admin.html").read_bytes()
        except OSError as error:
            print(f"Unable to read admin.html: {error}", flush=True)
            self.send_json(500, {"error": "Unable to load the account administration page."})
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def serve_asset(self, request_path):
        filename, content_type = STATIC_ASSETS[request_path]
        try:
            body = (APP_DIR / filename).read_bytes()
        except OSError as error:
            print(f"Unable to read {filename}: {error}", flush=True)
            self.send_json(500, {"error": "Unable to load an app asset."})
            return
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        if filename == "service-worker.js":
            self.send_header("Service-Worker-Allowed", "/")
        self.end_headers()
        self.wfile.write(body)

    def get_state(self):
        try:
            with database_connection() as connection:
                rows = connection.execute(
                    """
                    SELECT id, dog, behavior, timestamp FROM events
                    WHERE user_id = ? ORDER BY timestamp DESC, id DESC
                    """,
                    (self.user_id,),
                ).fetchall()
                names = account_names(connection, self.user_id)
        except sqlite3.Error as error:
            print(f"Unable to read tracker database: {error}", flush=True)
            self.send_json(500, {"error": "Unable to read saved tracker data."})
            return

        payload = {
            "events": [dict(row) for row in rows],
            "names": names,
        }
        self.send_json(200, payload)

    def get_training(self):
        try:
            with database_connection() as connection:
                rows = connection.execute(
                    """
                    SELECT id, dog, activity, success, duration_minutes, notes, timestamp
                    FROM training_sessions
                    WHERE user_id = ?
                    ORDER BY timestamp DESC, id DESC
                    """,
                    (self.user_id,),
                ).fetchall()
                names = account_names(connection, self.user_id)
        except sqlite3.Error as error:
            print(f"Unable to read training sessions: {error}", flush=True)
            self.send_json(500, {"error": "Unable to read saved training sessions."})
            return
        self.send_json(200, {
            "sessions": [dict(row) for row in rows],
            "names": names,
        })

    def export_backup(self):
        try:
            with database_connection() as connection:
                events = connection.execute(
                    """
                    SELECT id, dog, behavior, timestamp FROM events
                    WHERE user_id = ? ORDER BY id
                    """,
                    (self.user_id,),
                ).fetchall()
                sessions = connection.execute(
                    """
                    SELECT id, dog, activity, success, duration_minutes, notes, timestamp
                    FROM training_sessions WHERE user_id = ?
                    ORDER BY id
                    """,
                    (self.user_id,),
                ).fetchall()
                names = account_names(connection, self.user_id)
        except sqlite3.Error as error:
            print(f"Unable to export tracker backup: {error}", flush=True)
            self.send_json(500, {"error": "Unable to export the data backup."})
            return

        payload = {
            "version": 1,
            "exported_at": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
            "names": names,
            "events": [dict(row) for row in events],
            "training_sessions": [dict(row) for row in sessions],
        }
        body = json.dumps(payload, indent=2).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Disposition", 'attachment; filename="dog-relationship-backup.json"')
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def export_training_log(self):
        try:
            with database_connection() as connection:
                rows = connection.execute(
                    """
                    SELECT training_sessions.dog, training_sessions.activity,
                           training_sessions.success, training_sessions.duration_minutes,
                           training_sessions.notes, training_sessions.timestamp
                    FROM training_sessions WHERE training_sessions.user_id = ?
                    ORDER BY training_sessions.timestamp ASC, training_sessions.id ASC
                    """,
                    (self.user_id,),
                ).fetchall()
                names = account_names(connection, self.user_id)
        except sqlite3.Error as error:
            print(f"Unable to export training sessions: {error}", flush=True)
            self.send_json(500, {"error": "Unable to export the training log."})
            return

        success_labels = {
            "great": "Great",
            "good": "Good",
            "practicing": "Practicing",
            "difficult": "Needs more practice",
        }
        lines = [
            "Dog Training Log",
            "================",
            f"Sessions: {len(rows)}",
            "",
        ]
        if not rows:
            lines.append("No training sessions have been logged yet.")
        for index, row in enumerate(rows):
            dog_label = (
                f"{names['A']} and {names['B']}"
                if row["dog"] == "both"
                else names["A"] if row["dog"] == "A" else names["B"]
            )
            timestamp = datetime.fromisoformat(
                row["timestamp"].replace("Z", "+00:00")
            ).astimezone().strftime("%Y-%m-%d %I:%M %p %Z")
            lines.extend((
                f"Session {index + 1}",
                f"Date and time: {timestamp}",
                f"Dog(s): {dog_label}",
                f"Activity: {row['activity']}",
                f"Outcome: {success_labels[row['success']]}",
                f"Duration: {row['duration_minutes']} minutes",
                f"Notes: {row['notes'] or 'None'}",
                "",
                "------------------------------",
                "",
            ))

        body = ("\n".join(lines).rstrip() + "\n").encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Disposition", 'attachment; filename="dog-training-log.txt"')
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def export_daily_training_report(self, query):
        try:
            report_date, start, end = parse_report_range(query)
        except ValueError as error:
            self.send_json(400, {"error": str(error)})
            return

        try:
            with database_connection() as connection:
                rows = connection.execute(
                    """
                    SELECT training_sessions.dog, training_sessions.activity,
                           training_sessions.success, training_sessions.duration_minutes,
                           training_sessions.notes, training_sessions.timestamp
                    FROM training_sessions
                    WHERE training_sessions.user_id = ?
                      AND training_sessions.timestamp >= ?
                      AND training_sessions.timestamp < ?
                    ORDER BY training_sessions.timestamp ASC, training_sessions.id ASC
                    """,
                    (
                        self.user_id,
                        start.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
                        end.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
                    ),
                ).fetchall()
                names = account_names(connection, self.user_id)
        except sqlite3.Error as error:
            print(f"Unable to export daily training report: {error}", flush=True)
            self.send_json(500, {"error": "Unable to create the daily training report."})
            return

        success_labels = {
            "great": "Great",
            "good": "Good",
            "practicing": "Practicing",
            "difficult": "Needs more practice",
        }
        total_minutes = sum(row["duration_minutes"] for row in rows)
        stars_earned = min(len(rows), 5)
        lines = [
            f"Daily Dog Training Report — {report_date.isoformat()}",
            "=" * 48,
            f"Sessions: {len(rows)}",
            f"Daily training stars: {stars_earned}/5 ({stars_earned * 20}%)",
            f"Total training time: {total_minutes} minutes",
            "",
        ]
        if not rows:
            lines.append("No training sessions were logged for this date.")
        for index, row in enumerate(rows):
            dog_label = (
                f"{names['A']} and {names['B']}"
                if row["dog"] == "both"
                else names["A"] if row["dog"] == "A" else names["B"]
            )
            timestamp = datetime.fromisoformat(
                row["timestamp"].replace("Z", "+00:00")
            ).astimezone().strftime("%Y-%m-%d %I:%M %p %Z")
            lines.extend((
                f"Session {index + 1}: {timestamp}",
                f"Dog(s): {dog_label}",
                f"Activity: {row['activity']}",
                f"Outcome: {success_labels[row['success']]}",
                f"Duration: {row['duration_minutes']} minutes",
                f"Notes: {row['notes'] or 'None'}",
                "",
                "------------------------------",
                "",
            ))

        body = ("\n".join(lines).rstrip() + "\n").encode("utf-8")
        filename = f"dog-training-{report_date.isoformat()}.txt"
        self.send_response(200)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def create_event(self):
        try:
            payload = self.read_json()
        except ValueError as error:
            self.send_json(400, {"error": str(error)})
            return
        if not isinstance(payload, dict) or payload.get("dog") not in ("A", "B") or \
                payload.get("behavior") not in ("friendly", "aggressive"):
            self.send_json(400, {"error": "Choose a valid dog and behavior."})
            return

        timestamp = datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
        try:
            with database_connection() as connection:
                cursor = connection.execute(
                    """
                    INSERT INTO events (user_id, dog, behavior, timestamp)
                    VALUES (?, ?, ?, ?)
                    """,
                    (self.user_id, payload["dog"], payload["behavior"], timestamp),
                )
                event_id = cursor.lastrowid
        except sqlite3.Error as error:
            print(f"Unable to save tracker event: {error}", flush=True)
            self.send_json(500, {"error": "Unable to save this interaction."})
            return
        self.send_json(201, {
            "id": event_id,
            "dog": payload["dog"],
            "behavior": payload["behavior"],
            "timestamp": timestamp,
        })

    def update_names(self):
        try:
            payload = self.read_json()
        except ValueError as error:
            self.send_json(400, {"error": str(error)})
            return
        if not isinstance(payload, dict):
            self.send_json(400, {"error": "Provide a name for each dog."})
            return

        names = {
            "A": payload.get("A", "").strip() if isinstance(payload.get("A"), str) else "",
            "B": payload.get("B", "").strip() if isinstance(payload.get("B"), str) else "",
        }
        if not names["A"] or not names["B"] or any(len(name) > 40 for name in names.values()):
            self.send_json(400, {"error": "Enter a name of 1 to 40 characters for each dog."})
            return

        try:
            with database_connection() as connection:
                connection.executemany(
                    """
                    INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?)
                    ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value
                    """,
                    (
                        (self.user_id, "dog_a_name", names["A"]),
                        (self.user_id, "dog_b_name", names["B"]),
                    ),
                )
        except sqlite3.Error as error:
            print(f"Unable to save dog names: {error}", flush=True)
            self.send_json(500, {"error": "Unable to save dog names."})
            return
        self.send_json(200, {"names": names})

    def create_training(self):
        try:
            payload = self.read_json()
        except ValueError as error:
            self.send_json(400, {"error": str(error)})
            return

        if not isinstance(payload, dict):
            self.send_json(400, {"error": "Provide the training session details."})
            return

        dog = payload.get("dog")
        activity = payload.get("activity")
        success = payload.get("success")
        duration = payload.get("duration_minutes")
        notes = payload.get("notes", "")
        if dog not in ("A", "B", "both"):
            self.send_json(400, {"error": "Choose Dog A, Dog B, or both dogs."})
            return
        if not isinstance(activity, str) or not 1 <= len(activity.strip()) <= 80:
            self.send_json(400, {"error": "Enter a training activity of 1 to 80 characters."})
            return
        if success not in ("great", "good", "practicing", "difficult"):
            self.send_json(400, {"error": "Choose a valid training outcome."})
            return
        if isinstance(duration, bool) or not isinstance(duration, int) or not 1 <= duration <= 600:
            self.send_json(400, {"error": "Duration must be between 1 and 600 minutes."})
            return
        if not isinstance(notes, str) or len(notes) > 1000:
            self.send_json(400, {"error": "Notes must be 1000 characters or fewer."})
            return

        timestamp = datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
        try:
            with database_connection() as connection:
                cursor = connection.execute(
                    """
                    INSERT INTO training_sessions
                        (user_id, dog, activity, success, duration_minutes, notes, timestamp)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        self.user_id, dog, activity.strip(), success, duration,
                        notes.strip(), timestamp
                    ),
                )
                session_id = cursor.lastrowid
        except sqlite3.Error as error:
            print(f"Unable to save training session: {error}", flush=True)
            self.send_json(500, {"error": "Unable to save this training session."})
            return
        self.send_json(201, {
            "id": session_id,
            "dog": dog,
            "activity": activity.strip(),
            "success": success,
            "duration_minutes": duration,
            "notes": notes.strip(),
            "timestamp": timestamp,
        })

    def delete_event(self, event_id):
        try:
            with database_connection() as connection:
                cursor = connection.execute(
                    "DELETE FROM events WHERE id = ? AND user_id = ?",
                    (event_id, self.user_id),
                )
        except sqlite3.Error as error:
            print(f"Unable to remove tracker event: {error}", flush=True)
            self.send_json(500, {"error": "Unable to remove this interaction."})
            return
        if cursor.rowcount == 0:
            self.send_json(404, {"error": "That interaction no longer exists."})
            return
        self.send_json(200, {"deleted": event_id})

    def delete_training(self, session_id):
        try:
            with database_connection() as connection:
                cursor = connection.execute(
                    "DELETE FROM training_sessions WHERE id = ? AND user_id = ?",
                    (session_id, self.user_id),
                )
        except sqlite3.Error as error:
            print(f"Unable to remove training session: {error}", flush=True)
            self.send_json(500, {"error": "Unable to remove this training session."})
            return
        if cursor.rowcount == 0:
            self.send_json(404, {"error": "That training session no longer exists."})
            return
        self.send_json(200, {"deleted": session_id})

    def export_relationship_report(self, query):
        try:
            report_date, start, end = parse_report_range(query)
        except ValueError as error:
            self.send_json(400, {"error": str(error)})
            return

        try:
            with database_connection() as connection:
                rows = connection.execute(
                    """
                    SELECT dog, behavior, timestamp FROM events
                    WHERE user_id = ? AND timestamp >= ? AND timestamp < ?
                    ORDER BY events.timestamp ASC, events.id ASC
                    """,
                    (self.user_id,
                     start.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
                     end.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")),
                ).fetchall()
                names = account_names(connection, self.user_id)
        except sqlite3.Error as error:
            print(f"Unable to export tracker events: {error}", flush=True)
            self.send_json(500, {"error": "Unable to create the daily report."})
            return

        friendly_count = sum(row["behavior"] == "friendly" for row in rows)
        aggressive_count = len(rows) - friendly_count
        lines = [
            f"Dog Relationship Report — {report_date.isoformat()}",
            "=" * 46,
            f"Interactions: {len(rows)}",
            f"Friendly moments: {friendly_count}",
            f"Aggressive moments: {aggressive_count}",
            "",
        ]
        if not rows:
            lines.append("No interactions were logged for this date.")
        for index, row in enumerate(rows):
            other_key = "B" if row["dog"] == "A" else "A"
            timestamp = datetime.fromisoformat(
                row["timestamp"].replace("Z", "+00:00")
            ).astimezone().strftime("%Y-%m-%d %I:%M %p %Z")
            lines.extend((
                f"{index + 1}. {timestamp}",
                f"   {names[row['dog']]} was {row['behavior']} toward {names[other_key]}",
                "",
            ))
        body = ("\n".join(lines).rstrip() + "\n").encode("utf-8")
        filename = f"dog-relationship-{report_date.isoformat()}.txt"
        self.send_response(200)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)


def create_admin_account():
    initialize_database()
    username = input("Administrator username: ").strip().lower()
    if not re.fullmatch(r"[a-z0-9_.-]{3,32}", username):
        raise SystemExit(
            "Use a username of 3 to 32 letters, numbers, dots, underscores, or hyphens."
        )
    password = getpass.getpass("Administrator password (8-128 characters): ")
    if not 8 <= len(password) <= 128:
        raise SystemExit("Use a password of 8 to 128 characters.")
    confirmation = getpass.getpass("Confirm administrator password: ")
    if password != confirmation:
        raise SystemExit("Passwords do not match.")

    salt = secrets.token_bytes(16)
    password_hash = hashlib.pbkdf2_hmac(
        "sha256", password.encode("utf-8"), salt, PASSWORD_HASH_ITERATIONS
    )
    try:
        with database_connection() as connection:
            connection.execute(
                """
                INSERT INTO users (
                    username, password_salt, password_hash, created_at, is_admin
                )
                VALUES (?, ?, ?, ?, 1)
                """,
                (
                    username,
                    salt,
                    password_hash,
                    datetime.now(timezone.utc).isoformat(timespec="seconds")
                    .replace("+00:00", "Z"),
                ),
            )
    except sqlite3.IntegrityError as error:
        raise SystemExit("That username is already registered.") from error
    except sqlite3.Error as error:
        raise SystemExit(f"Unable to create the administrator account: {error}") from error
    print(f"Administrator account '{username}' created.")


def main():
    initialize_database()
    host = "0.0.0.0" if LAN_ACCESS_ENABLED else "127.0.0.1"
    server = ThreadingHTTPServer((host, 8765), TrackerHandler)
    if LAN_ACCESS_ENABLED:
        address = "127.0.0.1"
        probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            probe.connect(("192.0.2.1", 1))
            address = probe.getsockname()[0]
        except OSError:
            pass
        finally:
            probe.close()
        print(f"Dog Relationship Tracker is running at http://{address}:8765", flush=True)
        print("LAN login username: dog", flush=True)
        print(f"LAN access PIN: {ACCESS_PIN}", flush=True)
        print("Only share this PIN with devices you trust on your home Wi-Fi.", flush=True)
    else:
        print("Dog Relationship Tracker is running at http://127.0.0.1:8765", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping Dog Relationship Tracker.", flush=True)
    finally:
        server.server_close()


if __name__ == "__main__":
    if sys.argv[1:] == ["--create-admin"]:
        create_admin_account()
    elif sys.argv[1:]:
        raise SystemExit("Usage: python server.py [--create-admin]")
    else:
        main()
