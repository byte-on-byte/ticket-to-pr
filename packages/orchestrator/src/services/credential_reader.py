"""Per-tenant credential reader with AES-256-GCM decryption.

Reads encrypted credentials from the integration_configs table and decrypts
them using the same format as the Node.js EncryptionService:
  base64(iv[12] || authTag[16] || ciphertext)
"""

from __future__ import annotations

import base64
import json
from typing import Optional

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from src.config import settings
from src.db.models import IntegrationConfig, Tenant
from src.shared.logger import logger


def _decrypt(encrypted_b64: str, key_hex: str) -> str:
    """Decrypt AES-256-GCM ciphertext produced by Node's EncryptionService."""
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    key = bytes.fromhex(key_hex)
    combined = base64.b64decode(encrypted_b64)

    iv = combined[:12]
    auth_tag = combined[12:28]
    ciphertext = combined[28:]

    # AESGCM expects ciphertext || tag
    aesgcm = AESGCM(key)
    plaintext = aesgcm.decrypt(iv, ciphertext + auth_tag, None)
    return plaintext.decode("utf-8")


class CredentialReader:
    """Reads per-tenant credentials from the shared PostgreSQL database."""

    @staticmethod
    async def get_active_agent(tenant_id: str, session: AsyncSession) -> str:
        """Get the active coding agent for a tenant, falling back to global config."""
        try:
            result = await session.execute(
                select(Tenant.active_coding_agent).where(
                    Tenant.tenant_id == tenant_id
                )
            )
            row = result.scalar_one_or_none()
            if row:
                return row
        except Exception as e:
            logger.warning("Failed to read active_coding_agent from DB", error=str(e))

        # Fall back to global config
        return settings.coding_agent

    @staticmethod
    async def get_credentials(
        integration_id: str, tenant_id: str, session: AsyncSession
    ) -> Optional[dict]:
        """Read and decrypt credentials for an integration + tenant."""
        if not settings.encryption_key:
            return None

        try:
            result = await session.execute(
                select(IntegrationConfig.encrypted_credentials).where(
                    IntegrationConfig.integration_id == integration_id,
                    IntegrationConfig.tenant_id == tenant_id,
                )
            )
            encrypted = result.scalar_one_or_none()
            if not encrypted:
                return None

            decrypted = _decrypt(encrypted, settings.encryption_key)
            return json.loads(decrypted)
        except Exception as e:
            logger.warning(
                "Failed to read credentials from DB",
                integration_id=integration_id,
                tenant_id=tenant_id,
                error=str(e),
            )
            return None

    @staticmethod
    async def get_openai_compatible_api_key(
        tenant_id: str,
        session: AsyncSession,
    ) -> str:
        """Resolve an OpenAI-compatible API key for tenant-scoped LLM helpers.

        Phase 1 primarily onboards Codex, so repo selection/profile generation
        should work even when the tenant only configured the `codex` integration.
        """
        for integration_id in ("openai", "codex"):
            creds = await CredentialReader.get_credentials(
                integration_id,
                tenant_id,
                session,
            )
            if creds and creds.get("apiKey"):
                return creds["apiKey"]

        return settings.openai_api_key or settings.codex_api_key or ""
