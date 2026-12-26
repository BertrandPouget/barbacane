"""
Email di servizio (verifica dell'indirizzo, password dimenticata).

Passano dall'API HTTP di Resend: il piano gratuito di Render blocca le porte
SMTP. Serve RESEND_API_KEY, e il dominio di MAIL_FROM va verificato su Resend.
Senza chiave, in locale il link si legge nel log; in produzione i client non
offrono ciò che richiede un'email.
"""

from __future__ import annotations
import html
import json
import logging
import os
import urllib.request

from server.storage import IS_POSTGRES

logger = logging.getLogger("barbacane")

API_KEY = os.environ.get("RESEND_API_KEY", "")
MAIL_FROM = os.environ.get("MAIL_FROM", "Barbacane <noreply@barbacane.quest>")
API_URL = "https://api.resend.com/emails"


def enabled() -> bool:
    return bool(API_KEY) or not IS_POSTGRES


def send(to: str, subject: str, text: str, link: str, button: str) -> bool:
    if not API_KEY:
        if not IS_POSTGRES:
            logger.info("[mail] %s → %s", subject, link)
        return False
    body = {
        "from": MAIL_FROM, "to": [to], "subject": subject, "text": f"{text}\n\n{link}",
        "html": f'<div style="font-family:Georgia,serif;font-size:16px;line-height:1.5;color:#2e1a0c">'
                f"<p>{html.escape(text)}</p>"
                f'<p><a href="{html.escape(link)}" style="display:inline-block;padding:10px 18px;'
                f'background:#e2ab1d;color:#2a1604;text-decoration:none;font-weight:bold">{html.escape(button)}</a></p></div>',
    }
    req = urllib.request.Request(API_URL, data=json.dumps(body).encode(), headers={
        "Authorization": f"Bearer {API_KEY}", "Content-Type": "application/json", "User-Agent": "barbacane"})
    try:
        with urllib.request.urlopen(req, timeout=10):
            return True
    except OSError as e:  # comprende URLError e HTTPError
        logger.error("[mail] Invio non riuscito: %s", e)
        return False
