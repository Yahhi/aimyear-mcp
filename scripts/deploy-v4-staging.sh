#!/usr/bin/env bash
# Deploys the v4 backend as its own Cloud Run service, next to the current one (which this
# never touches). Same image as aimyear-mcp, started with dist/v4/index.js.
#
# Run from the repo root, signed in to gcloud as an owner of aimyear-app:
#   AIMYEAR_TOKENS='<token>=<uid>' scripts/deploy-v4-staging.sh
# AIMYEAR_TOKENS: static tokens for scripts and the scheduler ("token=uid,…"); use a new token,
# not the production one.
#
# Needs, once (the owner): the secret typesafe-api-key readable by the service account (done
# 2026-12-07); the run.app host added to Firebase Auth's authorized domains, so the OAuth
# consent page can sign in there.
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

gcloud run deploy "$SERVICE" --source . --project "$PROJECT" --region "$REGION" \
  --service-account "$SA" --allow-unauthenticated \
  --command node --args dist/v4/index.js \
  --set-env-vars "$ENV,AIMYEAR_TOKENS=$AIMYEAR_TOKENS" \
  --update-secrets "TYPESAFE_API_KEY=typesafe-api-key:latest,PROBLEMS_PUBLIC_KEY=PROBLEMS_PUBLIC_KEY:latest" \
  --quiet

# The OAuth issuer is the service's own URL: read it, then set it (a second revision, same image).
URL=$(gcloud run services describe "$SERVICE" --project "$PROJECT" --region "$REGION" --format='value(status.url)')
gcloud run services update "$SERVICE" --project "$PROJECT" --region "$REGION" \
  --update-env-vars "AIMYEAR_BASE_URL=$URL" --quiet
echo "v4 staging: $URL/mcp   health: $URL/health"
