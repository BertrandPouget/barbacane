"""
Account facoltativi: email e password oppure Google. Servono solo a ritrovare le
proprie statistiche; per giocare non occorrono.

- Le password si conservano come scrypt con sale; i token (sessioni, email) solo
  come impronta: chi leggesse il database non potrebbe usarli.
- La sessione è un cookie HttpOnly (server/account_routes.py), quindi il
  JavaScript della pagina non la vede mai. È distinta dal token di partita.
- Un'email non verificata non prova nulla: chi la dimostra sua (Google, link di
  reset) si prende l'account e ogni accesso precedente decade.
"""

from __future__ import annotations
import base64
import hashlib
import hmac
import re
import secrets
import threading
import time
import uuid
from collections import deque
from datetime import datetime, timedelta, timezone
from typing import Deque, Dict, Optional

from server.storage import _now, _q, get_conn

SESSION_DAYS = 90
TOKEN_HOURS = {"verify": 72, "reset": 1}
NAME_MAX = 20
PASSWORD_MIN, PASSWORD_MAX = 8, 128

SCHEMA = (
    """
    CREATE TABLE IF NOT EXISTS accounts (
        account_id      TEXT PRIMARY KEY,
        email           TEXT UNIQUE NOT NULL,
        email_verified  INTEGER NOT NULL DEFAULT 0,
        password_hash   TEXT,
        google_sub      TEXT UNIQUE,
        name            TEXT NOT NULL,
        created_at      TEXT
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS account_sessions (
        token_hash  TEXT PRIMARY KEY,
        account_id  TEXT NOT NULL REFERENCES accounts(account_id),
        expires_at  TEXT NOT NULL
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS account_tokens (
        token_hash  TEXT PRIMARY KEY,
        account_id  TEXT NOT NULL REFERENCES accounts(account_id),
        purpose     TEXT NOT NULL,
        expires_at  TEXT NOT NULL
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_sessions_account ON account_sessions(account_id)",
    "CREATE INDEX IF NOT EXISTS idx_tokens_account ON account_tokens(account_id)",
)


class AccountError(Exception):
    """Errore da mostrare al giocatore."""


class TooManyAttempts(AccountError):
    pass


# ---------------------------------------------------------------------------
# Password
# ---------------------------------------------------------------------------

_SCRYPT = {"n": 2 ** 15, "r": 8, "p": 3}  # ~32 MB per calcolo
_hashing = threading.Semaphore(2)         # il server ha 512 MB: mai troppi insieme


def _scrypt(password: str, salt: bytes, n: int, r: int, p: int) -> bytes:
    with _hashing:
        return hashlib.scrypt(password.encode(), salt=salt, n=n, r=r, p=p, maxmem=64 * 1024 * 1024, dklen=32)


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    key = _scrypt(password, salt, **_SCRYPT)
    b64 = lambda b: base64.b64encode(b).decode()
    return f"scrypt${_SCRYPT['n']}${_SCRYPT['r']}${_SCRYPT['p']}${b64(salt)}${b64(key)}"


def _verify_password(password: str, stored: Optional[str]) -> bool:
    # Senza password salvata il conto si fa lo stesso: il tempo di risposta non
    # deve dire se l'email è registrata.
    _, n, r, p, salt, key = (stored or _DUMMY_HASH).split("$")
    got = _scrypt(password, base64.b64decode(salt), int(n), int(r), int(p))
    return hmac.compare_digest(got, base64.b64decode(key)) and stored is not None


_DUMMY_HASH = f"scrypt${_SCRYPT['n']}${_SCRYPT['r']}${_SCRYPT['p']}${'A' * 22}==${'A' * 43}="


# ---------------------------------------------------------------------------
# Controlli
# ---------------------------------------------------------------------------

_EMAIL = re.compile(r"^[^@\s]+@[^@\s.]+(\.[^@\s.]+)+$")


def clean_email(email: str) -> str:
    email = (email or "").strip().lower()
    if len(email) > 254 or not _EMAIL.match(email):
        raise AccountError("L'indirizzo email non sembra valido.")
    return email


def clean_name(name: str) -> str:
    name = " ".join((name or "").split())[:NAME_MAX].strip()
    if not name:
        raise AccountError("Scegli un nome.")
    return name


def check_password(password: str) -> str:
    if not PASSWORD_MIN <= len(password or "") <= PASSWORD_MAX:
        raise AccountError(f"La password deve avere almeno {PASSWORD_MIN} caratteri.")
    return password


class _Limiter:
    """Tentativi per chiave in una finestra di tempo, in memoria: il server è uno solo."""

    def __init__(self) -> None:
        self._hits: Dict[str, Deque[float]] = {}
        self._lock = threading.Lock()

    def hit(self, key: str, limit: int, seconds: int) -> None:
        now = time.monotonic()
        with self._lock:
            if len(self._hits) > 5000:
                self._hits = {k: q for k, q in self._hits.items() if q and now - q[-1] < 3600}
            q = self._hits.setdefault(key, deque())
            while q and now - q[0] > seconds:
                q.popleft()
            if len(q) >= limit:
                raise TooManyAttempts("Troppi tentativi: riprova tra qualche minuto.")
            q.append(now)

    def forget(self, key: str) -> None:
        with self._lock:
            self._hits.pop(key, None)


limiter = _Limiter()


# ---------------------------------------------------------------------------
# Sessioni e token
# ---------------------------------------------------------------------------

def _digest(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def _in(**delta: float) -> str:
    return (datetime.now(timezone.utc) + timedelta(**delta)).isoformat()


def _open_session(conn, account_id: str) -> str:
    token = secrets.token_urlsafe(32)
    conn.execute(_q("INSERT INTO account_sessions (token_hash, account_id, expires_at) VALUES (?, ?, ?)"),
                 (_digest(token), account_id, _in(days=SESSION_DAYS)))
    return token


def account_for_session(token: Optional[str]) -> Optional[dict]:
    """L'account di una sessione valida, o None. Senza cookie non tocca il database."""
    if not token:
        return None
    with get_conn() as conn:
        row = conn.execute(
            _q("SELECT a.*, s.expires_at FROM account_sessions s JOIN accounts a ON a.account_id = s.account_id"
               " WHERE s.token_hash = ? AND s.expires_at > ?"), (_digest(token), _now())).fetchone()
        if row is None:
            return None
        # Chi torna spesso non deve rientrare mai: scadenza rinnovata, ma non a ogni richiesta
        if row["expires_at"] < _in(days=SESSION_DAYS - 7):
            conn.execute(_q("UPDATE account_sessions SET expires_at = ? WHERE token_hash = ?"),
                         (_in(days=SESSION_DAYS), _digest(token)))
        return dict(row)


def close_session(token: Optional[str]) -> None:
    if token:
        with get_conn() as conn:
            conn.execute(_q("DELETE FROM account_sessions WHERE token_hash = ?"), (_digest(token),))


def _revoke(conn, account_id: str, keep: Optional[str] = None) -> None:
    """Chiude le sessioni dell'account e annulla i link mandati per email."""
    conn.execute(_q("DELETE FROM account_sessions WHERE account_id = ? AND token_hash <> ?"),
                 (account_id, _digest(keep) if keep else ""))
    conn.execute(_q("DELETE FROM account_tokens WHERE account_id = ?"), (account_id,))


def new_email_token(account_id: str, purpose: str) -> str:
    token = secrets.token_urlsafe(32)
    with get_conn() as conn:
        conn.execute(_q("DELETE FROM account_tokens WHERE account_id = ? AND purpose = ?"), (account_id, purpose))
        conn.execute(_q("INSERT INTO account_tokens (token_hash, account_id, purpose, expires_at) VALUES (?, ?, ?, ?)"),
                     (_digest(token), account_id, purpose, _in(hours=TOKEN_HOURS[purpose])))
    return token


def _use_email_token(conn, token: str, purpose: str) -> str:
    row = conn.execute(
        _q("SELECT account_id FROM account_tokens WHERE token_hash = ? AND purpose = ? AND expires_at > ?"),
        (_digest(token or ""), purpose, _now())).fetchone()
    if row is None:
        raise AccountError("Il link non è più valido: chiedine uno nuovo.")
    conn.execute(_q("DELETE FROM account_tokens WHERE token_hash = ?"), (_digest(token),))
    return row["account_id"]


def purge_expired(conn) -> None:
    for table in ("account_sessions", "account_tokens"):
        conn.execute(_q(f"DELETE FROM {table} WHERE expires_at < ?"), (_now(),))


# ---------------------------------------------------------------------------
# Account
# ---------------------------------------------------------------------------

def public_view(account: Optional[dict]) -> Optional[dict]:
    """Ciò che il client può sapere del proprio account."""
    if account is None:
        return None
    return {"name": account["name"], "email": account["email"], "email_verified": bool(account["email_verified"]),
            "has_password": bool(account["password_hash"]), "has_google": bool(account["google_sub"])}


def find_by_email(email: str) -> Optional[dict]:
    with get_conn() as conn:
        row = conn.execute(_q("SELECT * FROM accounts WHERE email = ?"), (email,)).fetchone()
        return dict(row) if row else None


def _insert(conn, email: str, name: str, password_hash: Optional[str], google_sub: Optional[str]) -> Optional[str]:
    """Id del nuovo account, o None se l'email è già registrata."""
    account_id = uuid.uuid4().hex
    done = conn.execute(
        _q("INSERT INTO accounts (account_id, email, email_verified, password_hash, google_sub, name, created_at)"
           " VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (email) DO NOTHING"),
        (account_id, email, int(google_sub is not None), password_hash, google_sub, name, _now()))
    return account_id if done.rowcount == 1 else None


def register(email: str, password: str, name: str) -> tuple:
    """(token di sessione, account_id)"""
    email, name = clean_email(email), clean_name(name)
    hashed = hash_password(check_password(password))
    with get_conn() as conn:
        account_id = _insert(conn, email, name, hashed, None)
        if account_id is None:
            raise AccountError("Questa email ha già un account: accedi.")
        return _open_session(conn, account_id), account_id


def login(email: str, password: str) -> str:
    account = find_by_email(clean_email(email))
    if not _verify_password((password or "")[:PASSWORD_MAX], account and account["password_hash"]):
        raise AccountError("Email o password non corrette.")
    with get_conn() as conn:
        return _open_session(conn, account["account_id"])


def google_login(sub: str, email: str, email_verified: bool, name: str) -> str:
    """Entra con l'identità confermata da Google, creando l'account se serve."""
    if not sub or not email_verified:
        raise AccountError("Google non ha confermato la tua email.")
    email = clean_email(email)
    with get_conn() as conn:
        row = conn.execute(_q("SELECT account_id FROM accounts WHERE google_sub = ?"), (sub,)).fetchone()
        if row:
            return _open_session(conn, row["account_id"])
        account_id = _insert(conn, email, clean_name(name or email.split("@")[0]), None, sub)
        if account_id is None:
            old = conn.execute(_q("SELECT * FROM accounts WHERE email = ?"), (email,)).fetchone()
            if old["google_sub"]:
                raise AccountError("Questa email è già collegata a un altro account Google.")
            account_id = old["account_id"]
            conn.execute(_q("UPDATE accounts SET google_sub = ?, email_verified = 1 WHERE account_id = ?"),
                         (sub, account_id))
            if not old["email_verified"]:
                # Forse l'aveva registrata qualcun altro: la sua password non vale più
                conn.execute(_q("UPDATE accounts SET password_hash = NULL WHERE account_id = ?"), (account_id,))
                _revoke(conn, account_id)
        return _open_session(conn, account_id)


def rename(account_id: str, name: str) -> None:
    with get_conn() as conn:
        conn.execute(_q("UPDATE accounts SET name = ? WHERE account_id = ?"), (clean_name(name), account_id))


def change_password(account: dict, current: str, new: str, session: str) -> None:
    """Cambia la password (o la mette, a chi è entrato con Google) e chiude gli altri accessi."""
    if account["password_hash"] and not _verify_password(current or "", account["password_hash"]):
        raise AccountError("La password attuale non è corretta.")
    hashed = hash_password(check_password(new))
    with get_conn() as conn:
        conn.execute(_q("UPDATE accounts SET password_hash = ? WHERE account_id = ?"), (hashed, account["account_id"]))
        _revoke(conn, account["account_id"], keep=session)


def reset_password(token: str, new: str) -> str:
    """Nuova password col link ricevuto per email; ritorna una sessione aperta."""
    hashed = hash_password(check_password(new))
    with get_conn() as conn:
        account_id = _use_email_token(conn, token, "reset")
        conn.execute(_q("UPDATE accounts SET password_hash = ?, email_verified = 1 WHERE account_id = ?"),
                     (hashed, account_id))
        _revoke(conn, account_id)
        return _open_session(conn, account_id)


def verify_email(token: str) -> None:
    with get_conn() as conn:
        account_id = _use_email_token(conn, token, "verify")
        conn.execute(_q("UPDATE accounts SET email_verified = 1 WHERE account_id = ?"), (account_id,))


def delete_account(account: dict, password: str) -> None:
    from server import stats
    if account["password_hash"] and not _verify_password(password or "", account["password_hash"]):
        raise AccountError("La password non è corretta.")
    with get_conn() as conn:
        stats.forget_account(conn, account["account_id"])
        _revoke(conn, account["account_id"])
        conn.execute(_q("DELETE FROM accounts WHERE account_id = ?"), (account["account_id"],))
