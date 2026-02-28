"""OAuth token refresh for Claude Code subscription auth.

Handles automatic refresh of OAuth access tokens before they expire.
Uses SELECT ... FOR UPDATE to prevent concurrent refresh races when
multiple agent launches happen simultaneously (refresh tokens are single-use).

Token format matches the Node.js EncryptionService: base64(iv[12] || authTag[16] || ciphertext)
"""

from __future__ import annotations

import base64
import json
import os
import time

import httpx
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from src.config import settings
from src.db.models import IntegrationConfig
from src.shared.logger import logger

ANTHROPIC_TOKEN_URL = "https://console.anthropic.com/v1/oauth/token"
ANTHROPIC_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e"

# Refresh 5 minutes before actual expiry to avoid edge-case failures
TOKEN_EXPIRY_BUFFER_SECONDS = 300


def _is_token_expired(expires_at: str | None) -> bool:
    """Check if token expires within the buffer window."""
    if not expires_at:
        return True
    try:
        expiry = int(expires_at)
    except (ValueError, TypeError):
        try:
            from datetime import datetime
            dt = datetime.fromisoformat(expires_at.replace("Z", "+00:00"))
            expiry = int(dt.timestamp())
        except Exception:
            return True

    return time.time() >= (expiry - TOKEN_EXPIRY_BUFFER_SECONDS)


def _encrypt(plaintext: str, key_hex: str) -> str:
    """AES-256-GCM encrypt matching the Node.js EncryptionService format.

    Output: base64(iv[12] || authTag[16] || ciphertext)
    """
    key = bytes.fromhex(key_hex)
    iv = os.urandom(12)
    aesgcm = AESGCM(key)
    # AESGCM.encrypt returns ciphertext || tag (tag is last 16 bytes)
    ct_with_tag = aesgcm.encrypt(iv, plaintext.encode("utf-8"), None)
    ciphertext = ct_with_tag[:-16]
    auth_tag = ct_with_tag[-16:]
    # Node format: iv || authTag || ciphertext
    combined = iv + auth_tag + ciphertext
    return base64.b64encode(combined).decode("ascii")


async def refresh_oauth_tokens(
    integration_id: str,
    tenant_id: str,
    session: AsyncSession,
) -> dict:
    """Refresh OAuth tokens if expired, with row-level locking.

    Returns the (possibly refreshed) credentials dict.
    Callers should commit the session after this returns.
    """
    log = logger.bind(integration_id=integration_id, tenant_id=tenant_id)

    if not settings.encryption_key:
        log.warning("No encryption key configured, cannot refresh tokens")
        return {}

    # SELECT ... FOR UPDATE to prevent concurrent refresh races
    result = await session.execute(
        select(IntegrationConfig)
        .where(
            IntegrationConfig.integration_id == integration_id,
            IntegrationConfig.tenant_id == tenant_id,
        )
        .with_for_update()
    )
    row = result.scalar_one_or_none()
    if not row or not row.encrypted_credentials:
        log.warning("No credentials found for refresh")
        return {}

    # Decrypt current credentials
    from src.services.credential_reader import _decrypt
    creds = json.loads(_decrypt(row.encrypted_credentials, settings.encryption_key))

    # Only refresh OAuth credentials
    if creds.get("authMethod") != "oauth":
        return creds

    # Check if token is still valid
    if not _is_token_expired(creds.get("expiresAt")):
        log.debug("OAuth token still valid, no refresh needed")
        return creds

    # Token expired or expiring soon — refresh it
    refresh_token = creds.get("refreshToken")
    if not refresh_token:
        log.error("OAuth credentials missing refresh token")
        return creds

    log.info("Refreshing expired OAuth token")

    try:
        async with httpx.AsyncClient(timeout=30) as client:
            resp = await client.post(
                ANTHROPIC_TOKEN_URL,
                data={
                    "grant_type": "refresh_token",
                    "refresh_token": refresh_token,
                    "client_id": ANTHROPIC_CLIENT_ID,
                },
                headers={"Content-Type": "application/x-www-form-urlencoded"},
            )
            resp.raise_for_status()
            token_data = resp.json()
    except httpx.HTTPStatusError as e:
        log.error("Token refresh HTTP error", status=e.response.status_code, body=e.response.text[:200])
        return creds
    except Exception as e:
        log.error("Token refresh failed", error=str(e))
        return creds

    # Update credentials with new tokens
    new_access = token_data.get("access_token", creds.get("accessToken"))
    new_refresh = token_data.get("refresh_token", refresh_token)
    expires_in = token_data.get("expires_in", 28800)  # default 8h
    new_expiry = str(int(time.time()) + int(expires_in))

    creds["accessToken"] = new_access
    creds["refreshToken"] = new_refresh
    creds["expiresAt"] = new_expiry

    # Re-encrypt and update the DB row
    encrypted = _encrypt(json.dumps(creds), settings.encryption_key)
    row.encrypted_credentials = encrypted

    log.info("OAuth token refreshed successfully", expires_in=expires_in)
    return creds
