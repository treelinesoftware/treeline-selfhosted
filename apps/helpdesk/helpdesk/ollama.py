"""Minimal client for the local Ollama server (default http://127.0.0.1:11434)."""
import json
import threading

import httpx

from . import db


def _base():
    return db.get_setting("ollama_url").rstrip("/")


def list_models():
    r = httpx.get(_base() + "/api/tags", timeout=10)
    r.raise_for_status()
    return [m["name"] for m in r.json().get("models", [])]


_caps: dict[str, list] = {}
_slots = None
_slots_n = 0
_slots_guard = threading.Lock()


def _gate():
    """Semaphore limiting concurrent Ollama calls (resized if the setting changes)."""
    global _slots, _slots_n
    n = max(1, int(db.get_setting("ollama_concurrency") or 1))
    with _slots_guard:
        if _slots is None or n != _slots_n:
            _slots, _slots_n = threading.BoundedSemaphore(n), n
        return _slots


def capabilities(model):
    """Model capabilities from /api/show (cached), e.g. ['completion', 'tools', 'thinking']."""
    if model not in _caps:
        try:
            r = httpx.post(_base() + "/api/show", json={"model": model}, timeout=15)
            _caps[model] = r.json().get("capabilities") or [] if r.status_code == 200 else []
        except Exception:
            return []
    return _caps[model]


def chat(messages, json_mode=True):
    model = db.get_setting("ollama_model")
    body = {
        "model": model,
        "messages": messages,
        "stream": False,
        "options": {"temperature": float(db.get_setting("ollama_temperature") or 0.2),
                    "num_ctx": 16384},
    }
    if json_mode:
        body["format"] = "json"
    if "thinking" in capabilities(model):
        # Thinking mode is far slower (about 3 min vs 25 s per turn on qwen4) for little gain here.
        body["think"] = db.get_setting("ollama_think") == "1"
    timeout = float(db.get_setting("ollama_timeout") or 600)
    with _gate():   # waiting here does not count against the timeout
        try:
            r = httpx.post(_base() + "/api/chat", json=body, timeout=timeout)
        except httpx.TimeoutException:
            r = httpx.post(_base() + "/api/chat", json=body, timeout=timeout)   # one retry
    r.raise_for_status()
    content = r.json()["message"]["content"]
    if not json_mode:
        return content
    return parse_json(content)


def parse_json(text):
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        start, end = text.find("{"), text.rfind("}")
        if start >= 0 and end > start:
            return json.loads(text[start:end + 1])
        raise
