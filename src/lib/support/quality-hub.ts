// Khaga Support test cases: which Quality Hub modules (the support app's test guide, 17 modules) a page
// of the app may be tested under, and the shape of a test case id. A tester's bug note can carry a test
// case only when the test's module is one of its page's modules (testing-team tickets spec §3). No server
// imports: the Send box and the server use the same map. Kept apart from areas.ts, whose ROUTE_MODULES
// is a display label per first path segment and does not line up one to one with the Quality Hub.

/** A Quality Hub test case id, e.g. CON-PPL-01 or GS-HOMECHARTS-04 (shared with the support app). */
export const TEST_CASE_ID = /^[A-Z]{2,5}-[A-Z0-9]{2,12}-\d{2,3}$/;

/** The 17 Quality Hub module ids and their titles (the shared contract in docs/support-link/test-vectors.json). */
export const QUALITY_HUB_MODULES = {
  "getting-started": "Getting started",
  "team-roles": "Team & roles",
  "whatsapp-setup": "WhatsApp setup",
  inbox: "Inbox",
  contacts: "Contacts",
  automation: "Automation",
  templates: "Templates",
  campaigns: "Campaigns",
  ai: "AI",
  forms: "Forms",
  appointments: "Appointments",
  sales: "Sales",
  store: "Store",
  payments: "Payments",
  instagram: "Instagram",
  analytics: "Analytics",
  settings: "Settings",
} as const;
export type QualityHubModule = keyof typeof QUALITY_HUB_MODULES;

/** Path prefix -> the modules a page under it may be tested under. Longest prefix wins. */
export const PAGE_MODULES: Readonly<Record<string, readonly QualityHubModule[]>> = {
  "/dashboard": ["getting-started"],
  "/notifications": ["getting-started"],
  "/workspaces": ["getting-started"],
  "/inbox": ["inbox"],
  "/whatsapp/inbox": ["inbox"],
  "/instagram/inbox": ["inbox", "instagram"],
  "/contacts": ["contacts"],
  "/automation": ["automation"],
  "/automations": ["automation"],
  "/flows": ["automation"],
  "/sequences": ["automation"],
  "/templates": ["templates"],
  "/broadcasts": ["campaigns", "templates"],
  "/agents": ["ai"],
  "/calling-agent": ["ai"],
  "/forms": ["forms"],
  "/appointments": ["appointments"],
  "/pipelines": ["sales"],
  "/tasks": ["sales"],
  "/commerce/payments": ["payments"],
  "/commerce": ["store"],
  "/instagram": ["instagram"],
  "/ads": ["instagram"],
  "/analytics": ["analytics"],
  "/reports": ["analytics"],
  "/settings": ["settings", "team-roles", "whatsapp-setup", "ai", "getting-started"],
  "/whatsapp": ["whatsapp-setup"],
  // No test case can be attached on these.
  "/support": [],
  "/platform": [],
};

const PREFIXES = Object.keys(PAGE_MODULES).sort((a, b) => b.length - a.length);

/** The Quality Hub module ids a page may be tested under ([] for none). The query string and hash are ignored. */
export function qualityHubModules(pathname: string): QualityHubModule[] {
  const path = pathname.split(/[?#]/)[0].replace(/\/+$/, "") || "/";
  const prefix = PREFIXES.find((p) => path === p || path.startsWith(`${p}/`));
  return prefix ? [...PAGE_MODULES[prefix]] : [];
}

/** The modules every one of these pages shares, in the first page's order ([] when none or no pages). */
export function commonModules(paths: string[]): QualityHubModule[] {
  if (!paths.length) return [];
  const [first, ...rest] = paths.map(qualityHubModules);
  return first.filter((m) => rest.every((list) => list.includes(m)));
}

export const moduleTitle = (id: string): string => (QUALITY_HUB_MODULES as Record<string, string>)[id] ?? id;

/** The id as the member typed it, upper-cased and trimmed (the Send box shows it this way). */
export const normalizeTestCaseId = (v: string): string => v.trim().toUpperCase();
