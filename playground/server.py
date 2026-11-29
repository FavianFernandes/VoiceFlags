"""
server.py — VoiceFlags Playground HTTP Server & Flagsmith Evaluation Proxy
==========================================================================
Serves index.html and polls the self-hosted Flagsmith Environment Evaluation API
(GET /api/v1/flags/ using X-Environment-Key) on behalf of the browser.

Run Development (port 4000) and Production (port 4001) side by side:
    python server.py --env development --port 4000
    python server.py --env production --port 4001
"""

from __future__ import annotations

import argparse
import json
import os
import urllib.error
import urllib.request
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import urlparse

DIRECTORY = os.path.dirname(os.path.abspath(__file__))
LOCAL_ENV_PATH = os.path.join(DIRECTORY, ".env")
INDEX_FILE_PATH = os.path.join(DIRECTORY, "index.html")

HOST = "127.0.0.1"
REQUEST_TIMEOUT_SECONDS = 3.0

TRACKED_FLAG_NAMES = (
    "dark_mode",
    "announcement_banner",
    "analytics_panel",
    "chat_widget",
    "accent_color",
)


def load_local_env(env_path: str) -> None:
    """Load key=value pairs from .env without requiring external dependencies."""
    try:
        from dotenv import load_dotenv  # type: ignore

        if os.path.isfile(env_path):
            load_dotenv(env_path)
            return
    except ImportError:
        pass

    if not os.path.isfile(env_path):
        return

    with open(env_path, "r", encoding="utf-8") as handle:
        for raw_line in handle:
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            key = key.strip()
            value = value.strip().strip('"').strip("'")
            if key and key not in os.environ:
                os.environ[key] = value


def is_configured_key(value: str) -> bool:
    cleaned = value.strip()
    return bool(cleaned) and not cleaned.startswith("your_")


def sanitize_error(message: str, secrets: tuple[str, ...]) -> str:
    safe = (message or "Unexpected error contacting Flagsmith.").strip()
    for secret in secrets:
        if secret and secret in safe:
            safe = safe.replace(secret, "[REDACTED]")
    if len(safe) > 240:
        safe = safe[:237] + "..."
    return safe


def fetch_environment_flags(api_url: str, env_key: str) -> tuple[dict[str, dict[str, Any]], list[dict[str, Any]]]:
    """
    Retrieve feature flag states from Flagsmith's Environment Evaluation API:
        GET {FLAGSMITH_API_URL}/flags/
        Header: X-Environment-Key: <environment_key>
    """
    endpoint = f"{api_url.rstrip('/')}/flags/"
    req = urllib.request.Request(
        endpoint,
        method="GET",
        headers={
            "X-Environment-Key": env_key,
            "Accept": "application/json",
        },
    )

    with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT_SECONDS) as resp:
        raw_body = resp.read().decode("utf-8")
        data = json.loads(raw_body)

    if not isinstance(data, list):
        raise ValueError("Unexpected response format from Flagsmith /flags/ endpoint.")

    discovered: dict[str, dict[str, Any]] = {}
    for item in data:
        if not isinstance(item, dict):
            continue
        feature_obj = item.get("feature")
        if isinstance(feature_obj, dict):
            name = str(feature_obj.get("name", "")).strip()
        else:
            name = ""
        if not name:
            continue

        discovered[name] = {
            "enabled": bool(item.get("enabled", False)),
            "value": item.get("feature_state_value"),
            "exists": True,
        }

    tracked: dict[str, dict[str, Any]] = {}
    for flag_name in TRACKED_FLAG_NAMES:
        tracked[flag_name] = discovered.get(
            flag_name,
            {"enabled": False, "value": None, "exists": False},
        )

    other_flags = [
        {
            "name": name,
            "enabled": info["enabled"],
            "value": info["value"],
        }
        for name, info in sorted(discovered.items())
        if name not in TRACKED_FLAG_NAMES
    ]

    return tracked, other_flags


class PlaygroundConfig:
    def __init__(self, environment_label: str, port: int, api_url: str, env_key: str) -> None:
        self.environment_label = environment_label
        self.port = port
        self.api_url = api_url.rstrip("/")
        self.env_key = env_key.strip()


def make_handler(config: PlaygroundConfig):
    class PlaygroundHandler(BaseHTTPRequestHandler):
        def finish(self) -> None:
            try:
                super().finish()
            except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError, OSError):
                pass

        def _send_bytes(self, status_code: int, content_type: str, body: bytes, send_body: bool = True) -> None:
            try:
                self.send_response(status_code)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                if send_body:
                    self.wfile.write(body)
            except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError, OSError):
                pass

        def _send_json(self, status_code: int, payload: dict[str, Any]) -> None:
            encoded = json.dumps(payload).encode("utf-8")
            self._send_bytes(status_code, "application/json; charset=utf-8", encoded, send_body=True)

        def _serve_index(self, send_body: bool = True) -> None:
            if not os.path.isfile(INDEX_FILE_PATH):
                self.send_error(404, "Not Found")
                return
            with open(INDEX_FILE_PATH, "rb") as handle:
                content = handle.read()
            self._send_bytes(200, "text/html; charset=utf-8", content, send_body=send_body)

        def do_HEAD(self) -> None:
            path = urlparse(self.path).path
            if path in ("/", "/index.html"):
                self._serve_index(send_body=False)
                return
            if path in ("/api/flags", "/api/health"):
                self.send_error(405, "Method Not Allowed")
                return
            self.send_error(404, "Not Found")

        def do_GET(self) -> None:
            path = urlparse(self.path).path

            if path in ("/", "/index.html"):
                self._serve_index(send_body=True)
                return

            if path == "/api/health":
                self._send_json(
                    200,
                    {
                        "status": "ok",
                        "environment": config.environment_label,
                        "port": config.port,
                        "environment_key_configured": is_configured_key(config.env_key),
                    },
                )
                return

            if path == "/api/flags":
                self._handle_flags()
                return

            self.send_error(404, "Not Found")

        def _handle_flags(self) -> None:
            timestamp = datetime.now(timezone.utc).isoformat()

            if not is_configured_key(config.env_key):
                env_var_name = (
                    "FLAGSMITH_PROD_ENVIRONMENT_KEY"
                    if config.environment_label.lower() == "production"
                    else "FLAGSMITH_DEV_ENVIRONMENT_KEY"
                )
                self._send_json(
                    503,
                    {
                        "connected": False,
                        "environment": config.environment_label,
                        "port": config.port,
                        "fetched_at": timestamp,
                        "flags": {},
                        "other_flags": [],
                        "error": f"{env_var_name} is missing or still a placeholder in .env.",
                    },
                )
                return

            try:
                tracked, other_flags = fetch_environment_flags(config.api_url, config.env_key)
                self._send_json(
                    200,
                    {
                        "connected": True,
                        "environment": config.environment_label,
                        "port": config.port,
                        "fetched_at": timestamp,
                        "flags": tracked,
                        "other_flags": other_flags,
                        "error": None,
                    },
                )
            except urllib.error.HTTPError as exc:
                detail = ""
                try:
                    detail = exc.read().decode("utf-8", errors="ignore").strip()
                except Exception:
                    pass
                msg = f"Flagsmith returned HTTP {exc.code}" + (f": {detail}" if detail else "")
                self._send_json(
                    502,
                    {
                        "connected": False,
                        "environment": config.environment_label,
                        "port": config.port,
                        "fetched_at": timestamp,
                        "flags": {},
                        "other_flags": [],
                        "error": sanitize_error(msg, (config.env_key,)),
                    },
                )
            except urllib.error.URLError as exc:
                msg = f"Cannot reach Flagsmith at {config.api_url}: {exc.reason}"
                self._send_json(
                    503,
                    {
                        "connected": False,
                        "environment": config.environment_label,
                        "port": config.port,
                        "fetched_at": timestamp,
                        "flags": {},
                        "other_flags": [],
                        "error": sanitize_error(msg, (config.env_key,)),
                    },
                )
            except Exception as exc:
                self._send_json(
                    500,
                    {
                        "connected": False,
                        "environment": config.environment_label,
                        "port": config.port,
                        "fetched_at": timestamp,
                        "flags": {},
                        "other_flags": [],
                        "error": sanitize_error(str(exc), (config.env_key,)),
                    },
                )

    return PlaygroundHandler


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Run the VoiceFlags Playground server for Development or Production."
    )
    parser.add_argument(
        "--env",
        choices=("development", "production"),
        default=None,
        help="Flagsmith environment to connect to (development or production).",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=None,
        help="HTTP port to bind (defaults to 4000 for development, 4001 for production).",
    )
    return parser.parse_args()


def main() -> None:
    load_local_env(LOCAL_ENV_PATH)
    args = parse_args()

    env_choice = (args.env or os.environ.get("PLAYGROUND_ENV", "")).strip().lower()
    port_from_env = os.environ.get("PORT", "").strip()

    if not env_choice:
        if args.port == 4001 or (args.port is None and port_from_env == "4001"):
            env_choice = "production"
        else:
            env_choice = "development"

    if args.port is not None:
        port = args.port
    elif port_from_env.isdigit():
        port = int(port_from_env)
    else:
        port = 4001 if env_choice == "production" else 4000

    api_url = os.environ.get("FLAGSMITH_API_URL", "http://localhost:8000/api/v1/").strip()

    if env_choice == "production":
        env_label = "Production"
        env_key = os.environ.get("FLAGSMITH_PROD_ENVIRONMENT_KEY", "")
    else:
        env_label = "Development"
        env_key = os.environ.get("FLAGSMITH_DEV_ENVIRONMENT_KEY", "")

    config = PlaygroundConfig(
        environment_label=env_label,
        port=port,
        api_url=api_url,
        env_key=env_key,
    )

    print("====================================================")
    print(f" VoiceFlags Playground — {env_label} Instance")
    print(f" Dashboard UI:   http://{HOST}:{port}")
    print(f" Flags Endpoint: http://{HOST}:{port}/api/flags")
    print(f" Flagsmith API:  {config.api_url}/flags/")
    print(f" Env Key Set:    {'Yes' if is_configured_key(config.env_key) else 'No (check .env)'}")
    print("====================================================")

    httpd = ThreadingHTTPServer((HOST, port), make_handler(config))
    httpd.daemon_threads = True
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down VoiceFlags Playground server.")
        httpd.server_close()


if __name__ == "__main__":
    main()