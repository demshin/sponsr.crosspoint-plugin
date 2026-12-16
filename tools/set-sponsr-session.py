"""Проверяет сессию Sponsr и сохраняет её в секрет SPONSR_SESSION указанного Worker.

Запись: python3 tools/set-sponsr-session.py --name ИМЯ_WORKER
Только проверка: python3 tools/set-sponsr-session.py --check-only
"""

import argparse
from email.utils import parsedate_to_datetime
import getpass
from http.cookies import CookieError, SimpleCookie
import json
from pathlib import Path
import re
import subprocess
import sys
import time
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, Request, build_opener
import warnings


API = "https://sponsr.ru/api/v2"
WORKER = Path(__file__).resolve().parents[1] / "worker"
# Cloudflare Worker names: lowercase letters, digits and inner hyphens, up to 63 chars.
# A leading hyphen is rejected so the name can never be read as a Wrangler flag.
WORKER_NAME = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, response, code, message, headers, newurl):
        return None


def valid_cookie(value):
    return re.fullmatch(r"[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+", value) is not None


def updated_cookie(headers, original):
    for header in headers.get_all("Set-Cookie", []):
        try:
            updated = SimpleCookie(header).get("SESS")
            if not updated or not valid_cookie(updated.value) or updated.value.lower() == "deleted":
                continue
            if updated["max-age"]:
                if int(updated["max-age"]) <= 0:
                    continue
            elif updated["expires"] and parsedate_to_datetime(updated["expires"]).timestamp() <= time.time():
                continue
            return updated.value
        except (CookieError, ValueError, OverflowError):
            continue
    return original


def validate_session(opener, cookie):
    refresh = Request(
        API + "/auth/refresh-token",
        headers={"Cookie": "SESS=" + cookie, "Accept": "application/json"},
    )
    with opener.open(refresh, timeout=15) as response:
        token = json.load(response).get("data", {}).get("access_token")
        cookie = updated_cookie(response.headers, cookie)
    if not isinstance(token, str) or not token:
        raise ValueError("Sponsr did not return an access token")

    subscriptions = Request(
        API + "/content/projects/subscribed?withoutPagination=true",
        headers={"Authorization": "Bearer " + token, "Accept": "application/json"},
    )
    with opener.open(subscriptions, timeout=15) as response:
        if not isinstance(json.load(response).get("list"), list):
            raise ValueError("Sponsr did not return a subscriptions list")
    return cookie


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check-only", action="store_true", help="только проверить сессию, Cloudflare не менять")
    parser.add_argument(
        "--name", metavar="ИМЯ_WORKER",
        help="имя существующего Worker моста из Workers & Pages; обязательно для записи секрета",
    )
    args = parser.parse_args()

    # Resolve the target Worker before asking for the secret: without an explicit name
    # Wrangler would fall back to worker/wrangler.toml and could overwrite another Worker.
    if args.name is not None and not WORKER_NAME.fullmatch(args.name):
        print(
            "Некорректное имя Worker. Допустимы строчные латинские буквы, цифры и дефис "
            "внутри имени, до 63 символов.",
            file=sys.stderr,
        )
        return 2
    if not args.check_only and args.name is None:
        print(
            "Укажи имя своего Worker: --name ИМЯ_WORKER (Workers & Pages в Cloudflare). "
            "Для проверки без записи используй --check-only.",
            file=sys.stderr,
        )
        return 2

    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", getpass.GetPassWarning)
            cookie = getpass.getpass("Вставь значение SESS (ввод скрыт): ").strip().removeprefix("SESS=")
    except (getpass.GetPassWarning, EOFError):
        print("Запусти команду в терминале со скрытым вводом.", file=sys.stderr)
        return 1
    if not valid_cookie(cookie):
        print("Вставь только значение одной cookie SESS.", file=sys.stderr)
        return 1

    try:
        cookie = validate_session(build_opener(NoRedirect()), cookie)
    except HTTPError as error:
        error.close()
        print(f"Sponsr вернул HTTP {error.code}. Проверь вход в браузере и скопируй SESS заново.", file=sys.stderr)
        return 1
    except (ValueError, OSError, AttributeError):
        print("Не удалось проверить сессию Sponsr. Проверь доступ к сайту с компьютера.", file=sys.stderr)
        return 1
    print("Доступ к подпискам Sponsr подтверждён.")

    if args.check_only:
        return 0
    try:
        result = subprocess.run(
            ["npm", "run", "--silent", "wrangler", "--", "secret", "put", "SPONSR_SESSION", "--name", args.name],
            cwd=WORKER, input=cookie + "\n", text=True, capture_output=True, timeout=120,
        )
        if result.returncode == 0:
            print(f"SPONSR_SESSION сохранён в Worker {args.name}.")
            return 0
    except (OSError, subprocess.TimeoutExpired):
        pass
    print(
        f"Wrangler не подтвердил запись в Worker {args.name}. Проверь вход в Cloudflare "
        "и имя Worker в Workers & Pages.",
        file=sys.stderr,
    )
    return 1


if __name__ == "__main__":
    sys.exit(main())
