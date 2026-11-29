"""
server.py - VoiceFlags Multi-Threaded HTTP Server & LiveKit Token Generator
==========================================================================

Serves the VoiceFlags frontend (index.html) and embeddable widget (widget.js),
generates short-lived LiveKit room join tokens at GET /api/token, and exposes
read-only health/connectivity endpoints at /api/status and /api/flagsmith/status.

Note: Designed for a trusted local developer prototype. Host, Origin, and
custom-header checks reduce accidental cross-origin misuse during local
embedding, but do not replace production authentication.
"""

import base64
import hashlib
import hmac
import json
import os
import re
import time
import uuid

from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

from dotenv import load_dotenv
from flagsmith_client import FlagsmithAPIError, FlagsmithClient


DIRECTORY = os.path.dirname(os.path.abspath(__file__))
LOCAL_ENV_PATH = os.path.join(DIRECTORY, ".env")
INDEX_FILE_PATH = os.path.join(DIRECTORY, "index.html")
WIDGET_FILE_PATH = os.path.join(DIRECTORY, "widget.js")

if os.path.exists(LOCAL_ENV_PATH):
    load_dotenv(LOCAL_ENV_PATH)

HOST = "127.0.0.1"
PORT = int(os.environ.get("PORT", 3000))

try:
    _RAW_TTL = int(os.environ.get("LIVEKIT_TOKEN_TTL_SECONDS", 600))
except ValueError:
    _RAW_TTL = 600
LIVEKIT_TOKEN_TTL_SECONDS = max(60, min(_RAW_TTL, 3600))

TOKEN_REQUEST_HEADER = "X-VoiceFlags-Request"
TOKEN_REQUEST_VALUE = "1"

# Serve ONLY explicitly permitted static files (never .env, .py, backups, or dirs).
ALLOWED_STATIC_FILES = {
    "/": (INDEX_FILE_PATH, "text/html; charset=utf-8", True),
    "/index.html": (INDEX_FILE_PATH, "text/html; charset=utf-8", True),
    "/widget.js": (WIDGET_FILE_PATH, "application/javascript; charset=utf-8", False),
}

_LOCAL_HOSTNAMES = {"localhost", "127.0.0.1", "::1"}
_ORIGIN_RE = re.compile(
    r"^https?://(?:\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+)(?::\d{1,5})?$"
)


def _is_configured_value(value: str) -> bool:
    """Check whether an environment variable is configured."""
    cleaned = value.strip()
    return (
        bool(cleaned)
        and not cleaned.startswith("your_")
        and "your-livekit-host" not in cleaned
    )


def _normalize_trusted_local_origin(raw: str) -> str | None:
    """
    Validate and normalize an explicit local origin (scheme://host[:port]).
    Rejects wildcards, paths/queries, credentials, and non-local hosts.
    """
    cleaned = (raw or "").strip().rstrip("/")
    if not cleaned or "*" in cleaned:
        return None
    if not _ORIGIN_RE.match(cleaned):
        return None

    parsed = urlparse(cleaned)
    if parsed.scheme not in ("http", "https"):
        return None
    if parsed.path or parsed.query or parsed.fragment or parsed.username or parsed.password:
        return None

    hostname = (parsed.hostname or "").lower()
    if hostname not in _LOCAL_HOSTNAMES:
        return None

    try:
        port = parsed.port
    except ValueError:
        return None
    if port is not None and not (1 <= port <= 65535):
        return None

    host_part = f"[{hostname}]" if ":" in hostname else hostname
    port_part = f":{port}" if port is not None else ""
    return f"{parsed.scheme}://{host_part}{port_part}"


def _get_frame_ancestors_allowlist() -> list[str]:
    """
    Build the Content-Security-Policy frame-ancestors allowlist.
    Allows 'self' and http://localhost:5000 (plus http://127.0.0.1:5000) by default,
    and appends any valid trusted local origins from VOICEFLAGS_ALLOWED_ORIGINS.
    """
    allowlist = ["'self'", "http://localhost:5000", "http://127.0.0.1:5000"]
    seen = set(allowlist)

    raw_extra = os.environ.get("VOICEFLAGS_ALLOWED_ORIGINS", "")
    for item in raw_extra.split(","):
        normalized = _normalize_trusted_local_origin(item)
        if normalized and normalized not in seen:
            seen.add(normalized)
            allowlist.append(normalized)

    return allowlist


def _get_allowed_server_hosts() -> set[str]:
    """Permitted Host header values for this localhost-bound server."""
    allowed = {
        f"localhost:{PORT}",
        f"127.0.0.1:{PORT}",
        f"[::1]:{PORT}",
    }
    if PORT == 80:
        allowed.update({"localhost", "127.0.0.1", "[::1]"})
    return allowed


def _get_same_server_origins() -> set[str]:
    """Same-origin values permitted when the VoiceFlags HUD calls GET /api/token."""
    return {
        f"http://localhost:{PORT}",
        f"http://127.0.0.1:{PORT}",
        f"http://[::1]:{PORT}",
    }


def _sanitize_error_message(exc: Exception) -> str:
    """Remove configured API secrets from error messages."""
    message = str(exc).strip() or "Unexpected server error."

    for env_key in (
        "FLAGSMITH_API_TOKEN",
        "LIVEKIT_API_SECRET",
        "LIVEKIT_API_KEY",
    ):
        secret = os.environ.get(env_key, "").strip()
        if secret and secret in message:
            message = message.replace(secret, "[REDACTED]")

    if len(message) > 280:
        message = message[:277] + "..."

    return message


def generate_livekit_token(
    api_key: str,
    api_secret: str,
    room_name: str,
    identity: str,
    name: str = "VoiceFlags User",
    ttl_seconds: int = LIVEKIT_TOKEN_TTL_SECONDS,
) -> str:
    """Generate a short-lived LiveKit JWT room join token."""
    header = {
        "alg": "HS256",
        "typ": "JWT",
    }

    now = int(time.time())

    payload = {
        "exp": now + ttl_seconds,
        "iss": api_key,
        "nbf": now - 10,
        "sub": identity,
        "name": name,
        "video": {
            "room": room_name,
            "roomJoin": True,
            "canPublish": True,
            "canSubscribe": True,
            "canPublishData": True,
        },
    }

    def b64url(data: bytes) -> str:
        return (
            base64.urlsafe_b64encode(data)
            .decode("utf-8")
            .rstrip("=")
        )

    h_bytes = b64url(
        json.dumps(header, separators=(",", ":")).encode("utf-8")
    )
    p_bytes = b64url(
        json.dumps(payload, separators=(",", ":")).encode("utf-8")
    )

    signing_input = f"{h_bytes}.{p_bytes}".encode("utf-8")

    signature = hmac.new(
        api_secret.encode("utf-8"),
        signing_input,
        hashlib.sha256,
    ).digest()

    sig_b64 = b64url(signature)
    return f"{h_bytes}.{p_bytes}.{sig_b64}"


class VoiceFlagsHandler(SimpleHTTPRequestHandler):

    def __init__(self, *args, **kwargs):
        super().__init__(
            *args,
            directory=DIRECTORY,
            **kwargs,
        )

    def list_directory(self, path):
        """Explicitly disable directory listings."""
        self.send_error(404, "Not Found")
        return None

    def finish(self):
        try:
            super().finish()
        except (
            ConnectionResetError,
            ConnectionAbortedError,
            BrokenPipeError,
            OSError,
        ):
            pass

    def copyfile(self, source, outputfile):
        try:
            super().copyfile(source, outputfile)
        except (
            ConnectionResetError,
            ConnectionAbortedError,
            BrokenPipeError,
            OSError,
        ):
            pass

    def _validate_host_header(self) -> bool:
        raw_host = (self.headers.get("Host") or "").strip().lower()
        return raw_host in _get_allowed_server_hosts()

    def _validate_token_request(self) -> tuple[bool, str]:
        """
        Protect GET /api/token against unexpected Host headers, cross-origin calls,
        and plain browser navigations by requiring the custom X-VoiceFlags-Request: 1
        header and rejecting cross-origin/cross-site requests.
        """
        if not self._validate_host_header():
            return False, "Forbidden Host header."

        header_val = (self.headers.get(TOKEN_REQUEST_HEADER) or "").strip()
        if header_val != TOKEN_REQUEST_VALUE:
            return (
                False,
                f"Missing or invalid {TOKEN_REQUEST_HEADER} header.",
            )

        origin = (self.headers.get("Origin") or "").strip()
        if origin:
            normalized_origin = _normalize_trusted_local_origin(origin)
            if normalized_origin not in _get_same_server_origins():
                return False, "Cross-origin token requests are not permitted."

        sec_fetch_site = (self.headers.get("Sec-Fetch-Site") or "").strip().lower()
        if sec_fetch_site and sec_fetch_site not in ("same-origin", "none"):
            return False, "Cross-site token requests are not permitted."

        return True, ""

    def _send_json(
        self,
        status_code: int,
        payload: dict,
        send_body: bool = True,
    ) -> None:
        body = json.dumps(payload).encode("utf-8")

        try:
            self.send_response(status_code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()

            if send_body:
                self.wfile.write(body)
        except (
            ConnectionResetError,
            ConnectionAbortedError,
            BrokenPipeError,
            OSError,
        ):
            pass

    def _serve_permitted_static(
        self,
        route_path: str,
        send_body: bool = True,
    ) -> None:
        file_path, content_type, is_html = ALLOWED_STATIC_FILES[route_path]

        if not os.path.isfile(file_path):
            self.send_error(404, "Not Found")
            return

        try:
            with open(file_path, "rb") as file:
                content = file.read()

            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(content)))
            self.send_header("Cache-Control", "no-cache")
            self.send_header("X-Content-Type-Options", "nosniff")

            if is_html:
                ancestors = " ".join(_get_frame_ancestors_allowlist())
                self.send_header(
                    "Content-Security-Policy",
                    f"frame-ancestors {ancestors}",
                )

            self.end_headers()

            if send_body:
                self.wfile.write(content)
        except (
            ConnectionResetError,
            ConnectionAbortedError,
            BrokenPipeError,
            OSError,
        ):
            pass

    # ==========================================================
    # HTTP HEAD REQUESTS
    # ==========================================================

    def do_HEAD(self):
        if not self._validate_host_header():
            self.send_error(403, "Forbidden Host header")
            return

        parsed = urlparse(self.path)

        if parsed.path in ALLOWED_STATIC_FILES:
            self._serve_permitted_static(parsed.path, send_body=False)
            return

        if parsed.path in {
            "/api/token",
            "/api/status",
            "/api/flagsmith/status",
        }:
            self.send_error(405, "Method Not Allowed")
            return

        self.send_error(404, "Not Found")

    # ==========================================================
    # HTTP GET REQUESTS
    # ==========================================================

    def do_GET(self):
        if not self._validate_host_header():
            self._send_json(
                403,
                {"status": "error", "message": "Forbidden Host header."},
            )
            return

        parsed = urlparse(self.path)

        if parsed.path == "/api/token":
            self.handle_token()
            return

        if parsed.path == "/api/status":
            self.handle_status()
            return

        if parsed.path == "/api/flagsmith/status":
            self.handle_flagsmith_status()
            return

        if parsed.path in ALLOWED_STATIC_FILES:
            self._serve_permitted_static(parsed.path, send_body=True)
            return

        self.send_error(404, "Not Found")

    # ==========================================================
    # LIVEKIT TOKEN ENDPOINT (PROTECTED, SERVER-GENERATED)
    # ==========================================================

    def handle_token(self):
        allowed, reason = self._validate_token_request()
        if not allowed:
            self._send_json(
                403,
                {
                    "status": "error",
                    "configured": False,
                    "message": reason,
                },
            )
            return

        # Always generate unique room and participant identity server-side.
        room_name = f"voiceflags-room-{uuid.uuid4().hex[:12]}"
        identity = f"voiceflags-user-{uuid.uuid4().hex[:12]}"

        livekit_url = os.environ.get("LIVEKIT_URL", "").strip()
        api_key = os.environ.get("LIVEKIT_API_KEY", "").strip()
        api_secret = os.environ.get("LIVEKIT_API_SECRET", "").strip()

        configured = (
            _is_configured_value(livekit_url)
            and _is_configured_value(api_key)
            and _is_configured_value(api_secret)
        )

        if not configured:
            response = {
                "configured": False,
                "url": "",
                "token": "",
                "room": room_name,
                "message": (
                    "LiveKit credentials are not configured in .env. "
                    "Please set LIVEKIT_URL, LIVEKIT_API_KEY, "
                    "and LIVEKIT_API_SECRET."
                ),
            }
        else:
            token = generate_livekit_token(
                api_key,
                api_secret,
                room_name,
                identity,
                ttl_seconds=LIVEKIT_TOKEN_TTL_SECONDS,
            )
            response = {
                "configured": True,
                "url": livekit_url,
                "token": token,
                "room": room_name,
                "identity": identity,
                "ttl_seconds": LIVEKIT_TOKEN_TTL_SECONDS,
            }

        self._send_json(200, response)

    # ==========================================================
    # SERVER STATUS ENDPOINT
    # ==========================================================

    def handle_status(self):
        livekit_url = os.environ.get("LIVEKIT_URL", "").strip()

        livekit_configured = (
            _is_configured_value(livekit_url)
            and _is_configured_value(os.environ.get("LIVEKIT_API_KEY", ""))
            and _is_configured_value(os.environ.get("LIVEKIT_API_SECRET", ""))
        )

        flagsmith_configured = (
            _is_configured_value(os.environ.get("FLAGSMITH_API_URL", ""))
            and _is_configured_value(os.environ.get("FLAGSMITH_API_TOKEN", ""))
        )

        response = {
            "status": "ok",
            "service": "VoiceFlags",
            "livekit_configured": livekit_configured,
            "url": livekit_url if livekit_configured else "",
            "flagsmith_configured": flagsmith_configured,
            "agent_ready": None,
            "agent_status": "external_worker_unverified",
        }

        self._send_json(200, response)

    # ==========================================================
    # FLAGSMITH CONNECTIVITY ENDPOINT
    # ==========================================================

    def handle_flagsmith_status(self):
        try:
            with FlagsmithClient(timeout=5.0) as client:
                organisations = client.list_organisations()
                projects = client.list_projects()

                # Flagsmith requires a project ID when listing environments.
                # Retrieve environments separately for every available project.
                environments = []
                for project in projects:
                    project_environments = client.list_environments(
                        project=project["id"]
                    )
                    environments.extend(project_environments)

                safe_organisations = [
                    {
                        "id": org.get("id"),
                        "name": org.get("name"),
                    }
                    for org in organisations
                ]

                safe_projects = [
                    {
                        "id": project.get("id"),
                        "name": project.get("name"),
                        "organisation_id": project.get("organisation"),
                    }
                    for project in projects
                ]

                # Never expose environment API keys.
                safe_environments = [
                    {
                        "id": env.get("id"),
                        "name": env.get("name"),
                        "project_id": env.get("project"),
                    }
                    for env in environments
                ]

                response = {
                    "status": "ok",
                    "connected": True,
                    "api_url": client.base_url,
                    "organisations_count": len(safe_organisations),
                    "projects_count": len(safe_projects),
                    "environments_count": len(safe_environments),
                    "organisations": safe_organisations,
                    "projects": safe_projects,
                    "environments": safe_environments,
                }

                self._send_json(200, response)

        except Exception as exc:
            self._send_json(
                503,
                {
                    "status": "error",
                    "connected": False,
                    "message": _sanitize_error_message(exc),
                },
            )


# ==============================================================
# START SERVER
# ==============================================================

def main():
    ancestors = " ".join(_get_frame_ancestors_allowlist())
    print("==================================================")
    print(" VoiceFlags | Backend & Web Server")
    print(f" UI:               http://{HOST}:{PORT}")
    print(f" Widget Script:    http://{HOST}:{PORT}/widget.js")
    print(f" Token Endpoint:   http://{HOST}:{PORT}/api/token (TTL {LIVEKIT_TOKEN_TTL_SECONDS}s)")
    print(f" Server Status:    http://{HOST}:{PORT}/api/status")
    print(f" Flagsmith Status: http://{HOST}:{PORT}/api/flagsmith/status")
    print(f" Frame Ancestors:  {ancestors}")
    print("==================================================")

    httpd = ThreadingHTTPServer(
        (HOST, PORT),
        VoiceFlagsHandler,
    )
    httpd.daemon_threads = True

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down VoiceFlags server.")
        httpd.server_close()


if __name__ == "__main__":
    main()