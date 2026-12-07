#!/usr/bin/env bash
# Deploys the v4 backend as its own Cloud Run service, aimyear-mcp-v4, next to the current one
# (which this never touches). Same image as aimyear-mcp, started with dist/v4/index.js.
#
# Run from the repo root (the v4 branch), signed in to gcloud as an owner of aimyear-app:
#   AIMYEAR_TOKENS='<token>=<uid>' AIMYEAR_PRO_UIDS='<uid>' scripts/deploy-v4-staging.sh
#
# AIMYEAR_TOKENS   static tokens ("token=uid,…") for scripts and the /tick scheduler; use a new
#                  token, not the production one. Required.
# AIMYEAR_PRO_UIDS uids that are Pro by hand (the verdict, push-first, placing ideas and
#                  replacing stopped steps are Pro). Optional; without it Pro comes from the
#                  RevenueCat mirror in Firestore, as on the current service.
#
# Needs, once (the owner): the secret typesafe-api-key readable by the service account (done
# 2026-12-07); after the first deploy, the run.app host in Firebase Auth's authorized domains,
# so the OAuth consent page can sign in there.
set -euo pipefail
: "${AIMYEAR_TOKENS:?set AIMYEAR_TOKENS=token=uid for the v4 service}"

PROJECT=aimyear-app
REGION=europe-west1
SERVICE=aimyear-mcp-v4
SA=aimyear-mcp@aimyear-app.iam.gserviceaccount.com

# Not secrets (docs/DEVELOPMENT.md, "Hosted"): the Claude federation of the same service account.
ENV="AIMYEAR_PROJECT=$PROJECT,AIMYEAR_TZ=Europe/Madrid,AIMYEAR_V4_ROOT=v4/main,TYPESAFE_MODEL=jev-latest"
ENV="$ENV,ANTHROPIC_FEDERATION_RULE_ID=fdrl_0198djrEA7bomAzumR9kS1JZ,ANTHROPIC_ORGANIZATION_ID=56f90d91-0756-4604-8e94-314f3195fd24"
ENV="$ENV,ANTHROPIC_SERVICE_ACCOUNT_ID=svac_01VanbEzt25gH1b31N8oMmWS,ANTHROPIC_WORKSPACE_ID=wrkspc_012JqUtDCHQ6CErwifVXb6RD"
ENV="$ENV,AIMYEAR_TOKENS=$AIMYEAR_TOKENS"
[ -n "${AIMYEAR_PRO_UIDS:-}" ] && ENV="$ENV,AIMYEAR_PRO_UIDS=$AIMYEAR_PRO_UIDS"

# The service's own URL is the OAuth issuer, and it is only known once the service exists:
# take it from an earlier deploy, else deploy once and set it in a second revision.
URL=$(gcloud run services describe "$SERVICE" --project "$PROJECT" --region "$REGION" --format='value(status.url)' 2>/dev/null || true)
[ -n "$URL" ] && ENV="$ENV,AIMYEAR_BASE_URL=$URL"

gcloud run deploy "$SERVICE" --source . --project "$PROJECT" --region "$REGION" \
  --service-account "$SA" --allow-unauthenticated \
  --command node --args dist/v4/index.js \
  --set-env-vars "$ENV" \
  --update-secrets "TYPESAFE_API_KEY=typesafe-api-key:latest,PROBLEMS_PUBLIC_KEY=PROBLEMS_PUBLIC_KEY:latest,REVENUECAT_SECRET_KEY=REVENUECAT_SECRET_KEY:latest" \
  --quiet

if [ -z "$URL" ]; then
  URL=$(gcloud run services describe "$SERVICE" --project "$PROJECT" --region "$REGION" --format='value(status.url)')
  gcloud run services update "$SERVICE" --project "$PROJECT" --region "$REGION" --update-env-vars "AIMYEAR_BASE_URL=$URL" --quiet
fi
echo "v4 staging: $URL/mcp   health: $URL/health"
echo "Add $(echo "$URL" | sed 's#https://##') to Firebase Auth's authorized domains once, so OAuth sign-in works there."
