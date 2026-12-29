#!/usr/bin/env python3
"""
push-tokens.py — Incremental multi-host LLM token collector for quota-watch.

Runs on remote execution hosts (2080TI, R7H255, ZFlow13, 4090D) via a systemd
user timer. Streams local CLI/agent session logs in bounded 64 KiB chunks using
the exact same attribution and non-overlapping token accounting rules as
packages/core/src/token-ledger.ts, then pushes batches to the quota-watch
daemon's HTTPS `/tokens/ingest` endpoint.

TLS trust: verifies the daemon's certificate chain against its 10-year local CA
(`--ca-file` / `QUOTA_WATCH_CA_FILE` / `~/.config/quota-watch/ca.crt`, matching
certs.ts so 3-year leaf renewals never break remote pushers), with optional
64-hex SHA-256 leaf pinning (`QUOTA_WATCH_CERT_SHA256`).

Bookmarks (~/.local/state/quota-watch-tokens/state.json) advance ONLY after the
daemon returns HTTP 200 {"ok": true}, so events are never lost while MacBook-Pro
is asleep.
"""

from __future__ import annotations

import argparse
import datetime
import hashlib
import http.client
import json
import math
import os
import re
import shutil
import socket
import sqlite3
import ssl
import subprocess
import sys
import threading
import urllib.parse
from pathlib import Path
from typing import Any, Callable

CHUNK_BYTES = 64 * 1024
MAX_LINE_BYTES = 8 * 1024 * 1024
BATCH_SIZE = 1000
DEFAULT_STATE_PATH = Path.home() / ".local" / "state" / "quota-watch-tokens" / "state.json"
DEFAULT_CONFIG_DIR = Path.home() / ".config" / "quota-watch"

KNOWN_HOSTS = {
    "yufo-ministation-01-2080ti": "2080TI",
    "yufo-ministation-02-r7-255": "R7H255",
    "yufo-zflow13": "ZFlow13",
    "yufo-major-station": "4090D",
}


def canonical_host(raw: str | None = None) -> str:
    candidate = (raw or os.environ.get("QUOTA_WATCH_HOST") or socket.gethostname() or "local").strip()
    stripped = re.sub(r"\.local$", "", candidate, flags=re.IGNORECASE)
    low = stripped.lower()
    if low in KNOWN_HOSTS:
        return KNOWN_HOSTS[low]
    if "macbook-pro" in low or "macbookpro" in low:
        return "MacBook-Pro"
    if "mac-mini" in low or "macmini" in low:
        return "Mac-Mini"
    return stripped or "local"


MAX_SAFE_TOKEN_COUNT = 1_000_000_000_000_000


def pos_int(v: Any) -> int:
    if isinstance(v, bool):
        return 0
    if isinstance(v, (int, float)) and math.isfinite(v) and 0 < v <= MAX_SAFE_TOKEN_COUNT:
        return int(round(v))
    return 0


def normalize_iso(value: Any) -> str | None:
    if not isinstance(value, str) or not value.strip():
        return None
    s = value.strip()
    if s.endswith(("Z", "z")):
        s = s[:-1] + "+00:00"
    # Normalize fractional seconds to exactly 6 digits so Python 3.9/3.10
    # datetime.fromisoformat() accepts nanosecond (9-digit) or 1/2/4/5-digit fractions.
    s = re.sub(r"\.(\d+)", lambda m: "." + (m.group(1)[:6]).ljust(6, "0"), s, count=1)
    try:
        dt = datetime.datetime.fromisoformat(s)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=datetime.timezone.utc)
    dt_utc = dt.astimezone(datetime.timezone.utc)
    if dt_utc.timestamp() <= 0:
        return None
    return dt_utc.strftime("%Y-%m-%dT%H:%M:%S.") + f"{dt_utc.microsecond // 1000:03d}Z"


def normalize_project(cwd: Any) -> str | None:
    if not isinstance(cwd, str):
        return None
    cleaned = cwd.strip().replace("\\", "/").rstrip("/")
    if not cleaned:
        return None
    if (
        re.match(r"^/(?:private/)?(?:tmp|var/folders)\b", cleaned, re.IGNORECASE)
        or "/.gemini/antigravity/brain/" in cleaned
        or "/.gemini/antigravity-cli/brain/" in cleaned
    ):
        return "(scratch)"
    m = re.match(r"^/(?:Users|home)/[^/]+(?:/(.*))?$", cleaned)
    if m:
        cleaned = m.group(1) or ""
    elif cleaned.startswith("/opt/Projects/"):
        cleaned = cleaned[len("/opt/Projects/") :]
    elif cleaned.startswith("/opt/"):
        cleaned = cleaned[len("/opt/") :]
    if not cleaned:
        return "(home)"
    parts = [p for p in cleaned.split("/") if p]
    if not parts:
        return "(home)"
    trimmed = parts[1:] if parts[0] == "Projects" and len(parts) >= 2 else parts
    if len(trimmed) == 1:
        return trimmed[0]
    return f"{trimmed[0]}/{trimmed[1]}"


def attribute_claude_provider(model: str | None) -> str | None:
    if not model or not model.strip():
        return "claude"
    m = model.strip().lower()
    if m == "<synthetic>" or m.startswith("<"):
        return None
    if m.startswith("claude-") or m.startswith("claude_"):
        return "claude"
    if m.startswith("glm-") or m.startswith("chatglm"):
        return "glm-cn"
    if m.startswith(("k3.", "k2.", "kimi-", "moonshot")):
        return "kimi"
    if m.startswith("deepseek/"):
        return "commandcode"
    if m.startswith("deepseek-") or m == "deepseek":
        return "opencode-go"
    if m.startswith(("muse-", "minimax", "mimo")):
        return "opencode-go"
    if m.startswith("grok-"):
        return "grok"
    if m.startswith("gemini-"):
        return "antigravity"
    if "/" in m:
        return "openrouter"
    if m.startswith("qwen"):
        return "qwen"
    return "claude"


def parse_claude_line(
    line: str, host: str, fallback_source_id: str, project_fallback: str | None
) -> dict[str, Any] | None:
    if '"usage"' not in line:
        return None
    try:
        rec = json.loads(line)
    except Exception:
        return None
    if not isinstance(rec, dict):
        return None
    msg = rec.get("message")
    if not isinstance(msg, dict):
        return None
    usage = msg.get("usage")
    if not isinstance(usage, dict):
        return None
    ts = normalize_iso(rec.get("timestamp"))
    if not ts:
        return None
    raw_model = msg.get("model")
    model = raw_model.strip() if isinstance(raw_model, str) and raw_model.strip() else None
    provider = attribute_claude_provider(model)
    if not provider:
        return None

    inp = pos_int(usage.get("input_tokens"))
    out = pos_int(usage.get("output_tokens"))
    cr = pos_int(usage.get("cache_read_input_tokens"))
    cw = pos_int(usage.get("cache_creation_input_tokens"))
    iters = usage.get("iterations")
    if isinstance(iters, list) and len(iters) > 1:
        it_in = it_out = it_cr = it_cw = 0
        for it in iters:
            if not isinstance(it, dict):
                continue
            it_in += pos_int(it.get("input_tokens"))
            it_out += pos_int(it.get("output_tokens"))
            it_cr += pos_int(it.get("cache_read_input_tokens"))
            it_cw += pos_int(it.get("cache_creation_input_tokens"))
        inp = max(inp, it_in)
        out = max(out, it_out)
        cr = max(cr, it_cr)
        cw = max(cw, it_cw)
    od = usage.get("output_tokens_details")
    reasoning = 0
    if isinstance(od, dict):
        raw_t = od.get("thinking_tokens")
        reasoning = pos_int(raw_t if raw_t is not None else od.get("reasoning_tokens"))
    total = inp + out + cr + cw
    if total == 0:
        return None

    msg_id = msg.get("id")
    source_id = (
        f"{host}:claude:{msg_id.strip()}"
        if isinstance(msg_id, str) and msg_id.strip()
        else f"{host}:{fallback_source_id}"
    )
    return {
        "sourceId": source_id,
        "host": host,
        "provider": provider,
        "timestamp": ts,
        "model": model,
        "project": normalize_project(rec.get("cwd")) or project_fallback,
        "inputTokens": inp,
        "outputTokens": out,
        "cacheReadTokens": cr,
        "cacheWriteTokens": cw,
        "reasoningTokens": reasoning,
        "totalTokens": total,
    }


def parse_codex_line(
    line: str, host: str, source_key: str, ctx: dict[str, str | None]
) -> dict[str, Any] | None:
    if '"token_count"' not in line and '"session_meta"' not in line and '"turn_context"' not in line:
        return None
    try:
        rec = json.loads(line)
    except Exception:
        return None
    if not isinstance(rec, dict):
        return None
    pl = rec.get("payload")
    if not isinstance(pl, dict):
        return None
    rtype = rec.get("type")
    if rtype in ("session_meta", "turn_context"):
        if isinstance(pl.get("model"), str) and pl["model"].strip():
            ctx["model"] = pl["model"].strip()
        proj = normalize_project(pl.get("cwd"))
        if proj:
            ctx["project"] = proj
        return None
    if rtype != "event_msg" or pl.get("type") != "token_count":
        return None
    ts = normalize_iso(rec.get("timestamp"))
    if not ts:
        return None
    info = pl.get("info")
    if not isinstance(info, dict):
        return None

    cum = info.get("total_token_usage")
    next_sig: str | None = None
    if isinstance(cum, dict):
        sig = f"{pos_int(cum.get('input_tokens'))}:{pos_int(cum.get('cached_input_tokens'))}:{pos_int(cum.get('output_tokens'))}:{pos_int(cum.get('total_tokens'))}"
        if sig != "0:0:0:0":
            if ctx.get("lastTotalSig") == sig:
                return None
            next_sig = sig

    last = info.get("last_token_usage")
    if not isinstance(last, dict):
        return None
    raw_in = pos_int(last.get("input_tokens"))
    raw_cached = pos_int(last.get("cached_input_tokens"))
    cr = min(raw_cached, raw_in)
    inp = max(0, raw_in - cr)
    out = pos_int(last.get("output_tokens"))
    reasoning = pos_int(last.get("reasoning_output_tokens"))
    total = inp + cr + out
    if total == 0:
        return None
    if next_sig is not None:
        ctx["lastTotalSig"] = next_sig
    return {
        "sourceId": f"{host}:{source_key}",
        "host": host,
        "provider": "codex",
        "timestamp": ts,
        "model": ctx.get("model"),
        "project": ctx.get("project"),
        "inputTokens": inp,
        "outputTokens": out,
        "cacheReadTokens": cr,
        "cacheWriteTokens": 0,
        "reasoningTokens": reasoning,
        "totalTokens": total,
    }


def extract_agy_project(content: Any) -> str | None:
    if not isinstance(content, str):
        return None
    for pat in (
        r"(?:^|\n)Directory:\s*([^\n\r]+)",
        r"Active Workspaces:\s*\n-\s*([^\n\r]+)",
        r"Command Working Directory:\s*([^\n\r]+)",
    ):
        m = re.search(pat, content)
        if m and m.group(1):
            return normalize_project(m.group(1))
    return None


def parse_agy_line(
    line: str, host: str, conv_id: str, fallback_key: str, ctx: dict[str, str | None]
) -> dict[str, Any] | None:
    is_billable = '"PLANNER_RESPONSE"' in line or '"CHECKPOINT"' in line
    needs_project = (not ctx.get("project")) and (
        "Directory:" in line or "Workspaces:" in line or "Command Working Directory:" in line
    )
    if not is_billable and not needs_project:
        return None
    try:
        rec = json.loads(line)
    except Exception:
        return None
    if not isinstance(rec, dict):
        return None
    if not ctx.get("project") and isinstance(rec.get("content"), str):
        proj = extract_agy_project(rec["content"])
        if proj:
            ctx["project"] = proj
    if rec.get("type") not in ("PLANNER_RESPONSE", "CHECKPOINT"):
        return None
    ts = normalize_iso(rec.get("created_at"))
    if not ts:
        return None
    raw_model = rec.get("model")
    explicit_model = raw_model.strip() if isinstance(raw_model, str) and raw_model.strip() else None
    if explicit_model:
        ctx["model"] = explicit_model
    inp = pos_int(rec.get("input_tokens"))
    cr = pos_int(rec.get("cache_read_tokens"))
    out = pos_int(rec.get("output_tokens"))
    total = inp + cr + out
    if total == 0:
        return None
    model = explicit_model or ctx.get("model")
    step_idx = rec.get("step_index")
    source_id = (
        f"{host}:agy:{conv_id}:s{int(step_idx)}"
        if isinstance(step_idx, (int, float)) and not isinstance(step_idx, bool) and math.isfinite(step_idx)
        else f"{host}:{fallback_key}"
    )
    return {
        "sourceId": source_id,
        "host": host,
        "provider": "antigravity",
        "timestamp": ts,
        "model": model,
        "project": ctx.get("project"),
        "inputTokens": inp,
        "outputTokens": out,
        "cacheReadTokens": cr,
        "cacheWriteTokens": 0,
        "reasoningTokens": 0,
        "totalTokens": total,
    }


def agy_brain_roots(home: Path) -> list[Path]:
    roots: list[Path] = []
    for base in (home / ".gemini" / "antigravity-cli", home / ".gemini" / "antigravity"):
        brain = base / "brain"
        if brain.is_dir():
            roots.append(brain)
        gc_archive = base / "gc-archive"
        if gc_archive.is_dir():
            try:
                for run_dir in gc_archive.iterdir():
                    arch_brain = run_dir / "brain"
                    if arch_brain.is_dir():
                        roots.append(arch_brain)
            except OSError:
                pass
    return roots


def normalize_workspace_uri(raw: str) -> str | None:
    cleaned = raw.strip()
    if not cleaned:
        return None
    if cleaned.startswith("file://"):
        cleaned = urllib.parse.unquote(cleaned[len("file://") :])
        if re.match(r"^/[A-Za-z]:/", cleaned):
            cleaned = cleaned[1:]
    return normalize_project(cleaned)


def load_agy_projects(home: Path) -> dict[str, str]:
    direct: dict[str, str] = {}
    parents: dict[str, str] = {}
    for base in (home / ".gemini" / "antigravity-cli", home / ".gemini" / "antigravity"):
        db_path = base / "conversation_summaries.db"
        if not db_path.is_file():
            continue
        con: sqlite3.Connection | None = None
        try:
            con = sqlite3.connect(f"file:{urllib.parse.quote(str(db_path))}?mode=ro", uri=True, timeout=2.0)
            cols = {r[1] for r in con.execute("PRAGMA table_info(conversation_summaries)").fetchall()}
            if "conversation_id" not in cols or "workspace_uris" not in cols:
                continue
            p_col = "parent_conversation_id" if "parent_conversation_id" in cols else "NULL"
            s_col = "spawner_conversation_id" if "spawner_conversation_id" in cols else "NULL"
            for cid, uris, pid, spid in con.execute(
                f"SELECT conversation_id, workspace_uris, {p_col}, {s_col} FROM conversation_summaries"
            ):
                if not cid:
                    continue
                pid_s = pid.strip() if isinstance(pid, str) else ""
                spid_s = spid.strip() if isinstance(spid, str) else ""
                parent = pid_s or spid_s
                if parent and cid not in parents:
                    parents[cid] = parent
                if isinstance(uris, str) and uris and cid not in direct:
                    try:
                        arr = json.loads(uris)
                        if isinstance(arr, list):
                            for item in arr:
                                if isinstance(item, str):
                                    proj = normalize_workspace_uri(item)
                                    if proj:
                                        direct[cid] = proj
                                        break
                    except Exception:
                        pass
        except Exception:
            pass
        finally:
            if con is not None:
                try:
                    con.close()
                except Exception:
                    pass

    resolved = dict(direct)
    for cid in parents:
        if cid in resolved:
            continue
        cur: str | None = cid
        for _ in range(6):
            if not cur:
                break
            if cur in direct:
                resolved[cid] = direct[cur]
                break
            cur = parents.get(cur)
    return resolved


def attribute_zcode_provider(model_id: str | None, provider_id: str | None) -> str | None:
    m = (model_id or "").strip().lower()
    if m == "<synthetic>" or m.startswith("<"):
        return None
    p = (provider_id or "").strip().lower()
    if "openrouter" in p:
        return "openrouter"
    if "commandcode" in p:
        return "commandcode"
    if "opencode" in p:
        return "opencode-go"

    bare = m.rsplit("/", 1)[-1] if "/" in m else m
    if bare.startswith(("glm-", "chatglm")):
        return "glm-cn"
    if bare.startswith(("k3.", "k2.", "kimi-", "moonshot")):
        return "kimi"
    if m.startswith("deepseek/"):
        return "commandcode"
    if bare.startswith("deepseek-") or bare == "deepseek":
        return "opencode-go"
    if bare.startswith(("muse-", "minimax", "mimo")):
        return "opencode-go"
    if bare.startswith(("claude-", "claude_")):
        return "claude"
    if bare.startswith("grok-"):
        return "grok"
    if bare.startswith("gemini-"):
        return "antigravity"
    if bare.startswith(("gpt-", "o1", "o3", "o4")):
        return "codex"
    if bare.startswith("qwen"):
        return "qwen"

    if "bigmodel" in p or "zhipu" in p or "glm" in p:
        return "glm-cn"
    if "kimi" in p or "moonshot" in p:
        return "kimi"
    if "openai" in p or "codex" in p:
        return "codex"
    if "grok" in p or "xai" in p:
        return "grok"
    if "google" in p or "gemini" in p or "antigravity" in p:
        return "antigravity"
    if "anthropic" in p:
        return "claude"
    if "/" in m:
        return "openrouter"
    return "glm-cn"


def parse_grok_usage_file(raw: str, host: str, file_path: Path) -> list[dict[str, Any]] | None:
    try:
        rec = json.loads(raw)
    except Exception:
        return None
    if not isinstance(rec, dict):
        return None
    sid_raw = rec.get("sessionId")
    session_id = sid_raw.strip() if isinstance(sid_raw, str) and sid_raw.strip() else file_path.parent.name
    fallback_ts = normalize_iso(rec.get("updatedAt"))
    cwd_encoded = file_path.parent.parent.name
    project = None
    if cwd_encoded and cwd_encoded != "sessions":
        try:
            project = normalize_project(urllib.parse.unquote(cwd_encoded))
        except Exception:
            project = None

    events: list[dict[str, Any]] = []

    def push(key: str, ts: str, model: str | None, u: dict[str, Any]) -> None:
        raw_in = pos_int(u.get("inputTokens"))
        raw_cr = pos_int(u.get("cachedReadTokens"))
        raw_cw = pos_int(u.get("cacheCreationTokens"))
        cr = min(raw_cr, raw_in)
        cw = min(raw_cw, max(0, raw_in - cr))
        inp = max(0, raw_in - cr - cw)
        out = pos_int(u.get("outputTokens"))
        reasoning = pos_int(u.get("reasoningTokens"))
        total = inp + cr + cw + out
        if total == 0:
            return
        events.append(
            {
                "sourceId": f"{host}:grok:{session_id}:{key}",
                "host": host,
                "provider": "grok",
                "timestamp": ts,
                "model": model,
                "project": project,
                "inputTokens": inp,
                "outputTokens": out,
                "cacheReadTokens": cr,
                "cacheWriteTokens": cw,
                "reasoningTokens": reasoning,
                "totalTokens": total,
            }
        )

    turns = rec.get("turns")
    if isinstance(turns, list) and turns:
        for i, t in enumerate(turns):
            if not isinstance(t, dict):
                continue
            tnum = t.get("turnNumber") if isinstance(t.get("turnNumber"), int) else i + 1
            ts = normalize_iso(t.get("endedAt") or t.get("startedAt")) or fallback_ts
            if not ts:
                continue
            mu = t.get("modelUsage")
            if isinstance(mu, dict) and mu:
                for mname, uobj in mu.items():
                    if isinstance(uobj, dict):
                        push(f"t{tnum}:{mname}", ts, mname or None, uobj)
            else:
                pm = t.get("primaryModelId")
                push(f"t{tnum}", ts, pm if isinstance(pm, str) else None, t)
        return events

    sess = rec.get("session")
    if isinstance(sess, dict) and fallback_ts:
        mu = sess.get("modelUsage")
        if isinstance(mu, dict) and mu:
            for mname, uobj in mu.items():
                if isinstance(uobj, dict):
                    push(f"s:{mname}", fallback_ts, mname or None, uobj)
        else:
            pm = sess.get("primaryModelId")
            push("s", fallback_ts, pm if isinstance(pm, str) else None, sess)
    return events


def read_new_lines_chunked(
    path: Path,
    start_offset: int,
    file_size: int,
    on_line: Callable[[int, str], None],
) -> int:
    """Stream complete lines in bounded 64 KiB chunks with O(N) carry buffering."""
    if start_offset >= file_size:
        return start_offset
    pos = start_offset
    carry_parts: list[bytes] = []
    carry_bytes = 0
    line_too_long = False
    line_abs_start = start_offset
    last_committed = start_offset

    with open(path, "rb") as f:
        f.seek(start_offset)
        while pos < file_size:
            chunk = f.read(min(CHUNK_BYTES, file_size - pos))
            if not chunk:
                break
            seg_start = 0
            while True:
                nl = chunk.find(b"\n", seg_start)
                if nl == -1:
                    break
                if not line_too_long:
                    tail_len = nl - seg_start
                    total_len = carry_bytes + tail_len
                    if 0 < total_len <= MAX_LINE_BYTES:
                        raw_line = (
                            chunk[seg_start:nl]
                            if not carry_parts
                            else b"".join(carry_parts) + chunk[seg_start:nl]
                        )
                        on_line(line_abs_start, raw_line.decode("utf-8", errors="replace"))
                carry_parts = []
                carry_bytes = 0
                line_too_long = False
                seg_start = nl + 1
                last_committed = pos + seg_start
                line_abs_start = last_committed

            if seg_start < len(chunk):
                rem = chunk[seg_start:]
                if not line_too_long:
                    if carry_bytes + len(rem) > MAX_LINE_BYTES:
                        carry_parts = []
                        carry_bytes = 0
                        line_too_long = True
                    else:
                        carry_parts.append(rem)
                        carry_bytes += len(rem)
            pos += len(chunk)
    return last_committed


ZST_TIMEOUT_SEC = 120.0
_CACHED_ZSTD_BIN: str | None = None
_ZSTD_PROBED = False


def resolve_zstd_bin() -> str | None:
    global _CACHED_ZSTD_BIN, _ZSTD_PROBED
    if _ZSTD_PROBED:
        return _CACHED_ZSTD_BIN
    _ZSTD_PROBED = True
    for cand in ("/opt/homebrew/bin/zstd", "/usr/bin/zstd", "/usr/sbin/zstd", "/usr/local/bin/zstd"):
        if os.path.isfile(cand) and os.access(cand, os.X_OK):
            _CACHED_ZSTD_BIN = cand
            return cand
    found = shutil.which("zstd")
    _CACHED_ZSTD_BIN = found if found and os.access(found, os.X_OK) else None
    return _CACHED_ZSTD_BIN


def read_zst_lines_chunked(
    path: Path,
    on_line: Callable[[int, str], None],
) -> bool:
    """Stream-decompress a .jsonl.zst file via `zstd -dc` with uncompressed byte offsets."""
    zstd_bin = resolve_zstd_bin()
    if not zstd_bin:
        return False

    try:
        proc = subprocess.Popen(
            [zstd_bin, "-dc", "--", str(path)],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        )
    except OSError:
        return False
    assert proc.stdout is not None

    timed_out = False

    def _kill_on_timeout() -> None:
        nonlocal timed_out
        timed_out = True
        try:
            proc.kill()
        except OSError:
            pass

    timer = threading.Timer(ZST_TIMEOUT_SEC, _kill_on_timeout)
    timer.daemon = True
    timer.start()

    pos = 0
    carry_parts: list[bytes] = []
    carry_bytes = 0
    line_too_long = False
    line_abs_start = 0
    completed = False
    rc = -1
    try:
        while True:
            chunk = proc.stdout.read(CHUNK_BYTES)
            if not chunk:
                break
            seg_start = 0
            while True:
                nl = chunk.find(b"\n", seg_start)
                if nl == -1:
                    break
                if not line_too_long:
                    tail_len = nl - seg_start
                    total_len = carry_bytes + tail_len
                    if 0 < total_len <= MAX_LINE_BYTES:
                        raw_line = (
                            chunk[seg_start:nl]
                            if not carry_parts
                            else b"".join(carry_parts) + chunk[seg_start:nl]
                        )
                        on_line(line_abs_start, raw_line.decode("utf-8", errors="replace"))
                carry_parts = []
                carry_bytes = 0
                line_too_long = False
                seg_start = nl + 1
                line_abs_start = pos + seg_start
            if seg_start < len(chunk):
                rem = chunk[seg_start:]
                if not line_too_long:
                    if carry_bytes + len(rem) > MAX_LINE_BYTES:
                        carry_parts = []
                        carry_bytes = 0
                        line_too_long = True
                    else:
                        carry_parts.append(rem)
                        carry_bytes += len(rem)
            pos += len(chunk)
        if not timed_out and not line_too_long and carry_parts and 0 < carry_bytes <= MAX_LINE_BYTES:
            raw_line = b"".join(carry_parts)
            on_line(line_abs_start, raw_line.decode("utf-8", errors="replace"))
        completed = True
    finally:
        timer.cancel()
        try:
            proc.stdout.close()
        except OSError:
            pass
        if (not completed or timed_out) and proc.poll() is None:
            try:
                proc.kill()
            except OSError:
                pass
        try:
            rc = proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            try:
                proc.kill()
            except OSError:
                pass
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                pass
            rc = -1
    return completed and (not timed_out) and rc == 0


def claude_fallback_project(root: Path, file_path: Path) -> str | None:
    try:
        rel = file_path.relative_to(root)
    except ValueError:
        return None
    top = rel.parts[0] if rel.parts else ""
    if not top:
        return None
    parts = [p for p in top.lstrip("-").split("-") if p]
    if "Projects" in parts:
        idx = parts.index("Projects")
        if idx + 1 < len(parts):
            return "-".join(parts[idx + 1 :])
    return "-".join(parts[2:]) if len(parts) > 2 else top


def load_state(state_path: Path) -> dict[str, dict[str, Any]]:
    if not state_path.exists():
        return {}
    try:
        data = json.loads(state_path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def save_state(state_path: Path, state: dict[str, dict[str, Any]]) -> None:
    state_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = state_path.with_suffix(f".tmp-{os.getpid()}")
    tmp.write_text(json.dumps(state, separators=(",", ":")), encoding="utf-8")
    os.chmod(tmp, 0o600)
    os.replace(tmp, state_path)


def resolve_auth_token() -> str:
    env_tok = os.environ.get("QUOTA_WATCH_API_TOKEN", "").strip()
    if env_tok:
        return env_tok
    shell_env = Path.home() / ".shell_env"
    if shell_env.exists():
        for line in shell_env.read_text(encoding="utf-8", errors="replace").splitlines():
            m = re.match(r'^\s*(?:export\s+)?QUOTA_WATCH_API_TOKEN=(["\']?)(.+?)\1\s*$', line)
            if m and m.group(2).strip():
                return m.group(2).strip()
    claude_json = Path.home() / ".claude.json"
    if claude_json.exists():
        try:
            d = json.loads(claude_json.read_text(encoding="utf-8"))
            auth = d.get("mcpServers", {}).get("quota-watch", {}).get("headers", {}).get("Authorization", "")
            if isinstance(auth, str) and auth.startswith("Bearer "):
                return auth[len("Bearer ") :].strip()
        except Exception:
            pass
    raise RuntimeError("QUOTA_WATCH_API_TOKEN not found in env, ~/.shell_env, or ~/.claude.json")


def resolve_ca_file(override: str | None) -> str | None:
    explicit = (override or "").strip() or os.environ.get("QUOTA_WATCH_CA_FILE", "").strip()
    if explicit:
        if not Path(explicit).is_file():
            raise ValueError(f"Configured CA file not found: {explicit}")
        return explicit
    for p in (DEFAULT_CONFIG_DIR / "ca.crt", Path.home() / ".quota-watch" / "ca.crt"):
        if p.is_file():
            return str(p)
    return None


def resolve_cert_pin() -> str:
    pin = os.environ.get("QUOTA_WATCH_CERT_SHA256", "").strip()
    if not pin:
        pin_file = DEFAULT_CONFIG_DIR / "server-sha256"
        if pin_file.exists():
            pin = pin_file.read_text(encoding="utf-8").strip()
    return pin.replace(":", "").lower()


class PinnedHTTPSConnection(http.client.HTTPSConnection):
    """HTTPSConnection verifying either a CA-signed cert chain or exact 64-hex leaf SHA-256."""

    def __init__(
        self,
        host: str,
        port: int,
        ca_file: str | None = None,
        expected_sha256: str = "",
        verify_hostname: bool = True,
        timeout: float = 25.0,
    ):
        if ca_file:
            ctx = ssl.create_default_context(cafile=ca_file)
            # Python 3.13+ enables VERIFY_X509_STRICT by default, which rejects
            # local CA certs lacking an Authority Key Identifier extension even
            # when signed by our trusted ca.crt. Keep full CERT_REQUIRED chain
            # & expiry verification without that strict-profile check.
            ctx.verify_flags &= ~getattr(ssl, "VERIFY_X509_STRICT", 0)
            ctx.check_hostname = verify_hostname
            ctx.verify_mode = ssl.CERT_REQUIRED
        elif expected_sha256:
            ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
            ctx.check_hostname = False
            ctx.verify_mode = ssl.CERT_NONE
        else:
            ctx = ssl.create_default_context()
        super().__init__(host, port=port, timeout=timeout, context=ctx)
        self._expected_sha256 = expected_sha256

    def connect(self) -> None:
        super().connect()
        if self._expected_sha256:
            der = self.sock.getpeercert(binary_form=True)  # type: ignore[union-attr]
            if not der:
                self.close()
                raise ssl.SSLError("No peer certificate presented")
            actual = hashlib.sha256(der).hexdigest().lower()
            if actual != self._expected_sha256:
                self.close()
                raise ssl.SSLError(
                    f"Server certificate SHA-256 mismatch: expected {self._expected_sha256[:16]}..., got {actual[:16]}..."
                )


class TransportError(Exception):
    """Remote HTTPS/socket error (distinct from local filesystem OSErrors)."""


def post_batch(
    endpoint: str,
    token: str,
    ca_file: str | None,
    cert_sha256: str,
    verify_hostname: bool,
    host: str,
    events: list[dict[str, Any]],
) -> dict[str, Any]:
    parsed = urllib.parse.urlparse(endpoint)
    if parsed.scheme != "https" or not parsed.hostname:
        raise ValueError(f"Unsupported endpoint URL: {endpoint}")
    port = parsed.port or 443
    path = parsed.path or "/tokens/ingest"
    payload = json.dumps({"host": host, "events": events}, separators=(",", ":")).encode("utf-8")

    conn = PinnedHTTPSConnection(
        parsed.hostname,
        port,
        ca_file=ca_file,
        expected_sha256=cert_sha256,
        verify_hostname=verify_hostname,
        timeout=25.0,
    )
    try:
        try:
            conn.request(
                "POST",
                path,
                body=payload,
                headers={
                    "Content-Type": "application/json",
                    "Authorization": f"Bearer {token}",
                    "Content-Length": str(len(payload)),
                },
            )
            resp = conn.getresponse()
            body = resp.read().decode("utf-8", errors="replace")
        except ssl.SSLError:
            raise
        except (OSError, socket.timeout, http.client.HTTPException) as err:
            raise TransportError(str(err)) from err
        if resp.status != 200:
            raise RuntimeError(f"HTTP {resp.status}: {body[:200]}")
        data = json.loads(body)
        if not isinstance(data, dict) or not data.get("ok"):
            raise RuntimeError(f"Unexpected ingest response: {body[:200]}")
        return data
    finally:
        conn.close()


def walk_matching(root: Path, pred) -> list[Path]:
    if not root.exists():
        return []
    out: list[Path] = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in ("node_modules", ".git")]
        for fn in filenames:
            p = Path(dirpath) / fn
            if pred(p, fn):
                out.append(p)
    return out


def collect_and_push(
    endpoint: str,
    token: str,
    ca_file: str | None,
    cert_sha256: str,
    verify_hostname: bool,
    host: str,
    state_path: Path,
    dry_run: bool = False,
) -> tuple[int, int, int, int]:
    state = load_state(state_path)
    home = Path.home()

    files_scanned = 0
    total_sent = 0
    total_inserted = 0
    total_updated = 0

    pending_events: list[dict[str, Any]] = []
    pending_bookmarks: dict[str, dict[str, Any]] = {}

    def flush_pending() -> None:
        nonlocal total_sent, total_inserted, total_updated, pending_events, pending_bookmarks
        if not pending_events and not pending_bookmarks:
            return
        if not dry_run and pending_events:
            for i in range(0, len(pending_events), BATCH_SIZE):
                chunk = pending_events[i : i + BATCH_SIZE]
                res = post_batch(endpoint, token, ca_file, cert_sha256, verify_hostname, host, chunk)
                total_sent += len(chunk)
                total_inserted += int(res.get("inserted", 0))
                total_updated += int(res.get("updated", 0))
        elif dry_run:
            total_sent += len(pending_events)

        if not dry_run:
            state.update(pending_bookmarks)
            save_state(state_path, state)
        pending_events = []
        pending_bookmarks = {}

    # 1. Claude Code + wrapper JSONLs
    claude_root = home / ".claude" / "projects"
    for fp in walk_matching(claude_root, lambda _p, fn: fn.endswith(".jsonl")):
        try:
            st = fp.stat()
        except OSError:
            continue
        key = str(fp)
        prev = state.get(key)
        mtime_ms = st.st_mtime_ns / 1e6
        if prev and prev.get("mtimeMs") == mtime_ms and prev.get("fileSize") == st.st_size:
            continue
        files_scanned += 1
        start = prev["offset"] if prev and st.st_size >= prev.get("offset", 0) else 0
        fb_proj = claude_fallback_project(claude_root, fp)
        rel = str(fp.relative_to(claude_root))

        def on_claude_line(off: int, line: str) -> None:
            ev = parse_claude_line(line, host, f"claude-f:{rel}:{off}", fb_proj)
            if ev:
                pending_events.append(ev)

        try:
            next_off = read_new_lines_chunked(fp, start, st.st_size, on_claude_line)
        except OSError:
            continue
        pending_bookmarks[key] = {"offset": next_off, "mtimeMs": mtime_ms, "fileSize": st.st_size}
        if len(pending_events) >= BATCH_SIZE:
            flush_pending()

    # 2. Codex rollout JSONLs (sessions + archived_sessions, .jsonl & .jsonl.zst)
    codex_files: list[Path] = []
    for root in (home / ".codex" / "sessions", home / ".codex" / "archived_sessions"):
        codex_files.extend(
            walk_matching(
                root,
                lambda _p, fn: fn.startswith("rollout-") and (fn.endswith(".jsonl") or fn.endswith(".jsonl.zst")),
            )
        )
    for fp in codex_files:
        try:
            st = fp.stat()
        except OSError:
            continue
        key = str(fp)
        prev = state.get(key)
        mtime_ms = st.st_mtime_ns / 1e6
        if prev and prev.get("mtimeMs") == mtime_ms and prev.get("fileSize") == st.st_size:
            continue
        files_scanned += 1
        # Canonical rollout filename (without dir prefix or .zst) prevents
        # double-counting when sessions move to archived_sessions/ or compress.
        file_key = fp.name[:-4] if fp.name.endswith(".zst") else fp.name
        if fp.name.endswith(".zst"):
            ctx: dict[str, str | None] = {"model": None, "project": None, "lastTotalSig": None}
            file_events: list[dict[str, Any]] = []

            def on_codex_zst_line(off: int, line: str) -> None:
                ev = parse_codex_line(line, host, f"codex:{file_key}:{off}", ctx)
                if ev:
                    file_events.append(ev)

            if not read_zst_lines_chunked(fp, on_codex_zst_line):
                continue
            pending_events.extend(file_events)
            pending_bookmarks[key] = {"offset": st.st_size, "mtimeMs": mtime_ms, "fileSize": st.st_size}
            if len(pending_events) >= BATCH_SIZE:
                flush_pending()
            continue

        reset = not prev or st.st_size < prev.get("offset", 0)
        start = 0 if reset else prev["offset"]
        prev_meta = {} if reset else (prev.get("meta") or {})
        ctx = {
            "model": prev_meta.get("model"),
            "project": prev_meta.get("project"),
            "lastTotalSig": prev_meta.get("lastTotalSig"),
        }

        def on_codex_line(off: int, line: str) -> None:
            ev = parse_codex_line(line, host, f"codex:{file_key}:{off}", ctx)
            if ev:
                pending_events.append(ev)

        try:
            next_off = read_new_lines_chunked(fp, start, st.st_size, on_codex_line)
        except OSError:
            continue
        meta = {k: v for k, v in ctx.items() if v}
        pending_bookmarks[key] = {
            "offset": next_off,
            "mtimeMs": mtime_ms,
            "fileSize": st.st_size,
            **({"meta": meta} if meta else {}),
        }
        if len(pending_events) >= BATCH_SIZE:
            flush_pending()

    # 3. Antigravity transcripts (CLI + Desktop IDE + gc-archive)
    agy_projects = load_agy_projects(home)
    for agy_root in agy_brain_roots(home):
        try:
            conv_dirs = list(agy_root.iterdir())
        except OSError:
            continue
        for conv_dir in conv_dirs:
            if not conv_dir.is_dir():
                continue
            fp = conv_dir / ".system_generated" / "logs" / "transcript.jsonl"
            if not fp.is_file():
                continue
            try:
                st = fp.stat()
            except OSError:
                continue
            key = str(fp)
            prev = state.get(key)
            mtime_ms = st.st_mtime_ns / 1e6
            conv_id = conv_dir.name
            summary_proj = agy_projects.get(conv_id)
            prev_meta_raw = (prev.get("meta") or {}) if prev else {}
            needs_backfill = (
                not prev
                or prev_meta_raw.get("v") != "2"
                or (not prev_meta_raw.get("project") and bool(summary_proj))
            )
            if not needs_backfill and prev.get("mtimeMs") == mtime_ms and prev.get("fileSize") == st.st_size:
                continue
            files_scanned += 1
            reset = needs_backfill or st.st_size < prev.get("offset", 0)
            start = 0 if reset else prev["offset"]
            prev_meta = {} if reset else prev_meta_raw
            ctx = {
                "project": prev_meta.get("project") or summary_proj,
                "model": prev_meta.get("model"),
            }

            def on_agy_line(off: int, line: str) -> None:
                ev = parse_agy_line(line, host, conv_id, f"agy:{conv_id}:o{off}", ctx)
                if ev:
                    pending_events.append(ev)

            try:
                next_off = read_new_lines_chunked(fp, start, st.st_size, on_agy_line)
            except OSError:
                continue
            meta: dict[str, str] = {"v": "2"}
            if ctx.get("project"):
                meta["project"] = ctx["project"]  # type: ignore[assignment]
            if ctx.get("model"):
                meta["model"] = ctx["model"]  # type: ignore[assignment]
            pending_bookmarks[key] = {
                "offset": next_off,
                "mtimeMs": mtime_ms,
                "fileSize": st.st_size,
                "meta": meta,
            }
            if len(pending_events) >= BATCH_SIZE:
                flush_pending()

    # 4. Grok usage.json files
    grok_root = home / ".grok" / "sessions"
    for fp in walk_matching(grok_root, lambda _p, fn: fn == "usage.json"):
        try:
            st = fp.stat()
        except OSError:
            continue
        key = str(fp)
        prev = state.get(key)
        mtime_ms = st.st_mtime_ns / 1e6
        if prev and prev.get("mtimeMs") == mtime_ms and prev.get("fileSize") == st.st_size:
            continue
        files_scanned += 1
        try:
            raw = fp.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        parsed_events = parse_grok_usage_file(raw, host, fp)
        if parsed_events is None:
            # Transiently truncated/mid-write JSON — retry next tick without bookmarking.
            continue
        pending_events.extend(parsed_events)
        pending_bookmarks[key] = {"offset": st.st_size, "mtimeMs": mtime_ms, "fileSize": st.st_size}
        if len(pending_events) >= BATCH_SIZE:
            flush_pending()

    # 5. ZCode CLI (~/.zcode/cli/db/db.sqlite model_usage)
    zcode_db = home / ".zcode" / "cli" / "db" / "db.sqlite"
    if zcode_db.is_file():
        zcode_stat: tuple[str, float, int, dict[str, Any] | None] | None = None
        try:
            st = zcode_db.stat()
            mtime_ms = st.st_mtime_ns / 1e6
            total_size = st.st_size
            wal = Path(f"{zcode_db}-wal")
            if wal.is_file():
                wst = wal.stat()
                mtime_ms = max(mtime_ms, wst.st_mtime_ns / 1e6)
                total_size += wst.st_size
            key = str(zcode_db)
            prev = state.get(key)
            if not (prev and prev.get("mtimeMs") == mtime_ms and prev.get("fileSize") == total_size):
                zcode_stat = (key, mtime_ms, total_size, prev)
        except OSError:
            zcode_stat = None

        if zcode_stat is not None:
            key, mtime_ms, total_size, prev = zcode_stat
            zcode_rows: list[tuple[Any, ...]] | None = None
            start_rowid = 0
            con: sqlite3.Connection | None = None
            try:
                con = sqlite3.connect(
                    f"file:{urllib.parse.quote(str(zcode_db))}?mode=ro",
                    uri=True,
                    timeout=3.0,
                )
                max_row = con.execute("SELECT COALESCE(MAX(rowid), 0) FROM model_usage").fetchone()[0] or 0
                prev_off = int(prev.get("offset", 0)) if prev else 0
                start_rowid = prev_off if max_row >= prev_off else 0
                zcode_rows = con.execute(
                    """SELECT m.rowid, m.id, m.provider_id, m.model_id, m.status,
                              m.started_at, m.completed_at, m.input_tokens, m.output_tokens,
                              m.reasoning_tokens, m.cache_read_input_tokens,
                              m.cache_creation_input_tokens, m.computed_total_tokens,
                              s.directory
                       FROM model_usage m
                       LEFT JOIN session s ON s.id = m.session_id
                       WHERE m.rowid > ?
                       ORDER BY m.rowid ASC""",
                    (start_rowid,),
                ).fetchall()
            except sqlite3.Error:
                zcode_rows = None
            finally:
                if con is not None:
                    try:
                        con.close()
                    except Exception:
                        pass

            # Emit & flush OUTSIDE the SQLite try/except so network/TLS errors propagate
            # cleanly and ZCode's DB connection is never held across HTTPS round-trips.
            if zcode_rows is not None:
                files_scanned += 1
                committed_rowid = start_rowid
                saw_in_flight = False
                now_sec = datetime.datetime.now(tz=datetime.timezone.utc).timestamp()
                for (
                    rowid,
                    rid,
                    provider_id,
                    model_id,
                    status,
                    started_at,
                    completed_at,
                    raw_in_v,
                    raw_out_v,
                    raw_reas_v,
                    raw_cr_v,
                    raw_cw_v,
                    raw_comp_v,
                    directory,
                ) in zcode_rows:
                    raw_in = pos_int(raw_in_v)
                    out = pos_int(raw_out_v)
                    raw_cr = pos_int(raw_cr_v)
                    raw_cw = pos_int(raw_cw_v)
                    reasoning = pos_int(raw_reas_v)
                    computed = pos_int(raw_comp_v)
                    raw_ts = completed_at or started_at
                    raw_sec = (
                        (raw_ts / 1000.0 if raw_ts >= 1e11 else float(raw_ts))
                        if isinstance(raw_ts, (int, float)) and math.isfinite(raw_ts) and raw_ts > 0
                        else None
                    )
                    sec = (
                        raw_sec
                        if raw_sec is not None and 946684800.0 < raw_sec < 4102444800.0
                        else None
                    )
                    norm_status = status.strip().lower() if isinstance(status, str) else ""
                    is_terminal = norm_status in ("completed", "error", "cancelled", "canceled", "failed")
                    if (
                        not completed_at
                        and not is_terminal
                        and sec is not None
                        and (now_sec - sec) < 1800.0
                    ):
                        saw_in_flight = True
                        continue
                    model = model_id.strip() if isinstance(model_id, str) and model_id.strip() else None
                    provider = attribute_zcode_provider(model, provider_id if isinstance(provider_id, str) else None)
                    explicit_non_overlapping = (
                        computed > 0 and (raw_cr + raw_cw) > 0 and computed == raw_in + out + raw_cr + raw_cw
                    )
                    is_openai = (
                        provider != "claude"
                        and not explicit_non_overlapping
                        and raw_in >= raw_cr + raw_cw
                        and (computed == 0 or computed == raw_in + out or computed == raw_in + out + reasoning)
                    )
                    if is_openai:
                        cr = min(raw_cr, raw_in)
                        cw = min(raw_cw, max(0, raw_in - cr))
                        inp = max(0, raw_in - cr - cw)
                    else:
                        inp = raw_in
                        cr = raw_cr
                        cw = raw_cw
                    total = inp + out + cr + cw
                    ts = (
                        datetime.datetime.fromtimestamp(sec, tz=datetime.timezone.utc).strftime(
                            "%Y-%m-%dT%H:%M:%S.%f"
                        )[:-3]
                        + "Z"
                        if sec is not None
                        else None
                    )
                    if total > 0 and ts and provider and rid:
                        pending_events.append(
                            {
                                "sourceId": f"{host}:zcode:{rid}",
                                "host": host,
                                "provider": provider,
                                "timestamp": ts,
                                "model": model,
                                "project": normalize_project(directory),
                                "inputTokens": inp,
                                "outputTokens": out,
                                "cacheReadTokens": cr,
                                "cacheWriteTokens": cw,
                                "reasoningTokens": reasoning,
                                "totalTokens": total,
                            }
                        )
                        if len(pending_events) >= BATCH_SIZE:
                            flush_pending()
                    if not saw_in_flight:
                        committed_rowid = int(rowid)
                pending_bookmarks[key] = {
                    "offset": committed_rowid,
                    "mtimeMs": 0 if saw_in_flight else mtime_ms,
                    "fileSize": total_size,
                }
                if len(pending_events) >= BATCH_SIZE:
                    flush_pending()

    flush_pending()
    return files_scanned, total_sent, total_inserted, total_updated


def main() -> int:
    ap = argparse.ArgumentParser(description="Push local LLM token usage to quota-watch daemon")
    ap.add_argument(
        "--endpoint",
        default=os.environ.get("QUOTA_WATCH_INGEST_URL", ""),
        help="Target quota-watch /tokens/ingest HTTPS URL (or set QUOTA_WATCH_INGEST_URL)",
    )
    ap.add_argument(
        "--ca-file",
        default=None,
        help="Path to quota-watch CA PEM (default ~/.config/quota-watch/ca.crt)",
    )
    ap.add_argument(
        "--no-verify-hostname",
        action="store_true",
        help="Verify CA signature & validity without IP SAN hostname check (for Tailscale IP endpoints)",
    )
    ap.add_argument("--host", default=None, help="Override canonical host name")
    ap.add_argument("--state", default=str(DEFAULT_STATE_PATH), help="Bookmark state file path")
    ap.add_argument("--dry-run", action="store_true", help="Parse locally without pushing")
    ap.add_argument(
        "--soft-offline",
        action="store_true",
        help="Exit 0 when MacBook-Pro daemon is unreachable (normal while laptop sleeps)",
    )
    args = ap.parse_args()

    host = canonical_host(args.host)
    endpoint = args.endpoint.strip()
    if not args.dry_run and not endpoint:
        print(
            "ERROR: --endpoint or QUOTA_WATCH_INGEST_URL is required (e.g. https://<host>:3737/tokens/ingest)",
            file=sys.stderr,
        )
        return 2

    token = "" if args.dry_run else resolve_auth_token()
    try:
        ca_file = resolve_ca_file(args.ca_file)
    except ValueError as err:
        print(f"ERROR: {err}", file=sys.stderr)
        return 2
    cert_pin = resolve_cert_pin()
    if cert_pin and not re.fullmatch(r"[0-9a-f]{64}", cert_pin):
        print("ERROR: QUOTA_WATCH_CERT_SHA256 must be a 64-character hex SHA-256 fingerprint", file=sys.stderr)
        return 2

    if not args.dry_run and args.no_verify_hostname and not ca_file and not cert_pin:
        print(
            "ERROR: --no-verify-hostname requires --ca-file (~/.config/quota-watch/ca.crt) or QUOTA_WATCH_CERT_SHA256",
            file=sys.stderr,
        )
        return 2

    try:
        scanned, sent, inserted, updated = collect_and_push(
            endpoint=endpoint,
            token=token,
            ca_file=ca_file,
            cert_sha256=cert_pin,
            verify_hostname=not args.no_verify_hostname,
            host=host,
            state_path=Path(args.state),
            dry_run=args.dry_run,
        )
        print(
            f"quota-watch-tokens ({host}): scanned={scanned} sent={sent} inserted={inserted} updated={updated}"
        )
        return 0
    except ssl.SSLError as err:
        print(f"ERROR TLS: {err}", file=sys.stderr)
        return 1
    except TransportError as err:
        if args.soft_offline:
            print(f"quota-watch-tokens ({host}): daemon unreachable ({err}); will retry next tick")
            return 0
        print(f"ERROR network: {err}", file=sys.stderr)
        return 1
    except Exception as err:
        print(f"ERROR: {err}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
