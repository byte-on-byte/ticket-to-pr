import pytest
from unittest.mock import AsyncMock, MagicMock

from src.services.environment_profiles import (
    load_environment_profiles,
    render_environment_profiles_section,
)


# ── render_environment_profiles_section ──────────────────────────────

def test_render_empty_profiles():
    assert render_environment_profiles_section({}) == ""


def test_render_services_profile():
    profiles = {
        "services": {
            "auth-api": {"description": "JWT authentication service", "url": "http://auth:3000"},
            "payments": "Stripe payment processing",
        }
    }
    result = render_environment_profiles_section(profiles)
    assert "## Tenant Environment" in result
    assert "### Services" in result
    assert "**auth-api**" in result
    assert "JWT authentication service" in result
    assert "`http://auth:3000`" in result
    assert "**payments**" in result
    assert "Stripe payment processing" in result


def test_render_databases_profile():
    profiles = {
        "databases": {
            "main-db": {
                "engine": "PostgreSQL 15",
                "description": "Primary application database",
                "connection_hint": "psql $DATABASE_URL",
            },
            "cache": "Redis 7 for session caching",
        }
    }
    result = render_environment_profiles_section(profiles)
    assert "### Databases" in result
    assert "PostgreSQL 15" in result
    assert "Primary application database" in result
    assert "`psql $DATABASE_URL`" in result
    assert "Redis 7" in result


def test_render_cicd_profile():
    profiles = {
        "cicd": {
            "provider": "GitHub Actions",
            "pipeline_file": ".github/workflows/ci.yml",
            "required_checks": ["lint", "test", "build"],
            "notes": "Deploys to staging on merge to main",
        }
    }
    result = render_environment_profiles_section(profiles)
    assert "### CI/CD" in result
    assert "GitHub Actions" in result
    assert "`.github/workflows/ci.yml`" in result
    assert "lint, test, build" in result
    assert "Deploys to staging" in result


def test_render_deployment_profile():
    profiles = {
        "deployment": {
            "staging": {"description": "Auto-deployed on merge", "url": "https://staging.example.com"},
            "production": "Manual deploy via GitHub release",
        }
    }
    result = render_environment_profiles_section(profiles)
    assert "### Deployment" in result
    assert "**staging**" in result
    assert "`https://staging.example.com`" in result
    assert "Manual deploy" in result


def test_render_debugging_profile():
    profiles = {
        "debugging": {
            "procedures": [
                {"name": "Check logs", "steps": "Run `kubectl logs -f deployment/api`"},
                "Check database connectivity with pg_isready",
            ],
            "log_locations": {
                "API logs": "/var/log/api/app.log",
                "Nginx": "/var/log/nginx/error.log",
            },
        }
    }
    result = render_environment_profiles_section(profiles)
    assert "### Debugging Procedures" in result
    assert "**Check logs**" in result
    assert "`kubectl logs -f deployment/api`" in result
    assert "pg_isready" in result
    assert "`/var/log/api/app.log`" in result


def test_render_multiple_profiles():
    profiles = {
        "services": {"api": "Main API"},
        "databases": {"db": "PostgreSQL"},
        "cicd": {"provider": "GitHub Actions"},
    }
    result = render_environment_profiles_section(profiles)
    assert "### Services" in result
    assert "### Databases" in result
    assert "### CI/CD" in result


def test_render_unknown_profile_key_uses_generic():
    profiles = {
        "custom_infra": {
            "message_queue": "RabbitMQ",
            "cdn": "CloudFront",
        }
    }
    result = render_environment_profiles_section(profiles)
    assert "### Custom Infra" in result
    assert "**message_queue**" in result
    assert "RabbitMQ" in result


# ── load_environment_profiles ────────────────────────────────────────

@pytest.mark.asyncio
async def test_load_profiles_returns_dict():
    """Test that load returns a dict keyed by profile_key."""
    mock_session = AsyncMock()

    # Create mock rows
    row1 = MagicMock()
    row1.profile_key = "services"
    row1.content = {"api": "Main API"}

    row2 = MagicMock()
    row2.profile_key = "databases"
    row2.content = {"db": "PostgreSQL"}

    mock_result = MagicMock()
    mock_result.scalars.return_value.all.return_value = [row1, row2]
    mock_session.execute.return_value = mock_result

    profiles = await load_environment_profiles("tenant-1", mock_session)

    assert profiles == {
        "services": {"api": "Main API"},
        "databases": {"db": "PostgreSQL"},
    }


@pytest.mark.asyncio
async def test_load_profiles_empty():
    """Test that empty result returns empty dict."""
    mock_session = AsyncMock()
    mock_result = MagicMock()
    mock_result.scalars.return_value.all.return_value = []
    mock_session.execute.return_value = mock_result

    profiles = await load_environment_profiles("tenant-1", mock_session)
    assert profiles == {}
