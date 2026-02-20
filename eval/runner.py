#!/usr/bin/env python3
"""End-to-end eval runner for ticket-to-pr pipeline.

Usage:
    python eval/runner.py [--timeout 300] [--base-url http://localhost:3000]
"""

import argparse
import json
import sys
import time
from pathlib import Path

import httpx

TICKETS_PATH = Path(__file__).parent / "test-tickets.json"


def load_test_tickets() -> list[dict]:
    return json.loads(TICKETS_PATH.read_text())


def check_services(base_url: str) -> bool:
    """Check that ingestion service is healthy."""
    try:
        resp = httpx.get(f"{base_url}/health", timeout=5)
        return resp.status_code == 200
    except httpx.ConnectError:
        return False


def post_zendesk_ticket(base_url: str, payload: dict, secret: str = "test-secret") -> int:
    """Post a Zendesk webhook payload."""
    import hashlib
    import hmac
    import base64

    body = json.dumps(payload)
    timestamp = str(int(time.time()))
    sign_body = timestamp + body
    signature = base64.b64encode(
        hmac.new(secret.encode(), sign_body.encode(), hashlib.sha256).digest()
    ).decode()

    resp = httpx.post(
        f"{base_url}/webhooks/zendesk",
        content=body,
        headers={
            "Content-Type": "application/json",
            "X-Zendesk-Webhook-Signature": signature,
            "X-Zendesk-Webhook-Signature-Timestamp": timestamp,
        },
        timeout=10,
    )
    return resp.status_code


def post_gchat_event(base_url: str, payload: dict, token: str = "test-token") -> int:
    """Post a GChat webhook event."""
    resp = httpx.post(
        f"{base_url}/webhooks/gchat?token={token}",
        json=payload,
        timeout=10,
    )
    return resp.status_code


def run_eval(base_url: str, timeout: int) -> list[dict]:
    """Run all test tickets and collect results."""
    tickets = load_test_tickets()
    results = []

    for ticket in tickets:
        print(f"\n{'='*60}")
        print(f"Test: {ticket['name']}")
        print(f"Expected: {ticket['expected_classification']} -> {ticket['expected_outcome']}")

        start = time.time()

        if ticket["source"] == "zendesk":
            status = post_zendesk_ticket(base_url, ticket["payload"])
        elif ticket["source"] == "gchat":
            status = post_gchat_event(base_url, ticket["payload"])
        else:
            print(f"  Unknown source: {ticket['source']}")
            results.append({"name": ticket["name"], "status": "SKIP", "reason": "unknown source"})
            continue

        elapsed = time.time() - start
        webhook_ok = status == 200

        result = {
            "name": ticket["name"],
            "webhook_status": status,
            "webhook_ok": webhook_ok,
            "elapsed": round(elapsed, 2),
            "expected_classification": ticket["expected_classification"],
            "expected_outcome": ticket["expected_outcome"],
        }

        if webhook_ok:
            result["status"] = "PASS (webhook)"
            print(f"  Webhook: {status} OK ({elapsed:.2f}s)")
        else:
            result["status"] = "FAIL (webhook)"
            print(f"  Webhook: {status} FAILED ({elapsed:.2f}s)")

        results.append(result)

    return results


def print_results(results: list[dict]):
    """Print results summary table."""
    print(f"\n\n{'='*60}")
    print("RESULTS SUMMARY")
    print(f"{'='*60}")
    print(f"{'Test':<30} {'Status':<20} {'Time':>8}")
    print(f"{'-'*30} {'-'*20} {'-'*8}")

    passed = 0
    for r in results:
        status = r.get("status", "UNKNOWN")
        elapsed = r.get("elapsed", 0)
        print(f"{r['name']:<30} {status:<20} {elapsed:>7.2f}s")
        if "PASS" in status:
            passed += 1

    print(f"\n{passed}/{len(results)} tests passed")


def main():
    parser = argparse.ArgumentParser(description="Ticket-to-PR eval runner")
    parser.add_argument("--base-url", default="http://localhost:3000")
    parser.add_argument("--timeout", type=int, default=300)
    args = parser.parse_args()

    print("Ticket-to-PR Eval Runner")
    print(f"Base URL: {args.base_url}")
    print(f"Timeout: {args.timeout}s")

    if not check_services(args.base_url):
        print("\nERROR: Ingestion service is not running!")
        print("Start it with: npm run dev:ingestion")
        sys.exit(1)

    print("\nServices healthy, starting eval...")

    results = run_eval(args.base_url, args.timeout)
    print_results(results)

    # Exit with error if any failed
    if any("FAIL" in r.get("status", "") for r in results):
        sys.exit(1)


if __name__ == "__main__":
    main()
