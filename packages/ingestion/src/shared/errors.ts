export class AppError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly statusCode: number = 500,
  ) {
    super(message);
    this.name = this.constructor.name;
  }
}

export class WebhookVerificationError extends AppError {
  constructor(message: string) {
    super(message, "WEBHOOK_VERIFICATION_FAILED", 401);
  }
}

export class QueueError extends AppError {
  constructor(message: string) {
    super(message, "QUEUE_ERROR", 500);
  }
}

export class DatabaseError extends AppError {
  constructor(message: string) {
    super(message, "DATABASE_ERROR", 500);
  }
}

export class ValidationError extends AppError {
  constructor(message: string) {
    super(message, "VALIDATION_ERROR", 400);
  }
}

export class GitHubApiError extends AppError {
  constructor(message: string) {
    super(message, "GITHUB_API_ERROR", 502);
  }
}
