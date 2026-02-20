#!/usr/bin/env bash
set -euo pipefail

BASE_URL="${BASE_URL:-http://localhost:3000}"
SECRET="${ZENDESK_WEBHOOK_SECRET:-test-secret}"
TENANT="${TENANT:-kc04}"

TICKET_TYPE="${1:-bug}"

case "$TICKET_TYPE" in
  bug)
    # Real bug: WaitlistModal and ContactModal don't reset state on close/reopen.
    # After submitting, closing the modal, and reopening it, the user sees
    # the "Thank you" success screen instead of a fresh form.
    # Verify: check that submitted/formData state resets when isOpen changes to true.
    BODY='{"ticket":{"id":"99004","subject":"Waitlist and contact modals show stale success screen on reopen","description":"Steps to reproduce: 1) Open the waitlist modal on the landing page. 2) Fill in the form and submit. 3) Close the modal. 4) Reopen the waitlist modal. Expected: a fresh empty form. Actual: the Thank you success message is still showing. The same issue happens with the contact modal. The submitted state and formData are never reset when the modal is closed and reopened. This needs a useEffect or onClose handler that resets the form state. Affected files: src/components/WaitlistModal.tsx and src/components/ContactModal.tsx.","tags":["bug","landing-page","modal"],"status":"new","requester":{"name":"Jane","email":"jane@example.com"},"created_at":"2025-01-15T10:30:00Z"},"account":{"subdomain":"'"$TENANT"'"}}'
    ;;
  bug2)
    # Real bug: WaitlistModal imports addToWaitlist but never calls it.
    # The handleSubmit just does console.log — the submission function is dead code.
    # Verify: check that handleSubmit calls addToWaitlist(formData) before showing success.
    BODY='{"ticket":{"id":"99007","subject":"Waitlist form does not actually save submissions","description":"The waitlist form on the landing page shows a success message when submitted, but the data is never actually sent anywhere. Looking at WaitlistModal.tsx, the addToWaitlist function is imported from utils/supabaseClient.ts but is never called in handleSubmit. The handler only does console.log and sets submitted to true. The addToWaitlist import on line 4 is dead code. Please wire up the handleSubmit to actually call addToWaitlist(formData) before showing the success message.","tags":["bug","landing-page","waitlist"],"status":"new","requester":{"name":"Jane","email":"jane@example.com"},"created_at":"2025-01-15T10:30:00Z"},"account":{"subdomain":"'"$TENANT"'"}}'
    ;;
  bug3)
    # Real bug: Pricing section shows "Free /month" for the Basic plan.
    # The /month suffix is rendered unconditionally for all plans.
    # Verify: check that the /month text is conditionally hidden when price is "Free".
    BODY='{"ticket":{"id":"99008","subject":"Pricing page shows Free /month for the basic plan","description":"On the pricing section of the landing page, the Basic plan displays as Free /month which looks wrong. The /month suffix is hardcoded after the price in the Pricing.tsx component and renders for every plan unconditionally, including the free tier. The fix should conditionally hide the /month text when the plan price is Free. File: src/components/sections/Pricing.tsx.","tags":["bug","landing-page","pricing"],"status":"new","requester":{"name":"John","email":"john@example.com"},"created_at":"2025-01-15T10:30:00Z"},"account":{"subdomain":"'"$TENANT"'"}}'
    ;;
  feature)
    # Real issue: Footer has hardcoded copyright year 2025.
    # Verify: check that the year is dynamically generated.
    BODY='{"ticket":{"id":"99005","subject":"Update footer copyright year to be dynamic","description":"The footer in the zeroish landing page has the copyright year hardcoded as 2025 in src/components/layout/Footer.tsx. This will go stale every year. Please replace the hardcoded 2025 with a dynamic value using new Date().getFullYear() so it always shows the current year.","tags":["feature","landing-page"],"status":"new","requester":{"name":"John","email":"john@example.com"},"created_at":"2025-01-15T10:30:00Z"},"account":{"subdomain":"'"$TENANT"'"}}'
    ;;
  config)
    BODY='{"ticket":{"id":"99003","subject":"How do I change the Redis connection for the media analysis API?","description":"We need to point the media-analysis-api to a different Redis instance in staging. Where is the Redis URL configured?","tags":["config","api"],"status":"new","requester":{"name":"Bob","email":"bob@example.com"},"created_at":"2025-01-15T10:30:00Z"},"account":{"subdomain":"'"$TENANT"'"}}'
    ;;
  ambiguous)
    BODY='{"ticket":{"id":"99006","subject":"Something is wrong","description":"It is not working right. Please fix.","tags":[],"status":"new","requester":{"name":"Anon","email":"anon@example.com"},"created_at":"2025-01-15T10:30:00Z"},"account":{"subdomain":"'"$TENANT"'"}}'
    ;;
  *)
    echo "Usage: $0 [bug|bug2|bug3|feature|config|ambiguous]"
    echo ""
    echo "  bug       Modal form state not resetting on close/reopen (WaitlistModal + ContactModal)"
    echo "  bug2      Waitlist form never calls addToWaitlist — dead import (WaitlistModal)"
    echo "  bug3      Pricing shows 'Free /month' for the basic plan (Pricing.tsx)"
    echo "  feature   Footer copyright year hardcoded to 2025 (Footer.tsx)"
    echo "  config    Redis config question (media-analysis-api)"
    echo "  ambiguous Vague ticket for needs_human routing"
    echo ""
    echo "  Set TENANT env var to override tenant (default: kc04)"
    exit 1
    ;;
esac

TIMESTAMP=$(date +%s)
SIGNATURE=$(echo -n "${TIMESTAMP}${BODY}" | openssl dgst -sha256 -hmac "$SECRET" -binary | base64)

echo "Sending '$TICKET_TYPE' ticket to $BASE_URL/webhooks/zendesk (tenant: $TENANT) ..."

RESPONSE=$(curl -s -w "\n%{http_code}" \
  -X POST "$BASE_URL/webhooks/zendesk" \
  -H "Content-Type: application/json" \
  -H "X-Zendesk-Webhook-Signature: $SIGNATURE" \
  -H "X-Zendesk-Webhook-Signature-Timestamp: $TIMESTAMP" \
  -d "$BODY")

HTTP_CODE=$(echo "$RESPONSE" | tail -1)
BODY_RESP=$(echo "$RESPONSE" | head -1)

echo "HTTP $HTTP_CODE: $BODY_RESP"
