import json
import time

import pytest
from unittest.mock import AsyncMock, MagicMock, patch

from src.services.token_refresher import (
    _is_token_expired,
    _encrypt,
    refresh_oauth_tokens,
    TOKEN_EXPIRY_BUFFER_SECONDS,
)
from src.services.credential_reader import _decrypt


# ── Token expiry checks ─────────────────────────────────────────────

def test_is_token_expired_none():
    assert _is_token_expired(None) is True


def test_is_token_expired_empty():
    assert _is_token_expired("") is True


def test_is_token_expired_future():
    future = str(int(time.time()) + 3600)
    assert _is_token_expired(future) is False


def test_is_token_expired_past():
    past = str(int(time.time()) - 100)
    assert _is_token_expired(past) is True


def test_is_token_expired_within_buffer():
    """Token that expires within the buffer window should be considered expired."""
    within_buffer = str(int(time.time()) + TOKEN_EXPIRY_BUFFER_SECONDS - 10)
    assert _is_token_expired(within_buffer) is True


def test_is_token_expired_outside_buffer():
    """Token that expires beyond the buffer window should not be expired."""
    outside_buffer = str(int(time.time()) + TOKEN_EXPIRY_BUFFER_SECONDS + 60)
    assert _is_token_expired(outside_buffer) is False


def test_is_token_expired_invalid_value():
    assert _is_token_expired("not-a-number") is True


def test_is_token_expired_iso_format():
    """Should handle ISO datetime strings."""
    from datetime import datetime, timezone, timedelta
    future = (datetime.now(timezone.utc) + timedelta(hours=2)).isoformat()
    assert _is_token_expired(future) is False


# ── Encrypt/decrypt roundtrip ────────────────────────────────────────

def test_encrypt_decrypt_roundtrip():
    """Python encrypt should produce data that Python decrypt can read."""
    key_hex = "a" * 64  # 32 bytes
    plaintext = '{"accessToken": "sk-ant-oat01-test", "refreshToken": "sk-ant-ort01-test"}'

    encrypted = _encrypt(plaintext, key_hex)

    # Should be base64
    import base64
    raw = base64.b64decode(encrypted)
    assert len(raw) > 28  # iv(12) + tag(16) + at least 1 byte ciphertext

    # Decrypt with credential_reader's _decrypt
    decrypted = _decrypt(encrypted, key_hex)
    assert decrypted == plaintext


def test_encrypt_produces_different_output_each_time():
    """Random IV means each encryption is different."""
    key_hex = "b" * 64
    plaintext = "test data"
    enc1 = _encrypt(plaintext, key_hex)
    enc2 = _encrypt(plaintext, key_hex)
    assert enc1 != enc2

    # Both should decrypt to the same thing
    assert _decrypt(enc1, key_hex) == plaintext
    assert _decrypt(enc2, key_hex) == plaintext


# ── refresh_oauth_tokens ─────────────────────────────────────────────

@pytest.mark.asyncio
async def test_refresh_skips_non_oauth():
    """Should return credentials as-is when authMethod is not oauth."""
    key_hex = "c" * 64
    creds = {"authMethod": "api_key", "apiKey": "sk-ant-api-test"}
    encrypted = _encrypt(json.dumps(creds), key_hex)

    row = MagicMock()
    row.encrypted_credentials = encrypted

    result_mock = MagicMock()
    result_mock.scalar_one_or_none.return_value = row

    session = AsyncMock()
    session.execute.return_value = result_mock

    with patch("src.services.token_refresher.settings") as mock_settings:
        mock_settings.encryption_key = key_hex
        result = await refresh_oauth_tokens("claude_code", "tenant-1", session)

    assert result["authMethod"] == "api_key"
    assert result["apiKey"] == "sk-ant-api-test"


@pytest.mark.asyncio
async def test_refresh_skips_when_token_valid():
    """Should not call token endpoint when token is still valid."""
    key_hex = "d" * 64
    future_expiry = str(int(time.time()) + 7200)
    creds = {
        "authMethod": "oauth",
        "accessToken": "sk-ant-oat01-valid",
        "refreshToken": "sk-ant-ort01-valid",
        "expiresAt": future_expiry,
    }
    encrypted = _encrypt(json.dumps(creds), key_hex)

    row = MagicMock()
    row.encrypted_credentials = encrypted

    result_mock = MagicMock()
    result_mock.scalar_one_or_none.return_value = row

    session = AsyncMock()
    session.execute.return_value = result_mock

    with patch("src.services.token_refresher.settings") as mock_settings:
        mock_settings.encryption_key = key_hex
        result = await refresh_oauth_tokens("claude_code", "tenant-1", session)

    assert result["accessToken"] == "sk-ant-oat01-valid"
    # Should not have modified the row
    assert row.encrypted_credentials == encrypted


@pytest.mark.asyncio
async def test_refresh_calls_token_endpoint_when_expired():
    """Should call Anthropic token endpoint and update credentials."""
    key_hex = "e" * 64
    expired_at = str(int(time.time()) - 100)
    creds = {
        "authMethod": "oauth",
        "accessToken": "sk-ant-oat01-old",
        "refreshToken": "sk-ant-ort01-old",
        "expiresAt": expired_at,
    }
    encrypted = _encrypt(json.dumps(creds), key_hex)

    row = MagicMock()
    row.encrypted_credentials = encrypted

    result_mock = MagicMock()
    result_mock.scalar_one_or_none.return_value = row

    session = AsyncMock()
    session.execute.return_value = result_mock

    # Mock httpx response
    mock_response = MagicMock()
    mock_response.status_code = 200
    mock_response.json.return_value = {
        "access_token": "sk-ant-oat01-new",
        "refresh_token": "sk-ant-ort01-new",
        "expires_in": 28800,
    }
    mock_response.raise_for_status = MagicMock()

    mock_client = AsyncMock()
    mock_client.post.return_value = mock_response
    mock_client.__aenter__ = AsyncMock(return_value=mock_client)
    mock_client.__aexit__ = AsyncMock(return_value=False)

    with patch("src.services.token_refresher.settings") as mock_settings, \
         patch("src.services.token_refresher.httpx.AsyncClient", return_value=mock_client):
        mock_settings.encryption_key = key_hex
        result = await refresh_oauth_tokens("claude_code", "tenant-1", session)

    assert result["accessToken"] == "sk-ant-oat01-new"
    assert result["refreshToken"] == "sk-ant-ort01-new"
    assert int(result["expiresAt"]) > int(time.time())

    # Row should have been updated with re-encrypted credentials
    assert row.encrypted_credentials != encrypted
    # Verify the new encrypted value can be decrypted
    decrypted = json.loads(_decrypt(row.encrypted_credentials, key_hex))
    assert decrypted["accessToken"] == "sk-ant-oat01-new"


@pytest.mark.asyncio
async def test_refresh_returns_existing_on_http_error():
    """Should return existing credentials if token endpoint returns an error."""
    key_hex = "f" * 64
    expired_at = str(int(time.time()) - 100)
    creds = {
        "authMethod": "oauth",
        "accessToken": "sk-ant-oat01-old",
        "refreshToken": "sk-ant-ort01-old",
        "expiresAt": expired_at,
    }
    encrypted = _encrypt(json.dumps(creds), key_hex)

    row = MagicMock()
    row.encrypted_credentials = encrypted

    result_mock = MagicMock()
    result_mock.scalar_one_or_none.return_value = row

    session = AsyncMock()
    session.execute.return_value = result_mock

    import httpx as httpx_mod
    mock_response = MagicMock()
    mock_response.status_code = 400
    mock_response.text = "Bad Request"
    mock_response.raise_for_status.side_effect = httpx_mod.HTTPStatusError(
        "400", request=MagicMock(), response=mock_response,
    )

    mock_client = AsyncMock()
    mock_client.post.return_value = mock_response
    mock_client.__aenter__ = AsyncMock(return_value=mock_client)
    mock_client.__aexit__ = AsyncMock(return_value=False)

    with patch("src.services.token_refresher.settings") as mock_settings, \
         patch("src.services.token_refresher.httpx.AsyncClient", return_value=mock_client):
        mock_settings.encryption_key = key_hex
        result = await refresh_oauth_tokens("claude_code", "tenant-1", session)

    # Should return old credentials unchanged
    assert result["accessToken"] == "sk-ant-oat01-old"


@pytest.mark.asyncio
async def test_refresh_no_encryption_key():
    """Should return empty dict when no encryption key is configured."""
    session = AsyncMock()

    with patch("src.services.token_refresher.settings") as mock_settings:
        mock_settings.encryption_key = ""
        result = await refresh_oauth_tokens("claude_code", "tenant-1", session)

    assert result == {}


@pytest.mark.asyncio
async def test_refresh_no_row_found():
    """Should return empty dict when no credentials row exists."""
    result_mock = MagicMock()
    result_mock.scalar_one_or_none.return_value = None

    session = AsyncMock()
    session.execute.return_value = result_mock

    with patch("src.services.token_refresher.settings") as mock_settings:
        mock_settings.encryption_key = "a" * 64
        result = await refresh_oauth_tokens("claude_code", "tenant-1", session)

    assert result == {}
