from src.config import settings
from src.sandbox.types import SandboxProvider
from src.sandbox.local_provider import LocalSandboxProvider
from src.sandbox.e2b_provider import E2BSandboxProvider


def get_sandbox_provider() -> SandboxProvider:
    if settings.sandbox_provider == "e2b":
        return E2BSandboxProvider()
    return LocalSandboxProvider()
