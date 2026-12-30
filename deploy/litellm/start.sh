#!/bin/sh
set -eu

VERCEL_AI_GATEWAY_API_BASE="${VERCEL_AI_GATEWAY_API_BASE:-https://ai-gateway.vercel.sh/v1}"
VERCEL_AI_GATEWAY_API_BASE="${VERCEL_AI_GATEWAY_API_BASE%/}"
export VERCEL_AI_GATEWAY_API_BASE
export VERCEL_AI_GATEWAY_LANGUAGE_MODEL_URL="${VERCEL_AI_GATEWAY_API_BASE%/v1}/v4/ai/language-model"
export VERCEL_AI_GATEWAY_GENERATION_URL="$VERCEL_AI_GATEWAY_API_BASE/generation"

if [ -n "${NEON_AI_GATEWAY_BASE_URL:-}" ]; then
  export NEON_AI_GATEWAY_CHAT_URL="${NEON_AI_GATEWAY_BASE_URL%/}/v1"
fi

if [ -n "${MIKKA_LITELLM_PRIVATE_CA_FILE:-}" ]; then
  # Keep public provider trust when adding the Cloudflare intercept CA.
  trust_bundle=$(mktemp)
  cat /etc/ssl/certs/ca-certificates.crt "$MIKKA_LITELLM_PRIVATE_CA_FILE" > "$trust_bundle"
  export SSL_CERT_FILE="$trust_bundle"
  export REQUESTS_CA_BUNDLE="$trust_bundle"
fi

config=/app/config.yaml
if [ -n "${MIKKA_LITELLM_MODELS:-}" ]; then
  # LiteLLM appends the fixed routes and keeps their private gateway settings.
  config=$(mktemp --suffix=.yaml)
  printf 'model_list: %s\ninclude: [/app/config.yaml]\n' "$MIKKA_LITELLM_MODELS" > "$config"
fi

exec litellm --config "$config" --port 4000 --host 0.0.0.0
