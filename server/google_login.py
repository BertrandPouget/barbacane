"""
Accesso con Google (OpenID Connect, authorization code con PKCE), senza librerie
e senza script di Google nella pagina: il browser va da Google e torna su
/auth/google/callback. Attivo solo se ci sono GOOGLE_CLIENT_ID e
GOOGLE_CLIENT_SECRET.
"""

from __future__ import annotations
import base64
import hashlib
import json
import logging
import os
import secrets
import time
import urllib.error
import urllib.parse
import urllib.request

from server.accounts import AccountError

logger = logging.getLogger(__name__)

CLIENT_ID = os.environ.get("GOOGLE_CLIENT_ID", "")
CLIENT_SECRET = os.environ.get("GOOGLE_CLIENT_SECRET", "")
AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
TOKEN_URL = "https://oauth2.googleapis.com/token"
_ISSUERS = ("https://accounts.google.com", "accounts.google.com")


def enabled() -> bool:
    return bool(CLIENT_ID and CLIENT_SECRET)


def begin(redirect_uri: str) -> tuple:
    """(indirizzo di Google, segreti da ritrovare al ritorno)"""
    flow = {"state": secrets.token_urlsafe(24), "nonce": secrets.token_urlsafe(24),
            "verifier": secrets.token_urlsafe(48)}
    challenge = base64.urlsafe_b64encode(hashlib.sha256(flow["verifier"].encode()).digest()).rstrip(b"=").decode()
    return AUTH_URL + "?" + urllib.parse.urlencode({
        "client_id": CLIENT_ID, "redirect_uri": redirect_uri, "response_type": "code",
        "scope": "openid email profile", "state": flow["state"], "nonce": flow["nonce"],
        "code_challenge": challenge, "code_challenge_method": "S256", "prompt": "select_account",
    }), flow


def finish(code: str, flow: dict, redirect_uri: str) -> dict:
    """Scambia il codice e ritorna le informazioni confermate da Google."""
    body = urllib.parse.urlencode({
        "code": code, "client_id": CLIENT_ID, "client_secret": CLIENT_SECRET, "redirect_uri": redirect_uri,
        "grant_type": "authorization_code", "code_verifier": flow["verifier"],
    }).encode()
    try:
        with urllib.request.urlopen(urllib.request.Request(TOKEN_URL, data=body), timeout=10) as res:
            id_token = json.load(res)["id_token"]
        payload = id_token.split(".")[1]
        claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
    except (urllib.error.URLError, OSError, KeyError, IndexError, ValueError) as e:
        logger.error("[google] Scambio del codice fallito: %s", e)
        raise AccountError("Google non ha risposto: riprova.")
    # La firma non serve controllarla: il token arriva da Google via TLS in
    # risposta alla nostra richiesta, non dal browser (OpenID Connect, 3.1.3.7).
    if (claims.get("aud") != CLIENT_ID or claims.get("iss") not in _ISSUERS
            or claims.get("nonce") != flow["nonce"] or claims.get("exp", 0) < time.time()):
        logger.error("[google] Token con dati inattesi")
        raise AccountError("Accesso con Google non riuscito: riprova.")
    return claims
