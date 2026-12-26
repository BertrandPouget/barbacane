"""
Endpoint REST degli account e delle statistiche.

Gli endpoint sono `def` e non `async def`: password, Google ed email bloccano, e
così FastAPI li esegue in un thread senza fermare le partite in corso.
"""

from __future__ import annotations
import json
import os
from typing import List, Optional
from urllib.parse import urlsplit

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request, Response
from fastapi.responses import RedirectResponse
from pydantic import BaseModel

from server import accounts, google_login, mailer, stats
from server.accounts import AccountError, TooManyAttempts, limiter

router = APIRouter()

COOKIE = "barb_account"
_FLOW_COOKIE = "barb_google"
_HOUR = 3600


# ---------------------------------------------------------------------------
# Richiesta: sessione, indirizzo, provenienza
# ---------------------------------------------------------------------------

def current_account(request: Request) -> Optional[dict]:
    return accounts.account_for_session(request.cookies.get(COOKIE))


def current_account_id(request: Request) -> Optional[str]:
    account = current_account(request)
    return account["account_id"] if account else None


def _need_account(request: Request) -> dict:
    account = current_account(request)
    if account is None:
        raise HTTPException(401, "Devi prima accedere.")
    return account


def _same_origin(request: Request) -> None:
    """Le modifiche si accettano solo dalle pagine del gioco (oltre a SameSite=Lax)."""
    origin = request.headers.get("origin")
    if origin and urlsplit(origin).netloc != request.headers.get("host"):
        raise HTTPException(403, "Richiesta non valida.")


def _is_https(request: Request) -> bool:
    return request.headers.get("x-forwarded-proto", request.url.scheme).split(",")[0].strip() == "https"


def _base_url(request: Request) -> str:
    """Indirizzo del sito per i link. In produzione non viene mai dall'header
    Host, che chi fa la richiesta può falsificare (finirebbe nelle email)."""
    fixed = os.environ.get("PUBLIC_URL") or ("https://barbacane.quest" if os.environ.get("RENDER") else "")
    return fixed.rstrip("/") or f"{'https' if _is_https(request) else 'http'}://{request.headers.get('host')}"


def _ip(request: Request) -> str:
    forwarded = request.headers.get("x-forwarded-for", "")
    return forwarded.split(",")[0].strip() or (request.client.host if request.client else "?")


def _set_session(request: Request, response: Response, token: str) -> None:
    response.set_cookie(COOKIE, token, max_age=accounts.SESSION_DAYS * 86400, httponly=True,
                        samesite="lax", secure=_is_https(request), path="/")


def _fail(e: AccountError) -> HTTPException:
    return HTTPException(429 if isinstance(e, TooManyAttempts) else 400, str(e))


# ---------------------------------------------------------------------------
# Account
# ---------------------------------------------------------------------------

class Credentials(BaseModel):
    email: str = ""
    password: str = ""
    name: str = ""


class PasswordChange(BaseModel):
    current: str = ""
    password: str = ""


class EmailToken(BaseModel):
    token: str = ""
    password: str = ""


def _me(account: Optional[dict]) -> dict:
    return {"account": accounts.public_view(account), "google": google_login.enabled(), "mail": mailer.enabled()}


@router.get("/account/me")
def api_me(request: Request):
    return _me(current_account(request))


@router.post("/account/register", dependencies=[Depends(_same_origin)])
def api_register(req: Credentials, request: Request, response: Response, tasks: BackgroundTasks):
    try:
        limiter.hit(f"register:{_ip(request)}", 10, _HOUR)
        token, account_id = accounts.register(req.email, req.password, req.name)
    except AccountError as e:
        raise _fail(e)
    _set_session(request, response, token)
    if mailer.enabled():
        tasks.add_task(_send_verify, account_id, accounts.clean_email(req.email), _base_url(request))
    return _me(accounts.account_for_session(token))


def _send_verify(account_id: str, email: str, base: str) -> None:
    link = f"{base}/#verifica={accounts.new_email_token(account_id, 'verify')}"
    mailer.send(email, "Conferma la tua email",
                "Con questo indirizzo è stato creato un account di Barbacane. Se sei stato tu, confermalo; "
                "altrimenti ignora questo messaggio.", link, "Conferma l'email")


@router.post("/account/login", dependencies=[Depends(_same_origin)])
def api_login(req: Credentials, request: Request, response: Response):
    email = req.email.strip().lower()
    mine = f"login:{_ip(request)}:{email}"
    try:
        limiter.hit(f"login:{_ip(request)}", 40, _HOUR // 4)
        limiter.hit(f"login:{email}", 40, _HOUR // 4)
        limiter.hit(mine, 8, _HOUR // 4)
        token = accounts.login(req.email, req.password)
    except AccountError as e:
        raise _fail(e)
    limiter.forget(mine)
    _set_session(request, response, token)
    return _me(accounts.account_for_session(token))


@router.post("/account/logout", dependencies=[Depends(_same_origin)])
def api_logout(request: Request, response: Response):
    accounts.close_session(request.cookies.get(COOKIE))
    response.delete_cookie(COOKIE, path="/")
    return _me(None)


@router.post("/account/name", dependencies=[Depends(_same_origin)])
def api_rename(req: Credentials, request: Request):
    account = _need_account(request)
    try:
        accounts.rename(account["account_id"], req.name)
    except AccountError as e:
        raise _fail(e)
    return _me(current_account(request))


@router.post("/account/password", dependencies=[Depends(_same_origin)])
def api_password(req: PasswordChange, request: Request):
    account = _need_account(request)
    try:
        limiter.hit(f"password:{account['account_id']}", 8, _HOUR // 4)
        accounts.change_password(account, req.current, req.password, request.cookies[COOKIE])
    except AccountError as e:
        raise _fail(e)
    return _me(current_account(request))


@router.post("/account/forgot", dependencies=[Depends(_same_origin)])
def api_forgot(req: Credentials, request: Request, tasks: BackgroundTasks):
    """Risponde sempre allo stesso modo: non deve dire se l'email è registrata."""
    if not mailer.enabled():
        raise HTTPException(503, "Il recupero della password non è disponibile.")
    try:
        email = accounts.clean_email(req.email)
        limiter.hit(f"forgot:{_ip(request)}", 10, _HOUR)
        limiter.hit(f"forgot:{email}", 3, _HOUR)
    except AccountError as e:
        raise _fail(e)
    tasks.add_task(_send_reset, email, _base_url(request))
    return {"ok": True}


def _send_reset(email: str, base: str) -> None:
    account = accounts.find_by_email(email)
    if account:
        link = f"{base}/#reset={accounts.new_email_token(account['account_id'], 'reset')}"
        mailer.send(email, "Una nuova password per Barbacane",
                    "Da qui scegli una nuova password: il link vale un'ora. Se non l'hai chiesto tu, "
                    "ignora questo messaggio.", link, "Scegli la password")


@router.post("/account/reset", dependencies=[Depends(_same_origin)])
def api_reset(req: EmailToken, request: Request, response: Response):
    try:
        limiter.hit(f"token:{_ip(request)}", 20, _HOUR)
        token = accounts.reset_password(req.token, req.password)
    except AccountError as e:
        raise _fail(e)
    _set_session(request, response, token)
    return _me(accounts.account_for_session(token))


@router.post("/account/verify", dependencies=[Depends(_same_origin)])
def api_verify(req: EmailToken, request: Request):
    try:
        limiter.hit(f"token:{_ip(request)}", 20, _HOUR)
        accounts.verify_email(req.token)
    except AccountError as e:
        raise _fail(e)
    return _me(current_account(request))


@router.post("/account/delete", dependencies=[Depends(_same_origin)])
def api_delete(req: Credentials, request: Request, response: Response):
    account = _need_account(request)
    try:
        limiter.hit(f"password:{account['account_id']}", 8, _HOUR // 4)
        accounts.delete_account(account, req.password)
    except AccountError as e:
        raise _fail(e)
    response.delete_cookie(COOKIE, path="/")
    return _me(None)


# ---------------------------------------------------------------------------
# Google
# ---------------------------------------------------------------------------

@router.get("/auth/google/start")
def api_google_start(request: Request, da: str = ""):
    home = "/m" if da == "m" else "/"
    if not google_login.enabled():
        return RedirectResponse(f"{home}#conto=errore", status_code=303)
    url, flow = google_login.begin(f"{_base_url(request)}/auth/google/callback")
    response = RedirectResponse(url, status_code=303)
    response.set_cookie(_FLOW_COOKIE, json.dumps({**flow, "home": home}), max_age=600, httponly=True,
                        samesite="lax", secure=_is_https(request), path="/auth/google")
    return response


@router.get("/auth/google/callback")
def api_google_callback(request: Request, code: str = "", state: str = ""):
    try:
        flow = json.loads(request.cookies.get(_FLOW_COOKIE, ""))
    except ValueError:
        flow = {}
    home = "/m" if flow.get("home") == "/m" else "/"
    session = None
    if code and state and state == flow.get("state"):
        try:
            who = google_login.finish(code, flow, f"{_base_url(request)}/auth/google/callback")
            session = accounts.google_login(who.get("sub", ""), who.get("email", ""),
                                            bool(who.get("email_verified")), who.get("given_name") or who.get("name", ""))
        except AccountError:
            pass
    response = RedirectResponse(f"{home}#conto={'ok' if session else 'errore'}", status_code=303)
    response.delete_cookie(_FLOW_COOKIE, path="/auth/google")
    if session:
        _set_session(request, response, session)
    return response


# ---------------------------------------------------------------------------
# Statistiche
# ---------------------------------------------------------------------------

class ClaimedGame(BaseModel):
    game_id: str
    session_token: str


class ClaimRequest(BaseModel):
    games: List[ClaimedGame] = []


@router.get("/stats/cards")
def api_stats_cards():
    return stats.general()


@router.get("/stats/me")
def api_stats_me(request: Request):
    return stats.personal(_need_account(request)["account_id"])


@router.get("/stats/matches")
def api_stats_matches(request: Request, before: Optional[str] = None):
    return stats.matches(_need_account(request)["account_id"], before)


@router.post("/stats/claim", dependencies=[Depends(_same_origin)])
def api_stats_claim(req: ClaimRequest, request: Request):
    account_id = _need_account(request)["account_id"]
    return {"claimed": sum(stats.claim(account_id, g.game_id, g.session_token) for g in req.games[:3])}
