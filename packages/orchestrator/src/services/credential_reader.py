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
from src.db.models import EnvironmentConfig, IntegrationConfig, Tenant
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
    def _hydrate_environment_config_row(row) -> dict:
        secrets = {}
        if getattr(row, "encrypted_secrets", None) and settings.encryption_key:
            secrets = json.loads(
                _decrypt(row.encrypted_secrets, settings.encryption_key)
            )

        return {
            "id": str(getattr(row, "id", "")),
            "tenant_id": getattr(row, "tenant_id", ""),
            "backend": row.backend,
            "name": row.name,
            "config": {**(row.config or {}), **secrets},
            "is_default": getattr(row, "is_default", False),
        }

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

    @staticmethod
    async def get_environment_config_by_id(
        environment_config_id: str,
        session: AsyncSession,
    ) -> Optional[dict]:
        try:
            result = await session.execute(
                select(EnvironmentConfig).where(
                    EnvironmentConfig.id == environment_config_id
                )
            )
            row = result.scalar_one_or_none()
            if not row:
                return None

            return CredentialReader._hydrate_environment_config_row(row)
        except Exception as e:
            logger.warning(
                "Failed to read environment config from DB",
                environment_config_id=environment_config_id,
                error=str(e),
            )
            return None

    @staticmethod
    async def get_default_environment_config(
        tenant_id: str,
        session: AsyncSession,
    ) -> Optional[dict]:
        try:
            result = await session.execute(
                select(EnvironmentConfig)
                .where(EnvironmentConfig.tenant_id == tenant_id)
                .where(EnvironmentConfig.is_default.is_(True))
            )
            row = result.scalar_one_or_none()
            if not row:
                return None

            if getattr(row, "id", None):
                return await CredentialReader.get_environment_config_by_id(
                    str(row.id), session
                )

            return CredentialReader._hydrate_environment_config_row(row)
        except Exception as e:
            logger.warning(
                "Failed to read default environment config from DB",
                tenant_id=tenant_id,
                error=str(e),
            )
            return None
