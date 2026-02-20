#!/usr/bin/env bash
set -euo pipefail

BASE_URL="${BASE_URL:-http://localhost:3000}"
SECRET="${ZENDESK_WEBHOOK_SECRET:-test-secret}"
TENANT="${TENANT:-kc04}"

TICKET_ID="${1:-99004}"
FOLLOWUP_MSG="${2:-Also fix the error message text to be more descriptive}"

# Follow-up on an existing Zendesk ticket (same ticket.id = same threadId)
BODY='{"ticket":{"id":"'"$TICKET_ID"'","subject":"Follow-up: additional changes needed","description":"'"$FOLLOWUP_MSG"'","tags":["follow-up"],"status":"open","requester":{"name":"Jane","email":"jane@example.com"},"created_at":"'"$(date -u +%Y-%m-%dT%H:%M:%SZ)"'"},"account":{"subdomain":"'"$TENANT"'"}}'

TIMESTAMP=$(date +%s)
SIGNATURE=$(echo -n "${TIMESTAMP}${BODY}" | openssl dgst -sha256 -hmac "$SECRET" -binary | base64)

echo "Sending follow-up for ticket $TICKET_ID to $BASE_URL/webhooks/zendesk (tenant: $TENANT) ..."
echo "Message: $FOLLOWUP_MSG"
echo ""

RESPONSE=$(curl -s -w "\n%{http_code}" \
  -X POST "$BASE_URL/webhooks/zendesk" \
  -H "Content-Type: application/json" \
  -H "X-Zendesk-Webhook-Signature: $SIGNATURE" \
  -H "X-Zendesk-Webhook-Signature-Timestamp: $TIMESTAMP" \
  -d "$BODY")

HTTP_CODE=$(echo "$RESPONSE" | tail -1)
BODY_RESP=$(echo "$RESPONSE" | head -1)

echo "HTTP $HTTP_CODE: $BODY_RESP"
