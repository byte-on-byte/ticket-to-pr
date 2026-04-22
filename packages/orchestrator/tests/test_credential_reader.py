from unittest.mock import AsyncMock, patch

import pytest

from src.services.credential_reader import CredentialReader


@pytest.mark.asyncio
async def test_get_openai_compatible_api_key_falls_back_to_codex_credentials():
    session = AsyncMock()

    with patch("src.services.credential_reader.settings.encryption_key", "f" * 64), \
         patch.object(CredentialReader, "get_credentials", new_callable=AsyncMock) as mock_get:
        mock_get.side_effect = [
            None,
            {"apiKey": "sk-codex-tenant"},
        ]

        key = await CredentialReader.get_openai_compatible_api_key("acme", session)

    assert key == "sk-codex-tenant"
    assert mock_get.await_args_list[0].args == ("openai", "acme", session)
    assert mock_get.await_args_list[1].args == ("codex", "acme", session)

