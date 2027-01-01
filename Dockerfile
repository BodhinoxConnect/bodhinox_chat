# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim AS dependencies
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates openssl && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json prisma.config.ts ./
COPY prisma ./prisma
# prisma.config.ts imports this file, and prisma generate runs before the rest of src is copied.
COPY src/lib/runtime/app-env.ts ./src/lib/runtime/app-env.ts
RUN npm ci && npm exec prisma generate

FROM dependencies AS builder
COPY . .
# NEXT_PUBLIC_* values are inlined by `next build`, so they must be present at build time.
# Railway passes a service variable of the same name as a build argument. Unset: the
# "Connect with Facebook" (Embedded Signup) button stays hidden, as before.
ARG NEXT_PUBLIC_META_APP_ID
ARG NEXT_PUBLIC_META_EMBEDDED_SIGNUP_CONFIG_ID
# "true" also offers WhatsApp Business app numbers (coexistence) in the popup; the server
# switch WHATSAPP_COEXISTENCE_ENABLED must be "true" too. Unset: off, as before.
ARG NEXT_PUBLIC_WHATSAPP_COEXISTENCE_ENABLED
# "true" shows WhatsApp Pay ("Pay in chat" and its settings); the server switch
# WHATSAPP_PAY_ENABLED must be "true" too. Unset: off, as before.
ARG NEXT_PUBLIC_WHATSAPP_PAY_ENABLED
# "true" offers Shopify and WooCommerce in the order triggers of rules and flows; the server switch
# EXTERNAL_ORDERS_ENABLED must be "true" too (web and worker). Unset: off, as before.
ARG NEXT_PUBLIC_EXTERNAL_ORDERS_ENABLED
# "true" shows the per-number WhatsApp calls switch in Settings; the server switch
# WHATSAPP_CALLING_ENABLED must be "true" too (web and worker). Unset: off, as before.
ARG NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED
# "true" (with the line above) shows the Call button and call permissions; the server switch
# WHATSAPP_CALLING_OUTBOUND_ENABLED must be "true" too (web and worker). Unset: off, as before.
ARG NEXT_PUBLIC_WHATSAPP_CALLING_OUTBOUND_ENABLED
# "true" (with calling) shows calling hours, the missed-call message and the call button in templates; the server switch
# WHATSAPP_CALL_HOURS_ENABLED must be "true" too (worker first, then web). Unset: off, as before.
ARG NEXT_PUBLIC_WHATSAPP_CALL_HOURS_ENABLED
# "true" shows call recording (settings, the Recording dot, the player); the server switch
# WHATSAPP_CALL_RECORDING_ENABLED must be "true" too (web and worker). Unset: off, as before.
ARG NEXT_PUBLIC_WHATSAPP_CALL_RECORDING_ENABLED
# "true" (with calling) shows Add teammate, join and hand over on live calls; the server switch
# WHATSAPP_CALL_BRIDGE_ENABLED must be "true" too, with WHATSAPP_CALL_TURN_URLS and _SECRET (web). Unset: off.
ARG NEXT_PUBLIC_WHATSAPP_CALL_BRIDGE_ENABLED
# "true" lets the browser post render errors to /api/ops/client-error (the server switch
# ERROR_TRACKING_ENABLED must be "true" too, with ERROR_TRACKING_DSN). Unset: the browser sends nothing, as before.
ARG NEXT_PUBLIC_ERROR_TRACKING_ENABLED
# "true" shows incoming webhook links in Settings > Integrations; the server switch
# INCOMING_HOOKS_ENABLED must be "true" too (web and worker). Unset: off, as before.
ARG NEXT_PUBLIC_INCOMING_HOOKS_ENABLED
# "true" shows tracked chat links and QR codes in Settings, the inbox and segments; the server switch
# CHAT_SOURCE_TRACKING_ENABLED must be "true" too (web and worker). Unset: off, as before.
ARG NEXT_PUBLIC_CHAT_SOURCE_TRACKING_ENABLED
# Backlog 299: "true" shows web addresses as a choice for tracked links and QR codes; the server switch
# QR_WEB_LINKS_ENABLED must be "true" too, with the tracked links on (web). Unset: off, as before.
ARG NEXT_PUBLIC_QR_WEB_LINKS_ENABLED
# "true" lets a campaign be set up on a template still in review (it sends once Meta approves it); the server switch
# TEMPLATE_APPROVAL_AUTOSEND_ENABLED must be "true" too (web and worker). Unset: off, as before.
ARG NEXT_PUBLIC_TEMPLATE_APPROVAL_AUTOSEND_ENABLED
# "true" shows the delivery time limit on templates; the server switch
# TEMPLATE_TTL_ENABLED must be "true" too (web and worker). Unset: off, as before.
ARG NEXT_PUBLIC_TEMPLATE_TTL_ENABLED
# "true" shows the tag for failed campaign contacts and the combined campaign report; the server switch
# CAMPAIGN_FAILURE_TAG_ENABLED must be "true" too (web and worker). Unset: off, as before.
ARG NEXT_PUBLIC_CAMPAIGN_FAILURE_TAG_ENABLED
# "true" shows A/B tests of campaign messages in the campaign wizard and on the campaign page; the server switch
# CAMPAIGN_AB_TEST_ENABLED must be "true" too (web and worker). Unset: off, as before.
ARG NEXT_PUBLIC_CAMPAIGN_AB_TEST_ENABLED
# "true" shows "Approve new devices" and members' sessions in Settings > Login & security; the server switch
# LOGIN_DEVICE_ALERTS_ENABLED must be "true" too (web and worker). Unset: off, as before.
ARG NEXT_PUBLIC_LOGIN_DEVICE_ALERTS_ENABLED
# "true" shows two-step login for the team in Settings > Login & security, the reminder to set it up and the reset button
# in the console; the server switch MFA_TEAM_ENFORCEMENT_ENABLED must be "true" too. Unset: off, as before.
ARG NEXT_PUBLIC_MFA_TEAM_ENFORCEMENT_ENABLED
# "true" shows members' login phones in Settings > Team; the server switch MFA_WHATSAPP_CODE_ENABLED must be "true" too.
# Unset: off, as before.
ARG NEXT_PUBLIC_MFA_WHATSAPP_CODE_ENABLED
# v2.3-c: "true" shows codes by SMS and members' login phones in Settings; the server switch MFA_SMS_CODE_ENABLED must be "true" too.
# Unset: off, as before.
ARG NEXT_PUBLIC_MFA_SMS_CODE_ENABLED
# "true" shows the allowed IP addresses in Settings > Login & security and the console's switch to turn a list off; the
# server switches IP_ALLOWLIST_ENABLED and RATE_LIMIT_REAL_IP_ENABLED must be "true" too. Unset: off, as before.
ARG NEXT_PUBLIC_IP_ALLOWLIST_ENABLED
# v2.4-f: "true" shows the Web forms button on the Forms page; the server switch WEB_FORMS_ENABLED must be "true" too.
# Unset: off, as before.
ARG NEXT_PUBLIC_WEB_FORMS_ENABLED
# v2.4-i: "true" shows the extra DM wordings field in the flow editor; sending follows DM_VARIATIONS_ENABLED.
# Unset: off, as before.
ARG NEXT_PUBLIC_DM_VARIATIONS_ENABLED
# v2.4-g: "true" shows the Mailchimp card, a web form's Send to Mailchimp section and the flow action Add to Mailchimp list;
# the server switch EMAIL_TOOLS_ENABLED must be "true" too. Unset: off, as before.
ARG NEXT_PUBLIC_EMAIL_TOOLS_ENABLED
# v2.3-a: "true" shows Settings > Channels > SMS;
# the server switch SMS_ENABLED must be "true" too. Unset: off, as before.
ARG NEXT_PUBLIC_SMS_ENABLED
# v2.3-b: "true" shows SMS in campaigns, flows and store rules and the SMS consent switch on a contact;
# the server switches SMS_ENABLED and SMS_CAMPAIGNS_ENABLED must be "true" too. Unset: off, as before.
ARG NEXT_PUBLIC_SMS_CAMPAIGNS_ENABLED
# v2.3-d: "true" shows the backup SMS settings and results;
# the server switches SMS_ENABLED, SMS_CAMPAIGNS_ENABLED and SEND_FALLBACK_ENABLED must be "true" too. Unset: off, as before.
ARG NEXT_PUBLIC_SEND_FALLBACK_ENABLED
# v2.3-e: "true" shows the backup email settings and results;
# the server switches SEND_FALLBACK_ENABLED and SEND_FALLBACK_EMAIL_ENABLED must be "true" too. Unset: off, as before.
ARG NEXT_PUBLIC_SEND_FALLBACK_EMAIL_ENABLED
# v3.0-h: "true" shows the Carousel tab in the inbox's Send products dialog;
# the server switch PRODUCT_CAROUSEL_ENABLED must be "true" too. Unset: off, as before.
ARG NEXT_PUBLIC_PRODUCT_CAROUSEL_ENABLED
# The deployed commit, shown on Khaga Support page notes (next.config.ts env NEXT_PUBLIC_BUILD_SHA).
ARG RAILWAY_GIT_COMMIT_SHA
ENV NEXT_TELEMETRY_DISABLED=1
# The type check inside next build needs more than 3 GB of heap; it leaves out the test files
# (tsconfig.build.json). Same limit as CI; build step only.
RUN NODE_OPTIONS=--max-old-space-size=6144 npm run build

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates openssl && rm -rf /var/lib/apt/lists/*
COPY --from=builder --chown=node:node /app/.next/standalone ./
COPY --from=builder --chown=node:node /app/.next/static ./.next/static
COPY --from=builder --chown=node:node /app/public ./public
COPY --from=builder --chown=node:node /app/deploy ./deploy
USER node
EXPOSE 3000
# NODE_MAX_OLD_SPACE_MB (digits only) adds --max-old-space-size to NODE_OPTIONS; unset or not a
# number: Node's default heap, as before. exec keeps node as PID 1, so SIGTERM reaches it directly.
CMD ["sh", "-c", "case \"${NODE_MAX_OLD_SPACE_MB:-}\" in ''|*[!0-9]*) ;; *) export NODE_OPTIONS=\"${NODE_OPTIONS:+$NODE_OPTIONS }--max-old-space-size=$NODE_MAX_OLD_SPACE_MB\" ;; esac; exec node server.js"]
