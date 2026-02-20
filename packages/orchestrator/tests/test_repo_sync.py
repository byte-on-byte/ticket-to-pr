import pytest
from datetime import datetime, timezone, timedelta
from unittest.mock import patch, MagicMock, AsyncMock

from src.jobs.repo_sync import sync_tenant_repos, _list_installation_repos


class TestListInstallationRepos:
    @pytest.mark.asyncio
    async def test_single_page(self):
        """Test listing repos with a single page response."""
        mock_response = MagicMock()
        mock_response.json.return_value = {
            "repositories": [
                {"full_name": "acme/web-app", "default_branch": "main"},
                {"full_name": "acme/api-server", "default_branch": "develop"},
            ]
        }
        mock_response.headers = {}
        mock_response.raise_for_status = MagicMock()

        with patch("src.jobs.repo_sync.httpx.AsyncClient") as MockClient:
            mock_client = AsyncMock()
            MockClient.return_value.__aenter__ = AsyncMock(return_value=mock_client)
            MockClient.return_value.__aexit__ = AsyncMock(return_value=False)
            mock_client.get = AsyncMock(return_value=mock_response)

            repos = await _list_installation_repos("fake-token")

        assert len(repos) == 2
        assert repos[0]["full_name"] == "acme/web-app"
        assert repos[1]["full_name"] == "acme/api-server"

    @pytest.mark.asyncio
    async def test_paginated_response(self):
        """Test listing repos across multiple pages."""
        page1_response = MagicMock()
        page1_response.json.return_value = {
            "repositories": [{"full_name": "acme/repo-1", "default_branch": "main"}]
        }
        page1_response.headers = {
            "link": '<https://api.github.com/installation/repositories?page=2>; rel="next"'
        }
        page1_response.raise_for_status = MagicMock()

        page2_response = MagicMock()
        page2_response.json.return_value = {
            "repositories": [{"full_name": "acme/repo-2", "default_branch": "main"}]
        }
        page2_response.headers = {}
        page2_response.raise_for_status = MagicMock()

        with patch("src.jobs.repo_sync.httpx.AsyncClient") as MockClient:
            mock_client = AsyncMock()
            MockClient.return_value.__aenter__ = AsyncMock(return_value=mock_client)
            MockClient.return_value.__aexit__ = AsyncMock(return_value=False)
            mock_client.get = AsyncMock(side_effect=[page1_response, page2_response])

            repos = await _list_installation_repos("fake-token")

        assert len(repos) == 2
        assert repos[0]["full_name"] == "acme/repo-1"
        assert repos[1]["full_name"] == "acme/repo-2"


class TestSyncTenantRepos:
    @pytest.mark.asyncio
    async def test_sync_discovers_and_profiles_repos(self):
        """Test that sync discovers repos from GitHub and generates profiles."""
        mock_tenant = MagicMock()
        mock_tenant.tenant_id = "acme"
        mock_tenant.github_installation_id = 12345

        mock_session = AsyncMock()
        # Mock the DB query for existing active repos (none initially)
        mock_result = MagicMock()
        mock_result.scalars.return_value.all.return_value = []
        mock_session.execute = AsyncMock(return_value=mock_result)
        mock_session.flush = AsyncMock()
        mock_session.commit = AsyncMock()

        github_repos = [
            {"full_name": "acme/web-app", "default_branch": "main"},
            {"full_name": "acme/api-server", "default_branch": "develop"},
        ]

        with patch("src.jobs.repo_sync.get_installation_token", new_callable=AsyncMock) as mock_token, \
             patch("src.jobs.repo_sync._list_installation_repos", new_callable=AsyncMock) as mock_list:

            mock_token.return_value = "fake-installation-token"
            mock_list.return_value = github_repos

            await sync_tenant_repos(mock_session, mock_tenant)

        mock_token.assert_called_once_with(12345)
        mock_list.assert_called_once_with("fake-installation-token")
        # Verify DB operations happened
        assert mock_session.execute.call_count >= 1
        mock_session.commit.assert_called_once()

    @pytest.mark.asyncio
    async def test_skips_tenant_without_installation_id(self):
        """Test that sync skips tenants with no GitHub installation."""
        mock_tenant = MagicMock()
        mock_tenant.tenant_id = "no-github"
        mock_tenant.github_installation_id = None

        mock_session = AsyncMock()

        with patch("src.jobs.repo_sync.get_installation_token", new_callable=AsyncMock) as mock_token:
            await sync_tenant_repos(mock_session, mock_tenant)

        mock_token.assert_not_called()
