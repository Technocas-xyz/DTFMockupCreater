"""OpenAI HTTP adapter. The only module that knows endpoints and parameters.

Retry rules exist to protect against paying twice:
  * RateLimited: HTTP 429 or a connection that never opened. Nothing was accepted,
    so the caller may retry the same request.
  * Rejected: other 4xx. The request is wrong; retrying cannot help.
  * Uncertain: the request may have been accepted (read timeout, 5xx, dropped
    connection after sending). It must never be retried automatically.
"""
from __future__ import annotations

import os
import re
import time

import httpx

from . import config

_KEY_PATTERN = re.compile(r"sk-[A-Za-z0-9_\-]{6,}")


def scrub(text: str) -> str:
    """Remove anything that looks like an API key before it is logged or stored."""
    text = _KEY_PATTERN.sub("sk-***", text or "")
    if config.OPENAI_API_KEY:
        text = text.replace(config.OPENAI_API_KEY, "***")
    return text[:2000]


class OpenAIError(Exception):
    def __init__(self, message: str, status: int | None = None):
        super().__init__(scrub(message))
        self.status = status


class RateLimited(OpenAIError):
    def __init__(self, message: str, retry_after: float | None = None):
        super().__init__(message, 429)
        self.retry_after = retry_after


class Rejected(OpenAIError):
    pass


class Uncertain(OpenAIError):
    pass


class OpenAIClient:
    def __init__(self, api_key: str | None = None, base_url: str | None = None):
        self.api_key = api_key or config.OPENAI_API_KEY
        if not self.api_key:
            raise OpenAIError("OPENAI_API_KEY is not set on the worker")
        self.base = (base_url or config.OPENAI_BASE_URL).rstrip("/")
        self.http = httpx.Client(
            headers={"Authorization": f"Bearer {self.api_key}"},
            timeout=httpx.Timeout(60.0, connect=15.0),
        )

    @staticmethod
    def _message(resp: httpx.Response) -> str:
        try:
            err = resp.json().get("error") or {}
            return f"HTTP {resp.status_code}: {err.get('message') or resp.text[:300]}"
        except ValueError:
            return f"HTTP {resp.status_code}: {resp.text[:300]}"

    def create_once(self, path: str, body: dict) -> dict:
        """POST that creates a billable object. Exactly one attempt, ever."""
        try:
            resp = self.http.post(f"{self.base}{path}", json=body)
        except (httpx.ConnectError, httpx.ConnectTimeout) as exc:
            raise RateLimited(f"Could not connect to OpenAI: {exc}") from exc
        except httpx.HTTPError as exc:
            raise Uncertain(f"The request may or may not have reached OpenAI: {exc}") from exc
        if resp.status_code == 429:
            raise RateLimited(self._message(resp), _retry_after(resp))
        if 200 <= resp.status_code < 300:
            return resp.json()
        if 400 <= resp.status_code < 500:
            raise Rejected(self._message(resp), resp.status_code)
        raise Uncertain(self._message(resp), resp.status_code)

    def get(self, path: str, attempts: int = 4) -> dict:
        """Idempotent read, safe to retry with backoff."""
        last = "unknown error"
        for n in range(attempts):
            try:
                resp = self.http.get(f"{self.base}{path}")
                if resp.status_code < 300:
                    return resp.json()
                last = self._message(resp)
                if resp.status_code < 500 and resp.status_code != 429:
                    raise Rejected(last, resp.status_code)
            except httpx.HTTPError as exc:
                last = str(exc)
            time.sleep(min(2 ** n, 20))
        raise OpenAIError(f"OpenAI did not answer: {last}")

    def upload_file(self, path: str, purpose: str = "batch", attempts: int = 3) -> dict:
        """Upload a file. Creating a file costs nothing, so retrying is safe."""
        last = "unknown error"
        for n in range(attempts):
            try:
                with open(path, "rb") as fh:
                    resp = self.http.post(
                        f"{self.base}/files", data={"purpose": purpose},
                        files={"file": (os.path.basename(path), fh, "application/jsonl")},
                        timeout=httpx.Timeout(300.0, connect=15.0))
                if resp.status_code < 300:
                    return resp.json()
                last = self._message(resp)
                if resp.status_code < 500 and resp.status_code != 429:
                    raise Rejected(last, resp.status_code)
            except httpx.HTTPError as exc:
                last = str(exc)
            time.sleep(min(2 ** (n + 1), 30))
        raise OpenAIError(f"File upload failed: {last}")

    def download(self, path: str, dest: str, attempts: int = 4) -> None:
        """Stream a (possibly large) file to disk, replacing dest only when complete."""
        last = "unknown error"
        part = f"{dest}.part"
        for n in range(attempts):
            try:
                with self.http.stream("GET", f"{self.base}{path}", timeout=httpx.Timeout(600.0, connect=15.0)) as resp:
                    if resp.status_code >= 300:
                        resp.read()
                        last = self._message(resp)
                        if resp.status_code < 500 and resp.status_code != 429:
                            raise Rejected(last, resp.status_code)
                    else:
                        with open(part, "wb") as fh:
                            for chunk in resp.iter_bytes(1 << 20):
                                fh.write(chunk)
                        os.replace(part, dest)
                        return
            except httpx.HTTPError as exc:
                last = str(exc)
            time.sleep(min(2 ** (n + 1), 30))
        raise OpenAIError(f"Download failed: {last}")

    def post_simple(self, path: str) -> dict:
        """Idempotent action such as cancel."""
        resp = self.http.post(f"{self.base}{path}")
        if resp.status_code >= 300:
            raise OpenAIError(self._message(resp), resp.status_code)
        return resp.json()


def _retry_after(resp: httpx.Response) -> float | None:
    try:
        return float(resp.headers.get("retry-after", ""))
    except ValueError:
        return None
