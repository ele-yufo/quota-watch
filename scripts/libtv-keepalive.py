#!/usr/bin/env python3
"""Keep the official libtv CLI login alive.

Why this exists
---------------
LibTV's `usertoken` has a fixed 30-day lifetime and the platform exposes no
refresh endpoint.  A fresh login (phone code / browser) mints a new token; the
CLI's `login web` merely copies whatever token the logged-in browser already
holds.

What this job does (every 12h via launchd)
------------------------------------------
1. Verifies the current CLI token against the member API.
2. Syncs the logged-in Chrome profile's LibTV cookies to the CLI's newest token
   (so a stale browser cookie cannot overwrite a fresher token).
3. Touches the LibTV web session through the official `libtv login web` flow
   (local callback -> logged-in Chrome) and rewrites the credential file.
4. Tracks when the current token was first seen.  At day 27 of a token's life,
   or as soon as the token is rejected, it attempts a real phone-code re-login.
   If the login SMS has been forwarded to this Mac's Messages database (iPhone
   "Text Message Forwarding"), the code is read locally and the login completes
   unattended; otherwise it sends one login SMS and a desktop notification so
   the user can do a one-time manual re-login.
5. Restores the previous credential file if the web flow overwrites it with a
   token that fails verification, unless someone else replaced the file meanwhile.

Secrets are never printed to stdout/stderr/logs; the state file only keeps a
SHA-256 fingerprint of the token.
"""
from __future__ import annotations

import errno
import fcntl
import hashlib
import json
import math
import os
import re
import select
import shutil
import sqlite3
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

HOME = os.path.expanduser("~")
LIBTV_BIN = os.path.join(HOME, ".libtv", "libtv")
CRED_PATH = os.path.join(HOME, ".libtv", "credentials.json")
STATE_DIR = os.path.join(HOME, ".local", "state", "libtv-keepalive")
STATE_PATH = os.path.join(STATE_DIR, "state.json")
LOCK_PATH = os.path.join(STATE_DIR, "lock")
LOG_PATH = os.path.join(STATE_DIR, "keepalive.log")
OPENCLI = "/opt/homebrew/bin/opencli"
OPENCLI_PROFILE = "ruby"
API_HOST = "https://api2.liblib.art"
PHONE_FALLBACK_DAYS = 27
PHONE_RETRY_COOLDOWN_S = 24 * 3600
PHONE_ATTEMPT_TIMEOUT_S = 90
MESSAGES_DB = os.path.join(HOME, "Library", "Messages", "chat.db")
COOKIE_MAX_AGE_S = 400 * 24 * 3600


def utcnow() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def log(message: str) -> None:
    line = f"[{utcnow()}] {message}"
    print(line, file=sys.stderr)
    try:
        os.makedirs(STATE_DIR, exist_ok=True)
        with open(LOG_PATH, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except OSError:
        pass


def load_state() -> dict:
    try:
        with open(STATE_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
            return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def save_state(state: dict) -> None:
    try:
        os.makedirs(STATE_DIR, exist_ok=True)
        tmp = f"{STATE_PATH}.tmp-{os.getpid()}"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(state, f, ensure_ascii=False, indent=2)
        os.replace(tmp, STATE_PATH)
    except OSError as e:
        log(f"state write failed: {e}")


def read_credentials() -> dict:
    try:
        with open(CRED_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
            return data if isinstance(data, dict) else {}
    except Exception as e:
        if os.path.exists(CRED_PATH):
            log(f"credential file unreadable: {e}")
        return {}


def token_fingerprint(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()[:16]


def parse_saved_at(creds: dict) -> float | None:
    raw = creds.get("savedAt")
    if not isinstance(raw, str) or not raw.strip():
        return None
    try:
        return datetime.fromisoformat(raw.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def api_verify(token: str, webid: str | None) -> bool | None:
    """True = token accepted, False = auth rejected, None = network/other error."""
    headers = {"token": token, "x-language": "zh"}
    if webid:
        headers["webid"] = webid
    req = urllib.request.Request(
        f"{API_HOST}/api/www/member/memberPower/list", headers=headers
    )
    try:
        with urllib.request.urlopen(req, timeout=12) as r:
            raw = r.read().decode("utf-8", "ignore")
    except urllib.error.HTTPError as e:
        if e.code in (401, 403):
            log(f"API verify HTTP {e.code} (auth rejected)")
            return False
        log(f"API verify HTTP {e.code} (non-auth error)")
        return None
    except Exception as e:
        log(f"API verify network error: {e}")
        return None
    try:
        body = json.loads(raw or "{}")
    except ValueError:
        log("API verify returned non-JSON body")
        return None
    if not isinstance(body, dict):
        log("API verify returned unexpected body shape")
        return None
    code = body.get("code")
    if code == 0:
        return True
    if code in (401, 10001):
        log(f"API verify rejected token: code={code} msg={body.get('msg')!r}")
        return False
    log(f"API verify non-auth business error: code={code} msg={body.get('msg')!r}")
    return None


def api_mobile(token: str, webid: str | None) -> str | None:
    headers = {
        "token": token,
        "x-language": "zh",
        "Content-Type": "application/json",
        "Referer": "https://www.liblib.art/",
        "Origin": "https://www.liblib.art",
    }
    if webid:
        headers["webid"] = webid
    req = urllib.request.Request(
        f"{API_HOST}/api/www/user/getUserInfo",
        data=b"null",
        headers=headers,
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=12) as r:
            body = json.loads(r.read().decode("utf-8", "ignore") or "{}")
        data = body.get("data") if isinstance(body, dict) else None
        mobile = data.get("mobile") if isinstance(data, dict) else None
        return mobile if isinstance(mobile, str) and mobile else None
    except Exception:
        return None


def run_opencli(*args: str, timeout: int = 45) -> dict | None:
    try:
        proc = subprocess.run(
            [OPENCLI, "browser", *args],
            capture_output=True,
            text=True,
            timeout=timeout,
        )
    except Exception as e:
        log(f"opencli {args[0]} failed: {e}")
        return None
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout).strip().replace("\n", " ")[:300]
        log(f"opencli {args[0]} rc={proc.returncode}: {detail}")
        return None
    try:
        parsed = json.loads(proc.stdout)
        if not parsed.get("ok"):
            log(f"opencli {args[0]} not ok: {str(parsed.get('error'))[:200]}")
            return None
        data = parsed.get("data")
        return data if isinstance(data, dict) else {"value": data}
    except Exception:
        return {"value": proc.stdout.strip()}


def close_session(session: str) -> None:
    try:
        subprocess.run(
            [OPENCLI, "browser", "finish", "--close", "--session", session],
            capture_output=True,
            text=True,
            timeout=20,
        )
    except Exception:
        pass


def open_page(url: str, session_prefix: str) -> str | None:
    """Open a fresh background tab, retrying through opencli's transient stale_page."""
    for attempt in range(3):
        session = f"{session_prefix}-{attempt}-{int(time.time() * 1000)}"
        opened = run_opencli(
            "open",
            url,
            "--session",
            session,
            "--profile",
            OPENCLI_PROFILE,
            "--window",
            "background",
            "--fresh",
        )
        if opened is not None:
            return session
        time.sleep(0.8)
    return None


def set_cookie_on_static_page(
    url: str,
    session_prefix: str,
    token: str,
    cookies: list[tuple[str, str | None, str | None]],
) -> bool:
    """Write cookies on a static same-origin document (no app JS to race us).

    Each entry is (name, domain, clear_domain).  `clear_domain` expires an old
    duplicate cookie on that parent domain before writing the fresh one.
    """
    session = open_page(url, session_prefix)
    if session is None:
        return False
    attrs = (
        f"path=/; secure; samesite=lax; max-age={COOKIE_MAX_AGE_S}"
    )
    ok = True
    try:
        for name, domain, clear_domain in cookies:
            if clear_domain:
                # Remove a duplicate cookie on the parent domain from older
                # manual syncs; otherwise document.cookie carries both values.
                js = (
                    f"(()=>{{document.cookie='{name}=; path=/; domain={clear_domain};"
                    f" max-age=0; secure; samesite=lax'; return true;}})()"
                )
                run_opencli("eval", js, "--session", session, timeout=30)
            scope = f"; domain={domain}" if domain else ""
            js = (
                f"(()=>{{document.cookie='{name}={token}; {attrs}{scope}';"
                f"return true;}})()"
            )
            res = run_opencli("eval", js, "--session", session, timeout=30)
            if (res.get("value") if isinstance(res, dict) else None) is not True:
                log(f"cookie write {name} on {url} failed")
                ok = False
        names = sorted({n for n, _, _ in cookies})
        for name in names:
            js = (
                f"(()=>{{const vals=document.cookie.split('; ').filter(c=>c.startsWith('{name}='))"
                f".map(c=>c.slice({len(name) + 1}));"
                f"return vals.length>0 && vals.every(v=>v==='{token}');}})()"
            )
            res = run_opencli("eval", js, "--session", session, timeout=30)
            value = res.get("value") if isinstance(res, dict) else None
            if value is not True:
                log(f"cookie sync {name} on {url} did not verify")
                ok = False
    finally:
        close_session(session)
    return ok


def sync_browser_cookies(token: str) -> bool:
    """Point the logged-in Chrome profile at the CLI's newest token."""
    ok_libtv = set_cookie_on_static_page(
        "https://www.libtv.com/robots.txt",
        "libtv-ka-sync",
        token,
        [("usertoken", None, None)],
    )
    ok_liblib = set_cookie_on_static_page(
        "https://www.liblib.art/robots.txt",
        "libtv-ka-sync2",
        token,
        [
            ("usertoken", None, ".liblib.art"),  # host-only; clear old .liblib.art copy
            ("usertoken_online", ".liblib.art", None),
        ],
    )
    return ok_libtv and ok_liblib


def web_login_via_chrome() -> tuple[bool, dict]:
    """Run official `libtv login web` and finish its callback in logged-in Chrome.

    Returns (ok, fresh credentials dict read from disk).
    """
    session = None
    try:
        proc = subprocess.Popen(
            [LIBTV_BIN, "login", "web"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            bufsize=0,
        )
    except Exception as e:
        log(f"cannot start libtv login web: {e}")
        return False, {}
    link = None
    buf = b""
    deadline = time.time() + 10
    try:
        stderr = proc.stderr
        if stderr is None:
            log("libtv login web produced no stderr pipe")
            proc.kill()
            proc.wait(timeout=3)
            return False, {}
        fd = stderr.fileno()
        while time.time() < deadline:
            ready, _, _ = select.select([fd], [], [], 0.3)
            if ready:
                try:
                    chunk = os.read(fd, 4096)
                except OSError:
                    chunk = b""
                if not chunk:
                    if proc.poll() is not None:
                        break
                    continue
                buf += chunk
                text = buf.decode("utf-8", "ignore")
                m = re.search(r"https://\S+callback_url=\S+", text)
                if m:
                    link = m.group(0)
                    break
            elif proc.poll() is not None:
                break
        if not link:
            log("libtv login web did not print a callback link")
            proc.kill()
            proc.wait(timeout=3)
            return False, {}
        session = open_page(link, "libtv-ka-login")
        if session is None:
            log("opencli could not open the libtv login link")
            proc.kill()
            proc.wait(timeout=3)
            return False, {}
        try:
            proc.wait(timeout=40)
        except subprocess.TimeoutExpired:
            log("libtv login web timed out waiting for callback (browser may not be logged in)")
            proc.kill()
            proc.wait(timeout=3)
            return False, {}
        if proc.returncode != 0:
            log(f"libtv login web exited {proc.returncode}")
            return False, {}
        return True, read_credentials()
    finally:
        if session:
            close_session(session)


def read_messages_since(max_rowid: int, since_epoch: float) -> tuple[list[str], str | None]:
    """Return (decoded SMS texts newer than max_rowid, error-if-DB-unreadable)."""
    if not os.path.exists(MESSAGES_DB):
        return [], "Messages database not found"
    texts: list[str] = []
    try:
        con = sqlite3.connect(f"file:{MESSAGES_DB}?mode=ro", uri=True, timeout=5)
        try:
            rows = con.execute(
                "select ROWID, date, service, is_from_me, coalesce(text,''), coalesce(attributedBody,'') "
                "from message where ROWID > ? and coalesce(is_from_me,0)=0 order by ROWID asc",
                (max_rowid,),
            ).fetchall()
        finally:
            con.close()
    except Exception as e:
        return [], str(e)
    for _rowid, raw_date, service, _is_from_me, text, attributed in rows:  # noqa: B007
        if service not in (None, "SMS", "RCS", "iMessage"):
            continue
        # macOS message.date: nanoseconds since 2001-01-01 (newer), old rows seconds.
        epoch = 978307200 + (raw_date / 1e9 if raw_date and raw_date > 1e11 else float(raw_date or 0))
        if epoch < since_epoch - 30:
            continue
        if text:
            texts.append(str(text))
        elif attributed:
            blob = attributed.encode("utf-8", "ignore") if isinstance(attributed, str) else bytes(attributed)
            texts.append(blob.decode("utf-8", "ignore"))
    return texts, None


def extract_login_code(texts: list[str]) -> str | None:
    for text in texts:
        if not text or "验证码" not in text:
            continue
        m = re.search(r"验证码\D{0,12}(\d{6})(?!\d)", text)
        if m:
            return m.group(1)
    return None


def latest_message_rowid() -> int:
    try:
        con = sqlite3.connect(f"file:{MESSAGES_DB}?mode=ro", uri=True, timeout=5)
        try:
            row = con.execute("select coalesce(max(ROWID),0) from message").fetchone()
            return int(row[0]) if row else 0
        finally:
            con.close()
    except Exception:
        return 0


def try_phone_login(mobile: str) -> bool:
    """Send an SMS login code, read it from forwarded Messages, finish login."""
    before_rowid = latest_message_rowid()
    sent_at = time.time()
    log(f"sending LibTV login SMS to {mobile[:3]}****{mobile[-4:]}")
    try:
        send = subprocess.run(
            [LIBTV_BIN, "login", "phone", "-p", mobile],
            capture_output=True,
            text=True,
            timeout=30,
        )
    except Exception as e:
        log(f"login phone send failed: {e}")
        return False
    if send.returncode != 0:
        detail = (send.stderr or send.stdout).strip().replace("\n", " ")[:200]
        log(f"login phone send rc={send.returncode}: {detail}")
        return False
    deadline = time.time() + PHONE_ATTEMPT_TIMEOUT_S
    last_quiet_log = 0.0
    tried: set[str] = set()
    db_error: str | None = None
    while time.time() < deadline:
        time.sleep(2)
        texts, db_error = read_messages_since(before_rowid, sent_at)
        code = extract_login_code(texts)
        if code and code not in tried:
            tried.add(code)
            log("login code received via Messages forwarding")
            try:
                done = subprocess.run(
                    [LIBTV_BIN, "login", "phone", "-p", mobile, "-c", code],
                    capture_output=True,
                    text=True,
                    timeout=30,
                )
            except Exception as e:
                log(f"login phone submit failed: {e}")
                continue
            if done.returncode == 0:
                creds = read_credentials()
                token = creds.get("usertoken")
                if isinstance(token, str) and token and api_verify(token, creds.get("webid")) is True:
                    log("phone re-login succeeded")
                    return True
                log("phone re-login returned a token that failed verification")
            else:
                detail = (done.stderr or done.stdout).strip().replace("\n", " ")[:200]
                log(f"login phone submit rc={done.returncode}: {detail}")
        if time.time() - last_quiet_log > 30:
            last_quiet_log = time.time()
            if db_error:
                log(f"Messages DB unreadable (Full Disk Access likely missing for launchd python): {db_error[:160]}")
            else:
                log("waiting for the login SMS to be forwarded to this Mac…")
    if db_error:
        log("phone login aborted: Messages DB unreadable under this process")
    else:
        log("timed out waiting for SMS forwarding (iPhone Text Message Forwarding appears off)")
    return False


def notify_user(message: str) -> None:
    safe = message.replace('"', "'").replace("\n", " ")
    try:
        subprocess.run(
            ["/usr/bin/osascript", "-e", f'display notification "{safe}" with title "LibTV 登录保活"'],
            capture_output=True,
            text=True,
            timeout=10,
        )
    except Exception:
        pass


def backup_creds() -> str:
    backup = f"{CRED_PATH}.ka-bak-{os.getpid()}"
    try:
        shutil.copy2(CRED_PATH, backup)
        os.chmod(backup, 0o600)
        return backup
    except Exception as e:
        log(f"credential backup failed: {e}")
        return ""


def cleanup_backup(backup: str) -> None:
    if not backup:
        return
    try:
        os.remove(backup)
    except OSError:
        pass


def restore_creds_if_safe(backup: str, known_bad_tokens: set[str]) -> None:
    """Restore only when nobody else replaced credentials with a different token."""
    if not backup:
        return
    current = read_credentials().get("usertoken")
    if isinstance(current, str) and current and current not in known_bad_tokens:
        log("credentials changed externally while web login ran; keeping the newer file")
        return
    try:
        shutil.copy2(backup, CRED_PATH)
        log("restored previous credential file after failed web refresh")
    except Exception as e:
        log(f"credential restore failed: {e}")


def main() -> int:
    try:
        os.makedirs(STATE_DIR, exist_ok=True)
    except OSError:
        pass
    lock_file = None
    try:
        lock_file = open(LOCK_PATH, "w", encoding="utf-8")
        fcntl.flock(lock_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError as e:
        if e.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
            log("another keepalive run is already active; skipping")
            return 0
        log(f"lock setup failed: {e}; continuing without lock")

    try:
        return run_once()
    finally:
        if lock_file is not None:
            try:
                fcntl.flock(lock_file, fcntl.LOCK_UN)
                lock_file.close()
            except OSError:
                pass


def run_once() -> int:
    state = load_state()
    creds = read_credentials()
    token = creds.get("usertoken")
    if not isinstance(token, str) or not token:
        log("no LibTV token in ~/.libtv/credentials.json; nothing to do")
        notify_user("找不到 LibTV 登录凭据，请运行 libtv login web")
        return 1
    webid = creds.get("webid") if isinstance(creds.get("webid"), str) else None
    fingerprint = token_fingerprint(token)
    now = time.time()

    if state.get("tokenFingerprint") != fingerprint:
        anchor = parse_saved_at(creds)
        state["tokenFingerprint"] = fingerprint
        state["firstSeenAt"] = anchor if (anchor is not None and anchor <= now) else now
        state.pop("phoneAttemptedAt", None)
        mobile = api_mobile(token, webid)
        if mobile:
            state["mobile"] = mobile
    else:
        first_seen = state.get("firstSeenAt")
        if not isinstance(first_seen, (int, float)) or not math.isfinite(float(first_seen)):
            anchor = parse_saved_at(creds)
            state["firstSeenAt"] = anchor if (anchor is not None and anchor <= now) else now
            log("state firstSeenAt was missing/invalid; re-anchored from credential savedAt")

    valid = api_verify(token, webid)
    if valid is None:
        save_state(state)
        log("network/API unavailable; keepalive skipped this cycle")
        return 0

    last_error: str | None = None
    token_valid_now: bool | None = valid

    if valid:
        synced = sync_browser_cookies(token)
        if not synced:
            last_error = "browser cookie sync incomplete"
            log("browser cookie sync incomplete; skipping web refresh to avoid stale-token overwrite")
            save_state(state)
            token_valid_now = True
        else:
            backup = backup_creds()
            try:
                ok, new_creds = web_login_via_chrome()
                new_token = new_creds.get("usertoken") if isinstance(new_creds.get("usertoken"), str) else None
                new_webid = new_creds.get("webid") if isinstance(new_creds.get("webid"), str) else webid
                new_valid = api_verify(new_token, new_webid) if (ok and new_token) else False
                if new_valid is True:
                    new_fp = token_fingerprint(new_token)
                    if new_fp != fingerprint:
                        log("web session rotated the token; tracking the new login")
                        state["tokenFingerprint"] = new_fp
                        state["firstSeenAt"] = now
                        state.pop("phoneAttemptedAt", None)
                        fingerprint = new_fp
                        token = new_token
                        webid = new_webid
                        mobile = api_mobile(token, webid)
                        if mobile:
                            state["mobile"] = mobile
                    state["lastSuccessAt"] = now
                    state.pop("lastError", None)
                    log("keepalive ok: token valid, browser synced, web session touched")
                    token_valid_now = True
                elif new_valid is False:
                    last_error = "web login wrote a token that failed verification"
                    log("web login produced an unverified token; restoring previous credentials")
                    restore_creds_if_safe(backup, {token, new_token or ""})
                    token_valid_now = True
                else:
                    last_error = "web login verification hit a network error"
                    log("web login completed but verification hit a network/API error; kept credentials")
                    token_valid_now = None
            finally:
                cleanup_backup(backup)
    else:
        log("CLI token rejected by API; attempting browser re-login")
        backup = backup_creds()
        try:
            ok, new_creds = web_login_via_chrome()
            new_token = new_creds.get("usertoken") if isinstance(new_creds.get("usertoken"), str) else None
            new_webid = new_creds.get("webid") if isinstance(new_creds.get("webid"), str) else webid
            new_valid = api_verify(new_token, new_webid) if (ok and new_token) else False
            if new_valid is True:
                new_fp = token_fingerprint(new_token)
                state["tokenFingerprint"] = new_fp
                state["firstSeenAt"] = now
                state.pop("phoneAttemptedAt", None)
                state["lastSuccessAt"] = now
                state.pop("lastError", None)
                token = new_token
                webid = new_webid
                fingerprint = new_fp
                mobile = api_mobile(token, webid)
                if mobile:
                    state["mobile"] = mobile
                log("recovered expired CLI token from browser session")
                token_valid_now = True
            elif new_valid is False:
                last_error = "token rejected and browser re-login failed"
                log("token rejected and browser re-login failed")
                restore_creds_if_safe(backup, {token, new_token or ""})
                token_valid_now = False
            else:
                last_error = "token rejected; browser re-login verification hit a network error"
                log("token rejected; browser re-login verification was inconclusive (network/API error)")
                token_valid_now = False
        finally:
            cleanup_backup(backup)

    if last_error:
        state["lastError"] = last_error

    first_seen = state.get("firstSeenAt")
    age_days = (now - float(first_seen)) / 86400.0 if isinstance(first_seen, (int, float)) else 0.0
    needs_phone = token_valid_now is False or age_days >= PHONE_FALLBACK_DAYS
    last_attempt = state.get("phoneAttemptedAt")
    cooldown_ok = not isinstance(last_attempt, (int, float)) or (now - float(last_attempt)) >= PHONE_RETRY_COOLDOWN_S

    if needs_phone and cooldown_ok:
        mobile = state.get("mobile") or api_mobile(token, webid)
        if mobile:
            state["mobile"] = mobile
            state["phoneAttemptedAt"] = now
            log(f"token is {age_days:.1f} days old / valid={token_valid_now}; attempting phone re-login")
            if try_phone_login(mobile):
                creds = read_credentials()
                token = creds.get("usertoken") if isinstance(creds.get("usertoken"), str) else token
                webid = creds.get("webid") if isinstance(creds.get("webid"), str) else webid
                fingerprint = token_fingerprint(token)
                state["tokenFingerprint"] = fingerprint
                state["firstSeenAt"] = time.time()
                state.pop("phoneAttemptedAt", None)
                state.pop("lastError", None)
                state["lastSuccessAt"] = time.time()
                sync_browser_cookies(token)
                log("automatic phone re-login complete; token reset to day 0")
                token_valid_now = True
            else:
                notify_user(
                    "LibTV 登录即将到期或已失效，自动读取短信验证码失败；请运行 libtv login web 重新登录。"
                )
                log("automatic phone re-login failed; user notified for one-time manual login")
        else:
            notify_user("LibTV 登录即将到期或已失效，且找不到账号手机号；请手动运行 libtv login web。")
            log("phone fallback unavailable: no cached mobile number")
    elif needs_phone and not cooldown_ok:
        log("phone re-login recently attempted; waiting for retry cooldown")
        if token_valid_now is False:
            notify_user("LibTV 登录已失效，请运行 libtv login web 重新登录。")

    if token_valid_now is True and not last_error:
        state["lastSuccessAt"] = now
        state.pop("lastError", None)
    save_state(state)

    if token_valid_now is True:
        return 0
    final = api_verify(token, webid)
    if final is False:
        log("final verification: LibTV token is not valid")
        return 1
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # noqa: BLE001 — launchd job must always exit cleanly and log
        log(f"unexpected failure: {exc}")
        sys.exit(1)
