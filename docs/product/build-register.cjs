// Source of the Module & Feature Register. Edit the rows, then: node docs/product/build-register.cjs
// Row: [feature, status, note]. Status: B = Build, H = Hide, R = Required.
const fs = require('fs');
const path = require('path');
const IG = 'Waiting for Meta app review (INSTAGRAM_ENABLED off). Confirm in Railway';
const ADS = 'Waiting for Meta app review (META_ADS_ENABLED off). Confirm in Railway';
const modules = [
['HOME', 'Home / Dashboard', [
['Home page with greeting, KPIs and charts (7/30/90 days)','B'],['WhatsApp number health strip (status, quality, limit)','B'],
['Setup checklist and quick actions','B'],['Start-from-a-template starters','B']]],
['AUTH', 'Sign-in, Users & Workspaces', [
['Email sign-up, login, verify, password reset','B'],['Two-step verification (TOTP, recovery codes)','B'],
['Google sign-in','B','Needs Google keys in Railway. Confirm'],['Roles: owner, admin, agent, viewer; invitations','B'],
['Multiple workspaces per login, switcher, workspace link (/w/slug)','B'],['Ownership transfer, profile, own language','B']]],
['INBOX', 'Team Inbox', [
['WhatsApp chats: text, media, template, interactive, reactions, quotes','B'],['24-hour window rules','B'],
['Assign, resolve, reopen, pending; unassigned and mine views','B'],['Saved views, filters, folders, labels, tags, search','B'],
['Pinned chats, quick-chat strip, bulk select (assign, resolve, label, mark read)','B'],
['Mark as unread (single chat)','B'],['Internal notes with @mentions','B'],['Bot pause / human handoff / resume later','B'],
['Delivery and read times','B'],['Chat export to CSV','B'],['Contact side panel (orders, payments, deals, chat handling history)','B','The full activity timeline is on the contact profile, not the side panel'],
['Assignment mode, routing rules, working hours, away reply, reply-time target','B'],
['Agent visibility: all, or own + team + unassigned','B'],['Teams (groups) and per-channel member access','B'],
['Send-failure "Needs review" screen','B'],
['Instagram DMs in the same inbox','H',IG],['Bulk mark as unread','R','Only bulk mark read exists'],
['Show "customer deleted this message"','R','Meta sends the notice; it is ignored today'],
['Hide a message from the team ("delete for me")','R','Meta allows no delete for the customer'],['Holiday dates for away replies','R','Gap vs Gallabox (V1.1); see missing-features-verified.md'],['Customer rating after a chat is closed','R','Gap vs HubSpot (V1.1); see missing-features-verified.md'],['Support tickets with number, priority and type','R','Competitor gap (V2); see missing-features-verified.md'],['Email inbox and sync','R','Competitor gap (V2); see missing-features-verified.md'],['Customer name and details filled into saved replies','R','Major gap vs AiSensy, WATI, DoubleTick, Interakt (effort: few days); see complete-gap-report.md'],['Warning when two people are in the same chat','R','Major gap vs Zixflow, respond.io (effort: few days); see complete-gap-report.md'],['AI rewrites and polishes a reply before sending','R','Major gap vs AiSensy, WATI, DoubleTick (effort: few days); see complete-gap-report.md']]],
['CONTACT', 'Contacts (CRM)', [
['Contacts with CSV import/export, dedupe, merge','B'],['Contact profile page with activity feed','B'],['Owner, tags, tag categories, notes','B'],
['Custom fields (text, number, date, choice) and workspace attributes','B'],['Segments (saved filters, shop conditions)','B'],['Static lists','B'],
['Opt-in / opt-out record, STOP/START, block','B']]],
['CAMP', 'Campaigns (Broadcasts & Templates)', [
['Broadcasts to all / tag / field / CSV / segment / list','B'],['Scheduled campaigns','B','Plan feature'],['Retargeting by earlier outcome','B','Plan feature'],
['Link click tracking','B','Plan feature'],['API campaigns','B','Plan feature'],['Message templates: standard, carousel, authentication, limited-time offer','B'],
['Template gallery','B'],['WhatsApp Forms (Meta Flows) builder','B'],['Campaign reports and compare','B'],['Automatic retry of failed campaign messages','R','Today: automatic only when Meta says we send too fast; otherwise a Retry failed button. AiSensy/WATI gap (V1.1)'],['Message cost before sending and spend per campaign','B','Built. Shows nothing until the message rate card is filled (launch job)'],['WhatsApp link and QR code generator','R','AiSensy/WATI gap (V1.1); see whatsapp-aisensy-wati-gap.md'],['SMS or RCS when a campaign message fails','R','Competitor gap (V2); see missing-features-verified.md'],['Marketing Messages Lite (Meta improved marketing delivery)','R','Major gap vs AiSensy, WATI, DoubleTick, Interakt (effort: 1-2 weeks); see complete-gap-report.md'],['A/B test campaign messages','R','Major gap vs AiSensy (effort: 1-2 weeks); see complete-gap-report.md']]],
['AUTO', 'Automation', [
['Visual flow builder (canvas and simple builder)','B'],['Flow versions, publish, dry run, run inspection and replay','B'],
['Keywords, default reply, welcome, away (Basic)','B'],['Rules (trigger, condition, action)','B'],['WhatsApp sequences','B'],
['Ask question (text, number, date, yes/no, email, phone) and media/location/address','B'],['Condition, Randomizer, Smart delay, Actions','B'],
['Triggers: keyword, new contact, tag, order, payment, form, deal stage, cart, appointment, ad click','B'],
['Starter templates and AI flow generator (WhatsApp)','B'],
['Google Sheets connection and flow step','H','GOOGLE_SHEETS_ENABLED off (needs Google app verification). Still shown as unavailable'],
['AI flow generator for Instagram','R','Server part built; no screen offers it yet (V1.1). See docs/v1-ui/KHAGA_AI_INSTAGRAM_HANDOVER.md'],['Birthday and date-based messages, repeating yearly','H','Built on main 8 Dec (contact_date trigger, yearly option) behind AUTOMATION_RULES_INTO_FLOWS_ENABLED, off by default. Switch on in Railway after testing'],['New leads from ads and forms get an owner and an instant follow-up','R','Gap vs Bigin, Kylas, TeleCRM (V1.1); see missing-features-verified.md']]],
['IGAUTO', 'Instagram Channel', [
['Connect Instagram accounts (Instagram Login / Unified Login / Page login)','H',IG],['Instagram inbox: receive and send','H',IG],
['Comment-to-DM, live comment, story reply triggers','H',IG],['Guided setup: auto-DM links from comments','H',IG],
['Conversation starters, persistent menu, ref links','H',IG],['Instagram sequences and scheduled automations','H',IG + '; scheduled also has its own flag'],
['Instagram AI auto-reply with quick replies','H',IG],['Instagram insights page','H',IG],['Re-run automations on old comments; DM variations','R','Competitor gap (V2)'],['Backup public reply when the DM is refused','R','Zorcha gap (V1.1); see instagram-zorcha-gap.md'],['User-set hourly DM limit','R','Zorcha gap (V1.1); see instagram-zorcha-gap.md'],['Trigger when someone shares your post in DM','R','Zorcha gap (V1.1); see instagram-zorcha-gap.md'],['Ignore comment-thread replies; cap on public replies','R','Zorcha gap (V1.1); see instagram-zorcha-gap.md'],['AI writes the FAQ list','R','Zorcha gap (V1.1); see instagram-zorcha-gap.md'],['Link-in-bio without a shop: social links, Instagram grid, analytics','R','A link page exists for shops. Zorcha gap (V2); see instagram-zorcha-gap.md'],['Web lead forms sent from a DM','R','Zorcha gap (V2); see instagram-zorcha-gap.md'],['Digital product delivery on Instagram','R','Zorcha gap (V2); see instagram-zorcha-gap.md'],['Webinars, events, courses and tips','R','Zorcha gap (V2); see instagram-zorcha-gap.md'],['Share-to-Story trigger','H','Needs a live capture from Meta first'],
['Human Agent (7-day reply window)','H','Needs Meta Human Agent approval'],['Conversions API from Instagram flows','H','Needs Meta approval'],['Hide or delete comments, including spam','R','Major gap vs DelightChat, Inro, SuperProfile (effort: 1-2 weeks); see complete-gap-report.md'],['Comment DMs for a chosen ad or boosted post','R','Major gap vs WATI, InstantDM, LinkDM, Zorcha (effort: 1-2 weeks); see complete-gap-report.md'],['Set up the auto DM before the post is published','R','Major gap vs Inro, InstantDM, LinkDM, SuperProfile (effort: several weeks); see complete-gap-report.md'],['Follower and audience statistics','R','Major gap vs InstantDM, Zorcha (effort: 1-2 weeks); see complete-gap-report.md']]],
['AI', 'Khaga AI (AI agents)', [
['AI agents: setup, instructions, tone, working hours, channels','B','Off per workspace until an admin turns it on'],
['Knowledge base: files, text, website crawl, hybrid search','B'],['AI auto-reply on WhatsApp','B'],['Suggested replies and chat summaries','B'],
['Lead scoring and intent','B','Off by default'],['Playground, quality, learnings, usage','B'],['Managed AI (Bodhinox key) or own API key','B','Platform AI keys must be set'],
['AI credits per plan','B'],['AI agent actions in other systems and customer memory','R','AiSensy/WATI gap (V2); see whatsapp-aisensy-wati-gap.md'],['AI fills contact details and moves the deal stage','R','Gap vs Gallabox, DoubleTick (V1.1); see missing-features-verified.md'],['AI sales agent builds the cart and sends the payment link','R','Major gap vs AiSensy, WATI, Interakt (effort: 1-2 weeks); see complete-gap-report.md'],['AI understands voice notes; voice notes shown as text','R','Major gap vs WATI, DoubleTick, Periskope (effort: 1-2 weeks); see complete-gap-report.md'],['AI replies with buttons, product photos and documents','R','Major gap vs AiSensy, WATI, Gallabox (effort: 1-2 weeks); see complete-gap-report.md']]],
['SALES', 'Sales (Pipelines & Appointments)', [
['Pipelines, stages, deals, win rate','B'],['Appointments: services, staff, locations, holidays','B','Plan feature'],['Public booking page and manage link','B'],
['Booking reminders and feedback','B'],['Paid bookings (Razorpay)','B'],['Zoom meetings and attendance','H','ZOOM_ENABLED off (Zoom app not approved). Still shown as unavailable'],['Follow-up tasks on contacts, deals and chats, with due alerts and My tasks','R','Gap vs HubSpot, Indian CRMs (V1.1); see missing-features-verified.md'],['Quote with GST as a PDF with a payment link, from a deal','R','Gap vs HubSpot, Zoho, Freshsales, Kylas (V1.1); see missing-features-verified.md'],['Tap to call and note the call result','R','Gap vs Indian CRMs (V1.1); see missing-features-verified.md'],['Company records linking several contacts','R','Competitor gap (V2); see missing-features-verified.md'],['Deal import and export by CSV','R','Competitor gap (V2); see missing-features-verified.md'],['Google Calendar two-way sync','R','Competitor gap (V2); see missing-features-verified.md']]],
['SHOP', 'Commerce & Online Store', [
['Product catalogue, variants, stock, categories','B'],['CSV, Shopify and WooCommerce import','B'],['WhatsApp catalogue sync and cart orders','B'],
['Public online store with themes and editor','B','Plan feature'],['Checkout, coupons, automatic discounts, price rules, gift, store credit, loyalty','B'],
['Cash on delivery, pickup, local delivery, shipping zones','B'],['Orders, returns, refunds, quotes, counter sale','B'],['Payments via Razorpay with reconciliation','B','Needs the workspace Razorpay account'],
['GST invoices','B'],['Abandoned-cart, back-in-stock, review requests','B'],['Customer accounts and order tracking','B'],['Pre-orders, bundles, digital products','B'],
['Shop marketing: segments, email campaigns, referrals, affiliates, link-in-bio','B'],['Shop reports and live view','B'],
['Shiprocket shipping','B','Plan feature'],['Delhivery and Shipway couriers','H','Not tested against live APIs. Usable unless DELHIVERY_DISABLED and SHIPWAY_DISABLED are set in Railway (launch job)'],['Pay inside the chat (WhatsApp Pay)','R','AiSensy/WATI gap (V2); see whatsapp-aisensy-wati-gap.md'],['Reminder for an unpaid payment link','R','Gap vs Interakt, WhatChimp (V1.1); see missing-features-verified.md'],['Ask cash-on-delivery buyers to pay online','R','Gap vs Interakt (V1.1); see missing-features-verified.md'],['Abandoned-cart reminder series, WooCommerce too','R','Major gap vs AiSensy, WATI, Interakt (effort: 1-2 weeks); see complete-gap-report.md']]],
['ADS', 'Ads (Click-to-WhatsApp & Meta Ads)', [
['Ad-click source tracking and ad_click trigger','B','Works without Meta approval'],['Ads reporting, accounts and lead forms','H','Waiting for Meta app review (META_ADS_ENABLED off). Still shown as unavailable. Confirm in Railway'],
['Create and manage ads, budgets, audiences','H',ADS + '; META_ADS_MANAGE_ENABLED too']]],
['REPORT', 'Analytics & Reports', [
['Overview, conversations, team, campaigns analytics','B'],['Saved and shared reports, PDF export','B','Advanced reports are a plan feature'],['Scheduled report emails','B'],['Sales reports by salesperson and sales targets','R','Gap vs Most CRMs (V1.1); see missing-features-verified.md'],['AI review of all chats for unhappy customers and agent quality','R','Competitor gap (V2); see missing-features-verified.md']]],
['INTEG', 'Integrations & Developers', [
['Official WhatsApp Cloud API connection (embedded signup, several numbers)','B'],['Public API (v1) and API keys','B','Plan feature'],
['Outbound signed webhooks with delivery log','B'],['MCP server (for AI assistants)','B','Package still uses the original project name; rename before publishing'],['Live updates in the app','B'],['Website chat widget','R','Competitor gap (V1.1)'],['Incoming webhook trigger and Zapier / Pabbly app','R','Competitor gap (V1.1)'],['WhatsApp calling','R','Competitor gap (V2)'],
['More webhook events (contacts, tags)','R','Deal, form, order and shipping events already exist'],['Use a number that is also on the WhatsApp Business app (coexistence)','R','AiSensy/WATI gap (V1.1); see whatsapp-aisensy-wati-gap.md'],['HubSpot, Zoho, Salesforce and LeadSquared connections','R','AiSensy/WATI gap (V2); see whatsapp-aisensy-wati-gap.md'],['Import leads from IndiaMART','R','Gap vs Kylas, TeleCRM, DoubleTick (V1.1); see missing-features-verified.md'],['WhatsApp groups and Tally connection (ask customers first)','R','Competitor gap (V2); see missing-features-verified.md'],['Website lead forms and pop-ups','R','Major gap vs WATI, BiteSpeed, SleekFlow (effort: 1-2 weeks); see complete-gap-report.md'],['Send Instagram leads to email tools (Mailchimp and others)','R','Major gap vs InstantDM, LinkDM, ManyChat (effort: 1-2 weeks); see complete-gap-report.md'],['Make and n8n apps','R','Major gap vs AiSensy, WATI, Gallabox (effort: 1-2 weeks); see complete-gap-report.md']]],
['BILL', 'Billing & Plans', [
['Plans Free, Starter, Growth, Scale, Enterprise with limits','B'],['Razorpay subscriptions, GST invoices, upgrade/downgrade','B','Confirm Razorpay keys are live'],
['7-day trial (14 with payment method)','B'],['Add-ons (seats, numbers, AI packs, storage)','B'],['Usage meters and limit warnings','B'],['Public pricing page','B']
,['Published prices and online checkout on the pricing page','R','Live page says online plans are not available yet. V1 blocker']]],
['SETTINGS', 'Settings, Notifications & Compliance', [
['Settings: profile, security, appearance, workspace, time zone','B'],['Notifications (in-app and email digest)','B'],['Quick replies, media library','B'],
['Audit log','B','Plan feature'],['Privacy: workspace data export, deletion','B'],['Languages: English, Spanish, Portuguese, Korean','B'],
['Hindi and Indian languages','R','Likely important for India; confirm in Step 2'],['Phone app (add to home screen first)','R','AiSensy/WATI gap (V2); see whatsapp-aisensy-wati-gap.md']]],
['SUPPORT', 'Khaga Support (help for your customers)', [
['Support panel, /support page, tickets','H','KHAGA_SUPPORT_ENABLED off until ready'],['Link to the SOP support app','H','Needs SUPPORT_LINK secrets'],
['Public help, privacy, terms, data-deletion pages','B']]],
['PLATFORM', 'Platform Console (for Bodhinox staff only)', [
['Subscribers, plans, entitlement overrides, revenue','B'],['Platform team, announcements, demo workspace','B'],['AI keys, model prices, AI cost','B'],['Health, worker, audit','B']]],
];

const word = { B: 'Build', H: 'Hide', R: 'Required' };
const esc = (v) => `"${String(v).replace(/"/g, '""')}"`;
const rows = [['ID','Module','Feature','Status','Note / reason','Release','Plan','Competitors have it','Priority','Verified on live app']];
const summary = ['# Bodhinox Connect: Module list', '', 'Source: `main` at e7b0df49 (8 Dec 2026), docs and code. The full feature list is in `module-feature-register-v4.csv`.', '', '| # | Module | Build | Hide | Required |', '|---|---|---|---|---|'];
modules.forEach(([code, name, feats], m) => {
  const count = { B: 0, H: 0, R: 0 };
  feats.forEach(([feature, status, note = ''], i) => {
    count[status]++;
    rows.push([`${code}-${String(i + 1).padStart(2, '0')}`, name, feature, word[status], note, status === 'R' ? 'To decide' : status === 'B' ? 'V1' : 'V1 if approved', '', '', '', 'No']);
  });
  summary.push(`| ${m + 1} | ${name} | ${count.B} | ${count.H} | ${count.R} |`);
});
fs.writeFileSync(path.join(__dirname, 'module-feature-register-v4.csv'), '﻿' + rows.map((r) => r.map(esc).join(',')).join('\r\n') + '\r\n');
const tot = (s) => rows.slice(1).filter((r) => r[3] === s).length;
summary.push(`| | **Total (${rows.length - 1} features)** | **${tot('Build')}** | **${tot('Hide')}** | **${tot('Required')}** |`, '',
  '**Status:** Build = in the code and switched on by default. Hide = in the code but switched off (approval or testing). Required = not built.', '',
  '**Not yet checked on app.bodhinoxconnect.in.** Production switches are set in Railway; confirm them there.');
fs.writeFileSync(path.join(__dirname, 'module-list.md'), summary.join('\n') + '\n');
console.log(rows.length - 1, 'features', tot('Build'), tot('Hide'), tot('Required'));
