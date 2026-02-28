from __future__ import annotations

import time
from typing import Optional

import httpx
import jwt

from src.config import settings
from src.shared.logger import logger


def generate_jwt(app_id: Optional[str] = None, private_key: Optional[str] = None) -> str:
    """Generate a GitHub App JWT for authenticating as the app.

    If app_id / private_key are not provided, falls back to settings
    (env vars / config file).
    """
    resolved_app_id = app_id or settings.github_app_id
    if not resolved_app_id:
        raise ValueError("GitHub App ID not configured (set GITHUB_APP_ID or store via integration config)")

    now = int(time.time())
    payload = {
        "iat": now - 60,  # 60 seconds in the past to account for clock drift
        "exp": now + (10 * 60),  # 10 minute max
        "iss": resolved_app_id,
    }

    if private_key is None:
        if not settings.github_app_private_key_path:
            raise ValueError("GitHub App private key not configured (set GITHUB_APP_PRIVATE_KEY_PATH or store via integration config)")
        private_key = open(settings.github_app_private_key_path).read()

    return jwt.encode(payload, private_key, algorithm="RS256")


async def get_installation_token(
    installation_id: int,
    app_id: Optional[str] = None,
    private_key: Optional[str] = None,
) -> str:
    """Get a short-lived installation access token from GitHub."""
    app_jwt = generate_jwt(app_id=app_id, private_key=private_key)

    async with httpx.AsyncClient() as client:
        response = await client.post(
            f"https://api.github.com/app/installations/{installation_id}/access_tokens",
            headers={
                "Authorization": f"Bearer {app_jwt}",
                "Accept": "application/vnd.github+json",
                "X-GitHub-Api-Version": "2022-11-28",
            },
        )
        response.raise_for_status()
        data = response.json()

    token = data["token"]
    expires_at = data.get("expires_at", "unknown")
    logger.info(
        "Installation token generated",
        installation_id=installation_id,
        expires_at=expires_at,
    )
    return token
