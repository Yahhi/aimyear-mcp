#!/usr/bin/env bash
# Deploys the v4 backend as its own Cloud Run service, aimyear-mcp-v4, next to the current one
# (which this never touches). Same image as aimyear-mcp, started with dist/v4/index.js.
#
# Run from the repo root (the v4 branch), signed in to gcloud as an owner of aimyear-app:
#   AIMYEAR_PRO_UIDS='<uid>' scripts/deploy-v4-staging.sh
#   V4_POSTING=1 V4_EMAIL=1 scripts/deploy-v4-staging.sh     # with posting and the weekly email
#
# AIMYEAR_TOKENS   comes from the Secret Manager secret `aimyear-v4-tokens` (value
#                  "token=uid,…": static tokens for scripts and the /tick scheduler; a new token,
#                  not the production one). Never a plain env value. The secret must exist and be
#                  readable by the service account before this runs (the owner creates it; see
#                  below). Switching an existing service from the plain env var to the secret:
#                  if gcloud says the variable "has already been set with a different type", run
#                  once: gcloud run services update aimyear-mcp-v4 --project aimyear-app
#                  --region europe-west1 --remove-env-vars AIMYEAR_TOKENS
#                  --update-secrets AIMYEAR_TOKENS=aimyear-v4-tokens:latest
# AIMYEAR_PRO_UIDS uids that are Pro by hand (the verdict, push-first, placing ideas and
#                  replacing stopped steps are Pro). Optional; without it Pro comes from
#                  RevenueCat's API, then the v4 mirror (v4/main/users/{uid}/pro/main).
# V4_POSTING=1     posting to WIP and Bluesky: AIMYEAR_SOCIAL_KEY (the secret of the same name,
#                  as on the current service) seals the logins. Off: connect_social refuses.
# The web page that connects WIP and Bluesky (src/v4/social-web.ts, GET /social): its links are
#                  signed with the secret `social-link-secret` (always mounted). WIP's OAuth:
#                  WIP_OAUTH_CLIENT_ID=<id> (not a secret) turns it on, with the secret
#                  `wip-oauth-client-secret`; without it the page takes the WIP API key.
#                  The app registered at wip.co/oauth/applications has the redirect URI
#                  https://api.aimyear.com/social/wip/callback and the scopes public write.
# OPENAI_APPS_CHALLENGE=<token>  the domain token from OpenAI's plugin dashboard (not a secret),
#                  served at /.well-known/openai-apps-challenge.
# V4_ONBOARDING_AI_QUOTA  reasoned answers per account in the app's onboarding without Pro
#                  (docs/pricing.md, "Onboarding has its own AI allowance"). Default 30; 0 turns
#                  it off. The app marks those calls with x-aimyear-context: onboarding.
# Pushes (src/v4/push.ts) go through FCM with the service account, as on the current service: the
#                  APNs key is in the Firebase project, so no push secret is needed here.
#                  AIMYEAR_TICK_INVOKER is the Cloud Scheduler account whose signed identity token
#                  POST /tick accepts (not a secret).
# V4_EMAIL=1       the weekly review email through SES (the same AWS role as the current service;
#                  needs V4_POSTING=1 or AIMYEAR_UNSUBSCRIBE_KEY for the unsubscribe links). Off by
#                  default: on staging the person would get two Sunday emails.
#
# Needs, once (the owner): the secrets typesafe-api-key (done 2026-12-07) and aimyear-v4-tokens
# readable by the service account:
#   printf '%s' '<token>=<uid>' | gcloud secrets create aimyear-v4-tokens --project aimyear-app --data-file=-
#   gcloud secrets add-iam-policy-binding aimyear-v4-tokens --project aimyear-app \
#     --member serviceAccount:aimyear-mcp@aimyear-app.iam.gserviceaccount.com --role roles/secretmanager.secretAccessor
# After the first deploy, the run.app host in Firebase Auth's authorized domains, so the OAuth
# consent page can sign in there. The /tick scheduler job for v4, aimyear-v4-tick (us-central1,
# every minute, POST https://api.aimyear.com/tick with an OIDC token of aimyear-tick-invoker,
# audience https://api.aimyear.com/tick) sends pushes, automatic WIP todos and, with V4_EMAIL=1,
# weekly emails.
set -euo pipefail

PROJECT=aimyear-app
REGION=europe-west1
SERVICE=aimyear-mcp-v4
SA=aimyear-mcp@aimyear-app.iam.gserviceaccount.com

# Not secrets (docs/DEVELOPMENT.md, "Hosted"): the Claude federation of the same service account.
# Entries are separated by ";" (gcloud's ^;^ delimiter), so a value may hold commas
# (AIMYEAR_PRO_UIDS is a comma-separated list).
ENV="AIMYEAR_PROJECT=$PROJECT;AIMYEAR_TZ=Europe/Madrid;AIMYEAR_V4_ROOT=v4/main;TYPESAFE_MODEL=jev-latest"
ENV="$ENV;ANTHROPIC_FEDERATION_RULE_ID=fdrl_0198djrEA7bomAzumR9kS1JZ;ANTHROPIC_ORGANIZATION_ID=56f90d91-0756-4604-8e94-314f3195fd24"
ENV="$ENV;ANTHROPIC_SERVICE_ACCOUNT_ID=svac_01VanbEzt25gH1b31N8oMmWS;ANTHROPIC_WORKSPACE_ID=wrkspc_012JqUtDCHQ6CErwifVXb6RD"
[ -n "${AIMYEAR_PRO_UIDS:-}" ] && ENV="$ENV;AIMYEAR_PRO_UIDS=$AIMYEAR_PRO_UIDS"
ENV="$ENV;V4_ONBOARDING_AI_QUOTA=${V4_ONBOARDING_AI_QUOTA:-30}"
ENV="$ENV;AIMYEAR_TICK_INVOKER=aimyear-tick-invoker@aimyear-app.iam.gserviceaccount.com"
[ -n "${WIP_OAUTH_CLIENT_ID:-}" ] && ENV="$ENV;WIP_OAUTH_CLIENT_ID=$WIP_OAUTH_CLIENT_ID"
[ -n "${OPENAI_APPS_CHALLENGE:-}" ] && ENV="$ENV;OPENAI_APPS_CHALLENGE=$OPENAI_APPS_CHALLENGE"
[ "${V4_EMAIL:-}" = 1 ] && ENV="$ENV;AIMYEAR_V4_EMAIL=1;AWS_ROLE_ARN=arn:aws:iam::539247463479:role/aimyear-mcp-ses;AWS_REGION=us-east-1"

SECRETS="AIMYEAR_TOKENS=aimyear-v4-tokens:latest,TYPESAFE_API_KEY=typesafe-api-key:latest,PROBLEMS_PUBLIC_KEY=PROBLEMS_PUBLIC_KEY:latest,REVENUECAT_SECRET_KEY=REVENUECAT_SECRET_KEY:latest"
[ "${V4_POSTING:-}" = 1 ] && SECRETS="$SECRETS,AIMYEAR_SOCIAL_KEY=AIMYEAR_SOCIAL_KEY:latest"
SECRETS="$SECRETS,SOCIAL_LINK_SECRET=social-link-secret:latest"
[ -n "${WIP_OAUTH_CLIENT_ID:-}" ] && SECRETS="$SECRETS,WIP_OAUTH_CLIENT_SECRET=wip-oauth-client-secret:latest"

# The service's own URL is the OAuth issuer, and it is only known once the service exists:
# take it from an earlier deploy, else deploy once and set it in a second revision.
URL=$(gcloud run services describe "$SERVICE" --project "$PROJECT" --region "$REGION" --format='value(status.url)' 2>/dev/null || true)
# The permanent address (Cloud Run domain mapping, Route 53 CNAME to ghs.googlehosted.com, 2026-12-07).
# It is the OAuth issuer and the address the v4 app calls. V4_BASE_URL overrides it.
PUBLIC_URL="${V4_BASE_URL:-https://api.aimyear.com}"
ENV="$ENV;AIMYEAR_BASE_URL=$PUBLIC_URL"

gcloud run deploy "$SERVICE" --source . --project "$PROJECT" --region "$REGION" \
  --service-account "$SA" --allow-unauthenticated \
  --command node --args dist/v4/index.js \
  --set-env-vars "^;^$ENV" \
  --update-secrets "$SECRETS" \
  --quiet

echo "v4: $PUBLIC_URL/mcp   health: $PUBLIC_URL/health   (Cloud Run URL: ${URL:-new service})"
echo "The host of PUBLIC_URL must be in Firebase Auth's authorized domains (api.aimyear.com is, since 2026-12-07)."
