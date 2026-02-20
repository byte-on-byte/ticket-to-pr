class PipelineError(Exception):
    """Base error for pipeline failures."""

    def __init__(self, message: str, stage: str | None = None):
        super().__init__(message)
        self.stage = stage


class PipelineStageError(PipelineError):
    """Error within a specific pipeline stage."""

    def __init__(self, message: str, stage: str):
        super().__init__(message, stage)


class SandboxError(PipelineError):
    """Error related to sandbox operations."""

    def __init__(self, message: str):
        super().__init__(message, stage="sandbox")


class TriageError(PipelineError):
    """Error during ticket triage."""

    def __init__(self, message: str):
        super().__init__(message, stage="triage")


class CodingError(PipelineError):
    """Error during code generation."""

    def __init__(self, message: str):
        super().__init__(message, stage="coding")


class ValidationError(PipelineError):
    """Error during validation."""

    def __init__(self, message: str):
        super().__init__(message, stage="validation")
