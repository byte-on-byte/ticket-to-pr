from __future__ import annotations

from src.environments.types import DevEnvironment, EnvironmentBackend, EnvironmentConfig


def get_environment(config: EnvironmentConfig) -> DevEnvironment:
    """Create a DevEnvironment instance based on the backend type.

    The config is passed through so backends that need connection details
    (SSH, E2B) can store them for later reconnect calls.
    """

    if config.backend == EnvironmentBackend.LOCAL:
        from src.environments.local_backend import LocalEnvironment

        return LocalEnvironment()

    if config.backend == EnvironmentBackend.DOCKER:
        from src.environments.docker_backend import DockerEnvironment

        return DockerEnvironment()

    if config.backend == EnvironmentBackend.SSH:
        from src.environments.ssh_backend import SSHEnvironment

        env = SSHEnvironment()
        env.configure(config.config)
        return env

    if config.backend == EnvironmentBackend.E2B:
        from src.environments.e2b_backend import E2BEnvironment

        env = E2BEnvironment()
        env.configure(config.config)
        return env

    raise ValueError(f"Unknown environment backend: {config.backend}")
