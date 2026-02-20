from __future__ import annotations

import time

import httpx
import jwt

from src.config import settings
from src.shared.logger import logger


def generate_jwt() -> str:
    """Generate a GitHub App JWT for authenticating as the app."""
    now = int(time.time())
    payload = {
        "iat": now - 60,  # 60 seconds in the past to account for clock drift
        "exp": now + (10 * 60),  # 10 minute max
        "iss": settings.github_app_id,
    }

    private_key = open(settings.github_app_private_key_path).read()
    return jwt.encode(payload, private_key, algorithm="RS256")


async def get_installation_token(installation_id: int) -> str:
    """Get a short-lived installation access token from GitHub."""
    app_jwt = generate_jwt()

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
