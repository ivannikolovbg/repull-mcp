#!/usr/bin/env node
/**
 * @repull/mcp — Model Context Protocol server for the Repull API.
 *
 * Exposes a curated set of tools (discovery, introspection, reads, the
 * "start a Connect flow" entry points, and Studio) over stdio so MCP clients
 * (Claude Desktop, Cursor, Continue, etc.) can talk to api.repull.dev. A
 * small set of write tools (reservations.create/update, guests.create,
 * messaging.send) exist but are NOT registered by default — see
 * `REPULL_MCP_ENABLE_WRITES` / `parseWriteScopes()` / `registerWriteTools()`.
 *
 * Auth: requires the `REPULL_API_KEY` environment variable.
 *
 * Design notes for agents reading this file:
 *   - Tools mirror REST endpoints 1:1 — easy to reason about and to map errors.
 *   - Errors are surfaced as the full API envelope ({ error: { code, message,
 *     fix, docs_url, field, ... } }) so an agent can read `fix` and self-correct.
 *   - List tools accept the API's native `cursor` (opaque string) for paging;
 *     the MCP does NOT auto-paginate, because LLMs do better when they decide
 *     when to fetch the next page.
 *   - Mutating tools (connect-session creators, always on; reservations /
 *     guests / messaging writes, opt-in) accept an `idempotency_key`
 *     parameter that becomes the `Idempotency-Key` header.
 */

import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createRepullClient, RepullApiError, type RepullClient } from "./client.js";
import { registerStudioTools } from "./studio.js";
import { resolvePath, TOOL_PATHS } from "./openapi-paths.js";
import { DOCS_HOME, LLMS_FULL_URL, LLMS_INDEX_URL, filterDocs, parseDocIndex, sectionsForSlug } from "./repull-docs.js";

const PACKAGE_NAME = "@repull/mcp";
const PACKAGE_VERSION = "0.2.24";

/** Where the public OpenAPI spec lives. */
const OPENAPI_URL = "https://api.repull.dev/openapi.json";

function getApiKey(): string {
  const key = process.env.REPULL_API_KEY;
  if (!key) {
    process.stderr.write(
      `[${PACKAGE_NAME}] REPULL_API_KEY environment variable is required.\n` +
        `Get an API key at https://repull.dev/dashboard and pass it in your MCP client config.\n`
    );
    process.exit(1);
  }
  return key;
}

function getBaseUrl(): string {
  // `REPULL_API_URL` is the canonical name across the Repull SDK ecosystem;
  // `REPULL_API_BASE_URL` is the legacy name kept for backwards compatibility.
  return (
    process.env.REPULL_API_URL ??
    process.env.REPULL_API_BASE_URL ??
    "https://api.repull.dev"
  );
}

type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

function jsonText(value: unknown): {
  content: { type: "text"; text: string }[];
} {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(value as JsonValue, null, 2),
      },
    ],
  };
}

/**
 * Format a tool error so the agent sees the full Repull error envelope.
 * Critical: we expose `code`, `fix`, `docs_url`, `field` verbatim — agents
 * read these fields to self-correct without bouncing back to a human.
 */
function errorText(err: unknown): {
  content: { type: "text"; text: string }[];
  isError: true;
} {
  let payload: unknown;
  if (err instanceof RepullApiError) {
    payload = err.toMcpPayload();
  } else if (err instanceof Error) {
    payload = { error: { status: 0, message: err.message } };
  } else {
    payload = { error: { status: 0, message: String(err) } };
  }
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    isError: true,
  };
}

/** Strip undefined values so we don't send literal "undefined" in the query string. */
function compact<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) (out as Record<string, unknown>)[k] = v;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Write-tool gating. Mutating tools (reservations.create/update,
// guests.create, messaging.send) are opt-in via REPULL_MCP_ENABLE_WRITES —
// a comma-separated list of `domain:action` scopes. Default install (no env
// var) stays 100% read-only. See the README's "Write tools (opt-in)" section.
// ---------------------------------------------------------------------------

/** Every write scope a tool can be gated behind, mapped to the tool it unlocks. */
export const WRITE_SCOPE_TOOLS = {
  "reservations:create": "repull_create_reservation",
  "reservations:update": "repull_update_reservation",
  "guests:create": "repull_create_guest",
  "guests:update": "repull_update_guest",
  "messaging:send": "repull_send_conversation_message",
  "inquiries:preapprove": "repull_preapprove_conversation",
  "offers:send": "repull_send_special_offer",
  "offers:withdraw": "repull_withdraw_special_offer",
  "reservations:accept": "repull_accept_reservation_request",
  "reservations:decline": "repull_decline_reservation_request",
  "booking-properties:rename": "repull_rename_booking_property",
  "booking-rooms:update": "repull_update_booking_room",
  "rate-plans:update": "repull_update_listing_rate_plan",
} as const satisfies Record<string, string>;

export type WriteScope = keyof typeof WRITE_SCOPE_TOOLS;

const WRITE_SCOPES: readonly WriteScope[] = Object.keys(WRITE_SCOPE_TOOLS) as WriteScope[];

/**
 * Scopes that `*` / `all` does NOT enable — each must be named explicitly.
 *
 * These tools decide whether a booking happens and at what price (answer a
 * booking request, pre-approve an inquiry, offer a custom total). An operator
 * who set `all` months ago to unlock message-sending never agreed to them, so
 * the wildcard keeps meaning "the writes that existed when you opted in".
 */
export const EXPLICIT_ONLY_WRITE_SCOPES: ReadonlySet<WriteScope> = new Set<WriteScope>([
  "inquiries:preapprove",
  "offers:send",
  "offers:withdraw",
  "reservations:accept",
  "reservations:decline",
  "booking-properties:rename",
  "booking-rooms:update",
  "rate-plans:update",
]);

/** Tokens that mean "enable every write scope", checked case-insensitively. */
const WILDCARD_TOKENS = new Set(["*", "all"]);

export interface ParsedWriteScopes {
  /** The set of write scopes to actually register tools for. */
  enabled: Set<WriteScope>;
  /** Raw tokens from the env var that didn't match a known scope or wildcard. */
  unknown: string[];
}

/**
 * Parses `REPULL_MCP_ENABLE_WRITES` into a set of enabled write scopes.
 *
 * Forgiving of whitespace and case. Comma-separated. `*` or `all` (either
 * case) enables every write scope — documented in the README precisely
 * because it is a blunt instrument: it is easy to reason about ("this
 * install allows every write we currently ship") in a way that a silently
 * growing allowlist is not. Scopes in EXPLICIT_ONLY_WRITE_SCOPES are the
 * exception: the wildcard skips them, so they must be named one by one.
 * Unrecognised tokens are reported in `unknown` — never silently accepted —
 * so the caller can warn to stderr and name the valid scopes.
 */
export function parseWriteScopes(raw: string | undefined | null): ParsedWriteScopes {
  const enabled = new Set<WriteScope>();
  const unknown: string[] = [];

  if (!raw) return { enabled, unknown };

  const tokens = raw
    .split(",")
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length > 0);

  for (const token of tokens) {
    if (WILDCARD_TOKENS.has(token)) {
      for (const scope of WRITE_SCOPES) {
        if (!EXPLICIT_ONLY_WRITE_SCOPES.has(scope)) enabled.add(scope);
      }
      continue;
    }
    if ((WRITE_SCOPES as readonly string[]).includes(token)) {
      enabled.add(token as WriteScope);
      continue;
    }
    unknown.push(token);
  }

  return { enabled, unknown };
}

// ---------------------------------------------------------------------------
// Lightweight, in-process caches for discovery tools.
// OpenAPI changes rarely (per release); refetch every ~5 minutes is plenty.
// ---------------------------------------------------------------------------

let openApiCache: { fetchedAt: number; spec: Record<string, unknown> } | undefined;
const OPENAPI_TTL_MS = 5 * 60 * 1000;

async function fetchOpenApi(userAgent: string): Promise<Record<string, unknown>> {
  if (openApiCache && Date.now() - openApiCache.fetchedAt < OPENAPI_TTL_MS) {
    return openApiCache.spec;
  }
  const res = await fetch(OPENAPI_URL, {
    headers: { Accept: "application/json", "User-Agent": userAgent },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch OpenAPI spec (${res.status} ${res.statusText})`);
  }
  const spec = (await res.json()) as Record<string, unknown>;
  openApiCache = { fetchedAt: Date.now(), spec };
  return spec;
}

interface EndpointSummary {
  method: string;
  path: string;
  operationId: string | undefined;
  tag: string | undefined;
  summary: string | undefined;
  description: string | undefined;
}

function summarizeOpenApi(spec: Record<string, unknown>, opts: { tag?: string | undefined; search?: string | undefined }): EndpointSummary[] {
  const paths = (spec.paths as Record<string, Record<string, Record<string, unknown>>> | undefined) ?? {};
  const out: EndpointSummary[] = [];
  const search = opts.search?.toLowerCase();
  const tagFilter = opts.tag?.toLowerCase();
  for (const path of Object.keys(paths).sort()) {
    const methods = paths[path];
    if (!methods) continue;
    for (const method of Object.keys(methods)) {
      const m = method.toUpperCase();
      if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(m)) continue;
      const op = methods[method] as Record<string, unknown>;
      const tags = Array.isArray(op.tags) ? (op.tags as string[]) : [];
      const tag = tags[0];
      if (tagFilter && (!tag || tag.toLowerCase() !== tagFilter)) continue;
      const summary = typeof op.summary === "string" ? op.summary : undefined;
      const description = typeof op.description === "string" ? op.description : undefined;
      const operationId = typeof op.operationId === "string" ? op.operationId : undefined;
      if (search) {
        const hay = `${path} ${m} ${tag ?? ""} ${operationId ?? ""} ${summary ?? ""} ${description ?? ""}`.toLowerCase();
        if (!hay.includes(search)) continue;
      }
      out.push({ method: m, path, operationId, tag, summary, description });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Server bootstrap
// ---------------------------------------------------------------------------

/** Discovery + introspection + read + connect + studio tools — always registered. */
const READ_ONLY_TOOL_COUNT = 38;

async function main(): Promise<void> {
  const apiKey = getApiKey();
  const baseUrl = getBaseUrl();
  const userAgent = `${PACKAGE_NAME}/${PACKAGE_VERSION}`;
  const client = createRepullClient({ apiKey, baseUrl, userAgent });

  const { enabled: writeScopes, unknown: unknownScopes } = parseWriteScopes(
    process.env.REPULL_MCP_ENABLE_WRITES
  );

  if (unknownScopes.length > 0) {
    process.stderr.write(
      `[${PACKAGE_NAME}] REPULL_MCP_ENABLE_WRITES: ignoring unrecognised scope(s) ` +
        `${unknownScopes.map((s) => `"${s}"`).join(", ")}. Valid scopes: ` +
        `${WRITE_SCOPES.join(", ")}, or "*"/"all" for every write scope except ` +
        `${[...EXPLICIT_ONLY_WRITE_SCOPES].join(", ")} (name those explicitly).\n`
    );
  }

  if (writeScopes.size === 0) {
    process.stderr.write(
      `[${PACKAGE_NAME}] REPULL_MCP_ENABLE_WRITES not set — server is read-only ` +
        `(${READ_ONLY_TOOL_COUNT} tools). Set it to a comma-separated list of ` +
        `${WRITE_SCOPES.join(", ")} to enable mutating tools.\n`
    );
  } else {
    process.stderr.write(
      `[${PACKAGE_NAME}] write scopes enabled: ${[...writeScopes].sort().join(", ")} ` +
        `(${writeScopes.size} of ${WRITE_SCOPES.length} write tool(s) registered).\n`
    );
  }

  const server = new McpServer({
    name: PACKAGE_NAME,
    version: PACKAGE_VERSION,
  });

  registerDiscoveryTools(server, userAgent);
  registerIntrospectionTools(server, client);
  registerReadTools(server, client);
  registerWriteTools(server, client, writeScopes);
  registerConnectTools(server, client);
  registerStudioTools(server, client, { errorFormat: errorText });

  const transport = new StdioServerTransport();
  await server.connect(transport);

  const totalTools = READ_ONLY_TOOL_COUNT + writeScopes.size;
  process.stderr.write(
    `[${PACKAGE_NAME}] connected (base=${baseUrl}). ${totalTools} tools registered.\n`
  );
}

// ---------------------------------------------------------------------------
// Discovery tools — let the agent self-discover capabilities + read docs
// without leaving the conversation.
// ---------------------------------------------------------------------------

function registerDiscoveryTools(server: McpServer, userAgent: string): void {
  server.registerTool(
    "repull_list_endpoints",
    {
      title: "List Repull API endpoints (discovery)",
      description:
        "Returns a concise summary of every Repull REST endpoint (method, path, tag, summary). " +
        "Use this when the user asks 'what can Repull do?' or when you need to find a specific operation " +
        "by name. Optionally filter by tag (e.g. `Reservations`, `Pricing`, `Airbnb`) or free-text search " +
        "across path, operation ID, summary, and description. The full OpenAPI spec is at " +
        `${OPENAPI_URL} — fetch that directly only when you need request/response schemas.`,
      inputSchema: {
        tag: z.string().optional().describe(
          "Filter by OpenAPI tag (e.g. 'Reservations', 'Properties', 'Airbnb', 'Pricing', 'Connect'). Case-insensitive."
        ),
        search: z.string().optional().describe(
          "Free-text search across path, operation ID, summary, and description. Case-insensitive substring match."
        ),
      },
    },
    async ({ tag, search }) => {
      try {
        const spec = await fetchOpenApi(userAgent);
        const endpoints = summarizeOpenApi(spec, { tag, search });
        const info = (spec.info as Record<string, unknown>) ?? {};
        const tags = (spec.tags as Array<{ name: string; description?: string }>) ?? [];
        return jsonText({
          api_title: info.title,
          api_version: info.version,
          openapi_url: OPENAPI_URL,
          tags: tags.map((t) => ({ name: t.name, description: t.description })),
          total_endpoints: endpoints.length,
          endpoints,
        });
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "repull_get_docs",
    {
      title: "Fetch a Repull docs page (or list available docs)",
      description:
        "Reads a published docs page by `slug`. If `slug` is omitted, returns a list of available doc " +
        "slugs (optionally filtered by `category` or `search`). Use this when the user asks 'how do I X?' " +
        "or when you need a longer-form explanation than what fits in tool descriptions. Returns the raw " +
        "Markdown body so you can quote or summarize it.",
      inputSchema: {
        slug: z.string().optional().describe(
          "Doc slug — its path under https://repull.dev/docs/ (e.g. 'introduction', 'errors', 'channels/vrbo'). Omit to list available docs."
        ),
        category: z.string().optional().describe(
          "When listing, filter by section (e.g. 'channels', 'pms', or 'general' for top-level pages)."
        ),
        search: z.string().optional().describe(
          "When listing, free-text search across title and excerpt."
        ),
      },
    },
    async ({ slug, category, search }) => {
      try {
        const fetchText = async (url: string, code: string) => {
          const res = await fetch(url, { headers: { Accept: "text/plain", "User-Agent": userAgent } });
          if (!res.ok) {
            throw new RepullApiError({ status: res.status, message: `Failed to fetch ${url} (${res.status} ${res.statusText})`, code, docsUrl: DOCS_HOME });
          }
          return res.text();
        };
        const [index, full] = await Promise.all([
          fetchText(LLMS_INDEX_URL, "doc_list_failed"),
          fetchText(LLMS_FULL_URL, "doc_list_failed"),
        ]);
        const all = parseDocIndex(index, full);
        if (slug) {
          const clean = slug.replace(/^\/+|\/+$/g, "").replace(/^docs\//, "");
          const entry = all.find((d) => d.slug === clean);
          if (!entry) {
            throw new RepullApiError({
              status: 404,
              message: `Doc '${slug}' not found. Call repull_get_docs without a slug to see available docs.`,
              code: "doc_not_found",
              docsUrl: DOCS_HOME,
            });
          }
          const body = sectionsForSlug(full, clean, entry.title).join("\n\n");
          return jsonText({ ...entry, body: body || entry.excerpt, fullDocsText: LLMS_FULL_URL });
        }
        const docs = filterDocs(all, { category, search });
        return jsonText({ total: docs.length, docs, fullDocsText: LLMS_FULL_URL });
      } catch (err) {
        return errorText(err);
      }
    }
  );
}

// ---------------------------------------------------------------------------
// Introspection — let the agent figure out what THIS API key can do before
// trying actions it might not have access to.
// ---------------------------------------------------------------------------

function registerIntrospectionTools(server: McpServer, client: RepullClient): void {
  server.registerTool(
    "repull_whoami",
    {
      title: "Get the authed workspace, plan, and connected channels",
      description:
        "Returns a snapshot of the workspace tied to the current API key: plan info, usage, and the " +
        "list of connected PMS/OTA channels with their status. Call this first when an agent starts " +
        "a session — it tells you what the user has access to (e.g. 'Airbnb is connected, Booking.com " +
        "is not') so you can avoid suggesting actions that will fail. Combines `GET /v1/usage/tier` and " +
        "`GET /v1/connect` in a single call. Both sub-calls are best-effort; if either fails the other " +
        "is still returned.",
      inputSchema: {},
    },
    async () => {
      type Result = {
        api_base_url: string;
        plan?: unknown;
        plan_error?: unknown;
        connections?: unknown;
        connections_error?: unknown;
      };
      const result: Result = { api_base_url: getBaseUrl() };
      try {
        result.plan = await client.get(TOOL_PATHS.repull_whoami_usage);
      } catch (err) {
        result.plan_error = err instanceof RepullApiError ? err.toMcpPayload() : { error: { message: String(err) } };
      }
      try {
        result.connections = await client.get(TOOL_PATHS.repull_whoami_connect);
      } catch (err) {
        result.connections_error = err instanceof RepullApiError ? err.toMcpPayload() : { error: { message: String(err) } };
      }
      return jsonText(result);
    }
  );

  server.registerTool(
    "repull_health_check",
    {
      title: "Check Repull API health",
      description:
        "Returns the Repull API health status, version, and timestamp. Useful as a connectivity sanity " +
        "check before invoking other tools, or when troubleshooting a request that hung. Does not " +
        "require a valid API key on the API side, but the MCP server still requires `REPULL_API_KEY` to start.",
      inputSchema: {},
    },
    async () => {
      try {
        return jsonText(await client.get(TOOL_PATHS.repull_health_check));
      } catch (err) {
        return errorText(err);
      }
    }
  );
}

// ---------------------------------------------------------------------------
// Read tools — list and get for the most common entities.
// All list tools accept the API's opaque `cursor` (do NOT auto-paginate;
// agents prefer to decide when to fetch the next page).
// ---------------------------------------------------------------------------

export function registerReadTools(server: McpServer, client: RepullClient): void {
  // ---- Reservations ------------------------------------------------------
  server.registerTool(
    "repull_list_reservations",
    {
      title: "List reservations",
      description:
        "List reservations across every connected PMS and OTA. Supports cursor pagination plus filters " +
        "by status, platform, listing, and check-in date range. Common use cases: 'show me upcoming " +
        "reservations', 'how many cancellations this week', 'find Airbnb bookings for listing 4118'. " +
        "Returns `{ data: Reservation[], pagination: { nextCursor, hasMore, ... } }` — pass " +
        "`pagination.nextCursor` back as `cursor` to fetch the next page.",
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional().describe(
          "Page size (1–100). API defaults to 20 if omitted. Requests over 100 return a 422."
        ),
        cursor: z.string().optional().describe(
          "Opaque cursor returned in the previous response's `pagination.nextCursor`. Omit to fetch the first page."
        ),
        status: z.enum(["confirmed", "pending", "cancelled", "completed"]).optional().describe(
          "Filter by reservation status."
        ),
        platform: z.string().optional().describe(
          "Filter by booking platform (e.g. 'airbnb', 'booking', 'vrbo', 'tiket', 'plumguide', 'direct')."
        ),
        listing_id: z.string().optional().describe(
          "Filter to a single listing — pass the listing ID returned by `repull_list_listings` or `repull_list_properties`."
        ),
        check_in_after: z.string().optional().describe(
          "Check-in date >= this value (ISO date YYYY-MM-DD)."
        ),
        check_in_before: z.string().optional().describe(
          "Check-in date <= this value (ISO date YYYY-MM-DD)."
        ),
      },
    },
    async (args) => {
      try {
        return jsonText(await client.get(TOOL_PATHS.repull_list_reservations, { query: compact(args) }));
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "repull_get_reservation",
    {
      title: "Get a single reservation",
      description:
        "Fetch one reservation by its numeric ID. Returns the full reservation object including guest, " +
        "dates, pricing, payment, and platform-specific fields. Use this after `repull_list_reservations` " +
        "to drill into details, or when the user references a specific reservation ID.",
      inputSchema: {
        id: z.number().int().positive().describe("Reservation ID."),
      },
    },
    async ({ id }) => {
      try {
        return jsonText(await client.get(resolvePath(TOOL_PATHS.repull_get_reservation, { id })));
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "repull_quote_reservation",
    {
      title: "Quote a reservation in the PMS",
      description:
        "Price a stay and check its availability in the PMS that manages the listing, WITHOUT booking " +
        "anything. Returns `{ available, total, currency, breakdown, restrictions, provider }`. " +
        "`available: false` is an answer, not an error — the PMS's reasons are in `restrictions` " +
        "(minimum stay, closed to arrival, taken dates). `available: true` with a `total` is what " +
        "`repull_create_reservation` would book at when no `totalPrice` is sent. A listing not managed in " +
        "a PMS answers `422 pms_not_linked`; a PMS without a quote API (Mews, Cloudbeds, iGMS) answers " +
        "`422 pms_write_unsupported`. `repull_get_listing` → `capabilities.reservations.quote` says " +
        "whether a listing can be quoted.",
      inputSchema: {
        listingId: z.number().int().positive().describe(
          "Internal Repull listing ID — from `repull_list_listings` or `repull_list_properties`."
        ),
        checkIn: z.string().describe("Check-in date, ISO YYYY-MM-DD."),
        checkOut: z.string().describe("Check-out date, ISO YYYY-MM-DD. Must be after `checkIn`."),
        adults: z.number().int().min(1).optional().describe("Number of adults."),
        children: z.number().int().min(0).optional().describe("Number of children."),
        guestCount: z.number().int().min(1).optional().describe(
          "Total guests, when you do not split adults and children."
        ),
        unitId: z.string().optional().describe(
          "Quote one unit (`units[].id` on the listing). Omit for the listing as a whole."
        ),
      },
    },
    async (body) => {
      try {
        return jsonText(
          await client.post(TOOL_PATHS.repull_quote_reservation, {
            body: compact(body as Record<string, unknown>),
          })
        );
      } catch (err) {
        return errorText(err);
      }
    }
  );

  // ---- Properties --------------------------------------------------------
  server.registerTool(
    "repull_list_properties",
    {
      title: "List properties",
      description:
        "List properties (the underlying units in the connected PMS systems) across every connected " +
        "platform. Supports cursor pagination plus a filter by PMS provider. Use this when the user " +
        "asks 'how many properties do I have?' or wants to see properties for a specific PMS. " +
        "Returns `{ data: Property[], pagination }` — pass `pagination.nextCursor` as `cursor` for the next page.",
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional().describe("Page size (1–100). Defaults to 20."),
        cursor: z.string().optional().describe(
          "Opaque cursor from `pagination.nextCursor` in the previous response. Omit for first page."
        ),
        provider: z.string().optional().describe(
          "Filter by PMS provider slug (e.g. 'guesty', 'hostaway', 'hostfully', 'lodgify', 'ownerrez')."
        ),
        status: z.enum(["active", "inactive", "all"]).optional().describe(
          "Filter by status. Defaults to 'active'. 'inactive' properties carry identity fields only " +
            "(id, name, status, lifecycleStatus, channels, updatedAt); 'all' includes both."
        ),
      },
    },
    async (args) => {
      try {
        return jsonText(await client.get(TOOL_PATHS.repull_list_properties, { query: compact(args) }));
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "repull_get_property",
    {
      title: "Get a single property",
      description:
        "Fetch full details for one property by its ID. Returns address, amenities, photos, sleep " +
        "capacity, and PMS-specific fields. Use this after `repull_list_properties` to drill in.",
      inputSchema: {
        id: z.string().describe("Property ID (string — IDs from PMS adapters can include letters)."),
      },
    },
    async ({ id }) => {
      try {
        return jsonText(await client.get(resolvePath(TOOL_PATHS.repull_get_property, { id })));
      } catch (err) {
        return errorText(err);
      }
    }
  );

  // ---- Listings (native Repull) -----------------------------------------
  server.registerTool(
    "repull_list_listings",
    {
      title: "List native Repull listings",
      description:
        "List native Repull listings — the canonical listings created via `POST /v1/listings`, which " +
        "can then be published to Airbnb / Booking.com via the publish endpoints. Distinct from " +
        "`repull_list_properties` (which surfaces underlying PMS rows). Supports cursor pagination. " +
        "Returns ACTIVE listings only unless `status` says otherwise — an inactive listing keeps syncing " +
        "but is not billed and cannot be read or changed (403 `listing_inactive`) until activated.",
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional().describe("Page size (1–100). Defaults to 20."),
        cursor: z.string().optional().describe(
          "Opaque cursor from `pagination.nextCursor` in the previous response."
        ),
        status: z.enum(["active", "inactive", "archived", "all"]).optional().describe(
          "Filter by listing status. Defaults to 'active'. 'inactive' lists listings that can be activated " +
            "(identity fields only: id, name, status, channels); 'all' returns every status."
        ),
        include: z.string().optional().describe(
          "Comma-separated optional expansions: 'content', 'details', 'thumbnail'. 'thumbnail' " +
            "guarantees thumbnailUrl on every row and is the only expansion that applies to " +
            "inactive listings."
        ),
      },
    },
    async (args) => {
      try {
        return jsonText(await client.get(TOOL_PATHS.repull_list_listings, { query: compact(args) }));
      } catch (err) {
        return errorText(err);
      }
    }
  );

  // ---- Channel-specific reads (Airbnb) ----------------------------------
  server.registerTool(
    "repull_list_airbnb_listings",
    {
      title: "List Airbnb listings",
      description:
        "List Airbnb listings on the Airbnb account connected to this workspace. Requires an active " +
        "Airbnb connection (check via `repull_whoami` first). Returns Airbnb's view of each listing — " +
        "title, status, photos count, etc. For native Repull listings, use `repull_list_listings`. " +
        "This reads the local Airbnb mirror, never Airbnb upstream, so check `dataFreshness` before " +
        "trusting a null column — and `dataFreshness.accounts[]` when the workspace has more than " +
        "one Airbnb account connected.",
      inputSchema: {
        include: z.string().optional().describe(
          "Comma-separated expansions: 'amenities' (adds the amenity arrays to each connection) and " +
            "'thumbnail' (guarantees thumbnailUrl on every row)."
        ),
        account_id: z.string().optional().describe(
          "Scope the read to ONE connected Airbnb account — the host id from `repull_whoami`'s " +
            "connect status (`accounts[].externalAccountId`). With it, `dataFreshness.accounts[]` " +
            "holds exactly that account."
        ),
      },
    },
    async (args) => {
      try {
        return jsonText(
          await client.get(TOOL_PATHS.repull_list_airbnb_listings, { query: compact(args) })
        );
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "repull_get_airbnb_listing",
    {
      title: "Get an Airbnb listing",
      description:
        "Fetch one Airbnb listing with its connection rows. Each connection carries `syncCategory` — " +
        "'sync_all' (Repull manages content, rates and availability), 'sync_rates_and_availability' " +
        "(content is managed by the host on Airbnb), or 'none' (the listing is not connected to " +
        "Repull on Airbnb's side, and every write to it is refused). Read this before assuming a " +
        "listing's content can be changed.",
      inputSchema: {
        id: z.string().describe("Repull listing id (numeric string), not the Airbnb listing id."),
      },
    },
    async ({ id }) => {
      try {
        return jsonText(await client.get(resolvePath(TOOL_PATHS.repull_get_airbnb_listing, { id })));
      } catch (err) {
        return errorText(err);
      }
    }
  );

  // Airbnb listing content — READ ONLY. The API also exposes PUT/PATCH on every
  // one of these paths (booking settings, details, photos, rooms, amenities,
  // descriptions, permits, safety disclosures) plus a listing refresh and an
  // alteration cancel. Those are deliberately NOT exposed as tools: they change
  // what guests see, what a stay costs, and whether a booking stands, and an
  // operator who sets REPULL_MCP_ENABLE_WRITES=all to get message-sending would
  // silently inherit them. See CHANGELOG v0.2.5.
  server.registerTool(
    "repull_get_airbnb_booking_settings",
    {
      title: "Get Airbnb booking settings",
      description:
        "Read a listing's Airbnb booking settings: Instant Book (`bookingMode`, which guests may " +
        "book instantly), the check-in and check-out windows as hours of the day, how much advance " +
        "notice a booking needs, and the cancellation policy including any non-refundable option. " +
        "Use this to answer 'can this be booked same-day?' or 'what is the cancellation policy?'.",
      inputSchema: {
        id: z.string().describe("Repull listing id (numeric string), not the Airbnb listing id."),
      },
    },
    async ({ id }) => {
      try {
        return jsonText(
          await client.get(resolvePath(TOOL_PATHS.repull_get_airbnb_booking_settings, { id }))
        );
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "repull_get_airbnb_listing_details",
    {
      title: "Get Airbnb listing details",
      description:
        "Read what kind of property a listing is on Airbnb — property type, room type, capacity, " +
        "bedrooms/beds/bathrooms, quiet hours, and how the guest lets themselves in. Also returns " +
        "`lockedFields`: the attributes Airbnb manages on an established listing and will not let " +
        "anyone change.",
      inputSchema: {
        id: z.string().describe("Repull listing id (numeric string), not the Airbnb listing id."),
      },
    },
    async ({ id }) => {
      try {
        return jsonText(
          await client.get(resolvePath(TOOL_PATHS.repull_get_airbnb_listing_details, { id }))
        );
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "repull_list_airbnb_listing_photos",
    {
      title: "List Airbnb photos",
      description:
        "List a listing's Airbnb photo tour in display order, with each photo's Airbnb-side id, " +
        "caption, room, and sort order.",
      inputSchema: {
        id: z.string().describe("Repull listing id (numeric string), not the Airbnb listing id."),
      },
    },
    async ({ id }) => {
      try {
        return jsonText(
          await client.get(resolvePath(TOOL_PATHS.repull_list_airbnb_listing_photos, { id }))
        );
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "repull_list_airbnb_listing_rooms",
    {
      title: "List Airbnb rooms",
      description:
        "List a listing's Airbnb rooms and their sleeping arrangements — room type, room number, " +
        "and the beds in each. Use this to answer 'how many beds are in the second bedroom?'.",
      inputSchema: {
        id: z.string().describe("Repull listing id (numeric string), not the Airbnb listing id."),
      },
    },
    async ({ id }) => {
      try {
        return jsonText(
          await client.get(resolvePath(TOOL_PATHS.repull_list_airbnb_listing_rooms, { id }))
        );
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "repull_list_airbnb_listing_amenities",
    {
      title: "List Airbnb amenities",
      description:
        "List the amenities a listing claims on Airbnb, including accessibility amenities. Use this " +
        "to answer 'does this place have air conditioning / parking / a crib?'.",
      inputSchema: {
        id: z.string().describe("Repull listing id (numeric string), not the Airbnb listing id."),
      },
    },
    async ({ id }) => {
      try {
        return jsonText(
          await client.get(resolvePath(TOOL_PATHS.repull_list_airbnb_listing_amenities, { id }))
        );
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "repull_list_airbnb_listing_descriptions",
    {
      title: "List Airbnb descriptions",
      description:
        "Read a listing's Airbnb copy. Airbnb keeps a separate description per locale, so pass " +
        "`locale` to read one language's version; omit it to see every locale already synced.",
      inputSchema: {
        id: z.string().describe("Repull listing id (numeric string), not the Airbnb listing id."),
        locale: z.string().optional().describe("Language tag — 'en', 'it', 'pt-BR'."),
        country: z.string().optional().describe("Country code, when the copy varies by market."),
      },
    },
    async ({ id, locale, country }) => {
      try {
        return jsonText(
          await client.get(resolvePath(TOOL_PATHS.repull_list_airbnb_listing_descriptions, { id }), {
            query: compact({ locale, country }),
          })
        );
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "repull_list_airbnb_listing_permits",
    {
      title: "List Airbnb permits and licences",
      description:
        "List the regulatory permit and licence questions Airbnb asks for this listing, and the " +
        "answers on file. Pass `source: 'live'` to read them from Airbnb rather than the local " +
        "mirror. Use this to check whether a listing's short-term-rental registration is answered.",
      inputSchema: {
        id: z.string().describe("Repull listing id (numeric string), not the Airbnb listing id."),
        source: z.string().optional().describe(
          "'live' reads the questions from Airbnb instead of the local mirror."
        ),
      },
    },
    async ({ id, source }) => {
      try {
        return jsonText(
          await client.get(resolvePath(TOOL_PATHS.repull_list_airbnb_listing_permits, { id }), {
            query: compact({ source }),
          })
        );
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "repull_list_airbnb_listing_safety_disclosures",
    {
      title: "List guest-safety disclosures",
      description:
        "List the guest-safety disclosures declared on this listing — security cameras, noise " +
        "monitors, weapons, pools and other hazards. Use this to answer a guest asking whether " +
        "there are cameras on the property.",
      inputSchema: {
        id: z.string().describe("Repull listing id (numeric string), not the Airbnb listing id."),
      },
    },
    async ({ id }) => {
      try {
        return jsonText(
          await client.get(
            resolvePath(TOOL_PATHS.repull_list_airbnb_listing_safety_disclosures, { id })
          )
        );
      } catch (err) {
        return errorText(err);
      }
    }
  );

  // ---- Channel-specific reads (Vrbo) ------------------------------------
  server.registerTool(
    "repull_list_vrbo_listings",
    {
      title: "List Vrbo listings",
      description:
        "List the Vrbo units linked to this workspace's listings, from the host's connected Vrbo " +
        "account. Each row pairs the Repull listing id with its Vrbo listing number. Use it to find " +
        "the Repull listing id the other `repull_*_vrbo_*` tools take. Inactive listings are left " +
        "out unless `status` asks for them.",
      inputSchema: {
        status: z.enum(["active", "inactive", "all"]).optional().describe(
          "'active' (default), 'inactive' (identity fields only) or 'all'."
        ),
      },
    },
    async (args) => {
      try {
        return jsonText(
          await client.get(TOOL_PATHS.repull_list_vrbo_listings, { query: compact(args) })
        );
      } catch (err) {
        return errorText(err);
      }
    }
  );

  // Vrbo listing content — READ ONLY, same rule as the Airbnb content above, and on the
  // same names (`descriptions`, `details`, `photos`, `rooms`, `amenities`, `permits`,
  // `safety-disclosures`). The API also writes every section; none of those are tools here.
  //
  // Reads answer from Repull's copy of the listing; the first read of a section reads Vrbo.
  const vrboId = z
    .string()
    .describe(
      "Repull listing id (numeric string) of a listing linked to Vrbo — not the Vrbo listing " +
        "number. Find it with `repull_list_vrbo_listings`."
    );
  const vrboListingNumber = z
    .string()
    .optional()
    .describe(
      "The Vrbo listing number to read, only needed when this listing is linked to more than one " +
        "Vrbo unit (the API answers 409 ambiguous_vrbo_unit otherwise)."
    );
  const VRBO_LIVE_NOTE =
    " Same section names as the Airbnb tools. Answers `{data, dataFreshness}` from Repull's copy " +
    "of the listing (`dataFreshness.lastSyncedAt` says when it was read from Vrbo); the first " +
    "read of a section reads Vrbo, a few seconds. 404 means the listing is not linked to Vrbo.";

  server.registerTool(
    "repull_get_vrbo_listing",
    {
      title: "Get a Vrbo listing",
      description:
        "The Vrbo units linked to a listing, from Repull's data (no Vrbo call): Vrbo listing number " +
        "and URL, Vrbo's status (LIVE, hidden…), headline, capacity, rooms, check-in/out, minimum " +
        "stay, address, rating, and the Vrbo account it is on with its access. `include: 'content'` " +
        "adds every listing-content section Repull holds.",
      inputSchema: {
        id: vrboId,
        include: z.enum(["content"]).optional().describe("'content': add the stored listing-content sections."),
      },
    },
    async ({ id, include }) => {
      try {
        return jsonText(
          await client.get(resolvePath(TOOL_PATHS.repull_get_vrbo_listing, { id }), { query: compact({ include }) })
        );
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "repull_get_vrbo_reservation",
    {
      title: "Get a Vrbo booking",
      description:
        "A Vrbo booking by its confirmation code (HA-…), as Vrbo shows it now: state, dates, party, what " +
        "the guest pays and the host's payout, the cancellation policy, and what Vrbo allows for it " +
        "(availableActions). `options: 'cancel' | 'change' | 'decline'` returns Vrbo's choices for that " +
        "action instead — cancel reasons, the booking's current values and limits, decline reasons. Read-only.",
      inputSchema: {
        code: z.string().describe("The Vrbo confirmation code, e.g. HA-C3WBX1."),
        options: z.enum(["cancel", "change", "decline"]).optional().describe("Return Vrbo's choices for this action instead of the booking."),
      },
    },
    async ({ code, options }) => {
      try {
        return jsonText(
          await client.get(resolvePath(TOOL_PATHS.repull_get_vrbo_reservation, { code }), { query: compact({ options }) })
        );
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "repull_get_vrbo_listing_content",
    {
      title: "Get several Vrbo listing sections",
      description:
        "Read several sections of a listing's Vrbo content in one call. `sections` is required: " +
        "name the ones you need (e.g. 'descriptions,house-rules,fees') or pass 'all'. Each section " +
        "comes back under its name; a section that fails carries `{error: {code, message}}` while " +
        "the others still answer. Sections Repull holds answer at once; the others are read on " +
        "Vrbo, seconds each — prefer the single-section tools (`repull_list_vrbo_listing_descriptions`, " +
        "`repull_list_vrbo_listing_photos`, …) and name only the sections you need here." +
        VRBO_LIVE_NOTE,
      inputSchema: {
        id: vrboId,
        sections: z
          .string()
          .min(1)
          .describe(
            "Comma-separated sections, or 'all': descriptions, details, story, additional-info, " +
              "photos, amenities, rooms, location, house-rules, booking-settings, cancellation, " +
              "fees, pricing, payment-terms, protection, taxes, permits, checkin-guide, videos."
          ),
        vrboListingNumber,
      },
    },
    async ({ id, sections, vrboListingNumber }) => {
      try {
        return jsonText(
          await client.get(resolvePath(TOOL_PATHS.repull_get_vrbo_listing_content, { id }), {
            query: compact({ sections, vrboListingNumber }),
          })
        );
      } catch (err) {
        return errorText(err);
      }
    }
  );

  // One-section reads that take only the listing id (+ optional Vrbo unit).
  const vrboSectionReads: Array<{
    name:
      | "repull_list_vrbo_listing_descriptions"
      | "repull_get_vrbo_listing_details"
      | "repull_list_vrbo_listing_photos"
      | "repull_list_vrbo_listing_rooms"
      | "repull_get_vrbo_listing_house_rules"
      | "repull_get_vrbo_listing_booking_settings"
      | "repull_get_vrbo_listing_cancellation"
      | "repull_get_vrbo_listing_fees"
      | "repull_list_vrbo_listing_permits"
      | "repull_list_vrbo_listing_safety_disclosures";
    title: string;
    description: string;
  }> = [
    {
      name: "repull_list_vrbo_listing_descriptions",
      title: "List Vrbo headlines and descriptions",
      description:
        "Read the headline (10–80 characters) and description guests see on the listing's Vrbo " +
        "page — in the listing's own language (`primary: true`) and in every language written for " +
        "it by hand (`locale`), plus the languages a translation can be written in.",
    },
    {
      name: "repull_get_vrbo_listing_details",
      title: "Get Vrbo property details",
      description:
        "Read what kind of property the listing is on Vrbo: property type (and the types Vrbo " +
        "offers), internal name, interior size, and the seniors-only and long-term-renter flags.",
    },
    {
      name: "repull_list_vrbo_listing_photos",
      title: "List Vrbo photos",
      description:
        "List the listing's Vrbo photos in display order — id, url, caption, Vrbo's own tags, " +
        "rank and rooms — plus any photos Vrbo's moderation rejected and why.",
    },
    {
      name: "repull_list_vrbo_listing_rooms",
      title: "List Vrbo rooms and spaces",
      description:
        "List the listing's bedrooms, bathrooms, living rooms and offices on Vrbo, with the beds " +
        "and room amenities in each. Use this to answer 'how many beds are in the second bedroom?'.",
    },
    {
      name: "repull_get_vrbo_listing_house_rules",
      title: "Get Vrbo house rules",
      description:
        "Read the listing's Vrbo house rules: check-in and check-out times, maximum guests and " +
        "adults, minimum age, children (with age bands), pets (count, weight limit), smoking " +
        "(inside/outside), events (attendee cap), up to 3 custom rules, and the rental agreement.",
    },
    {
      name: "repull_get_vrbo_listing_booking_settings",
      title: "Get Vrbo booking settings",
      description:
        "Read how the listing books on Vrbo: instant book or quote-and-hold, minimum nights, " +
        "notice needed before arrival, how far ahead guests can book, maximum stay, and access " +
        "type. For the cancellation policy use `repull_get_vrbo_listing_cancellation`.",
    },
    {
      name: "repull_get_vrbo_listing_cancellation",
      title: "Get Vrbo cancellation policy",
      description:
        "Read the listing's Vrbo cancellation policy — one of Vrbo's named policies or custom " +
        "refund windows — its seasonal overrides, and the named policies Vrbo offers.",
    },
    {
      name: "repull_get_vrbo_listing_fees",
      title: "Get Vrbo fees",
      description:
        "Read the listing's Vrbo fees: cleaning, pet, extra-guest and custom fees, each with its " +
        "type (per stay or per night) and whether it is taxable. Nightly prices are in " +
        "`repull_get_vrbo_listing_rates`.",
    },
    {
      name: "repull_list_vrbo_listing_permits",
      title: "List Vrbo permits / licence",
      description:
        "Read the local registration or licence fields Vrbo asks for in the listing's " +
        "jurisdiction (they differ per city or region), the values on file, and their status. " +
        "Use this to check whether a short-term-rental registration is filled in on Vrbo.",
    },
    {
      name: "repull_list_vrbo_listing_safety_disclosures",
      title: "List Vrbo safety disclosures",
      description:
        "Read what the listing tells guests about safety on Vrbo, field by field: smoke and " +
        "carbon-monoxide detectors, gas-powered appliances, fire extinguisher, deadbolt lock, " +
        "exterior lighting, first-aid kit, emergency exit instructions, hospital and police contacts.",
    },
  ];

  for (const section of vrboSectionReads) {
    server.registerTool(
      section.name,
      {
        title: section.title,
        description: section.description + VRBO_LIVE_NOTE,
        inputSchema: { id: vrboId, vrboListingNumber },
      },
      async ({ id, vrboListingNumber }) => {
        try {
          return jsonText(
            await client.get(resolvePath(TOOL_PATHS[section.name], { id }), {
              query: compact({ vrboListingNumber }),
            })
          );
        } catch (err) {
          return errorText(err);
        }
      }
    );
  }

  server.registerTool(
    "repull_list_vrbo_listing_amenities",
    {
      title: "List Vrbo amenities",
      description:
        "List the amenities the listing declares on Vrbo, across Vrbo's 19 amenity groups (~440 " +
        "fields): each field's id, type, current value, options and the parent it is shown under. " +
        "Use this to answer 'does this place have air conditioning / parking / a crib?'. Costs 1 " +
        "Vrbo call per group on a first read, so pass `groups` to read only the ones you need." +
        VRBO_LIVE_NOTE,
      inputSchema: {
        id: vrboId,
        groups: z
          .string()
          .optional()
          .describe(
            "Comma-separated amenity groups (default: all 19): essentials, internet, " +
              "climateControl, general, office, kitchenAndDining, parking, poolAndSpa, " +
              "sustainability, entertainment, outdoor, onsiteService, accessibility, homeSafety, " +
              "safetyDevices, enhancedCleaning, locationAndView, localAttractionsAndActivities, " +
              "checkoutInstructions."
          ),
        vrboListingNumber,
      },
    },
    async ({ id, groups, vrboListingNumber }) => {
      try {
        return jsonText(
          await client.get(resolvePath(TOOL_PATHS.repull_list_vrbo_listing_amenities, { id }), {
            query: compact({ groups, vrboListingNumber }),
          })
        );
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "repull_get_vrbo_listing_rates",
    {
      title: "Get Vrbo rates and stay discounts",
      description:
        "Read the listing's Vrbo prices night by night over a date range: `{start, end, currency, " +
        "days: [{date, weekday, nightlyRate, weeklyDiscountPercent, monthlyDiscountPercent, " +
        "minStay}]}`. Vrbo offers only two stay discounts: weekly (7–27 nights) and monthly (28+ " +
        "nights). Without dates it reads today plus 13 days; at most 3 years per call. 1 Vrbo " +
        "calendar call." +
        VRBO_LIVE_NOTE,
      inputSchema: {
        id: vrboId,
        start: z.string().optional().describe("First night, YYYY-MM-DD (default today)."),
        end: z
          .string()
          .optional()
          .describe("Last night, YYYY-MM-DD (default start + 13 days; at most 3 years after start)."),
        vrboListingNumber,
      },
    },
    async ({ id, start, end, vrboListingNumber }) => {
      try {
        return jsonText(
          await client.get(resolvePath(TOOL_PATHS.repull_get_vrbo_listing_rates, { id }), {
            query: compact({ start, end, vrboListingNumber }),
          })
        );
      } catch (err) {
        return errorText(err);
      }
    }
  );

  // ---- Channel-specific reads (tiket.com) ---------------------------------
  // READ ONLY, like the Airbnb and Vrbo tools: the rates / availability /
  // restrictions writes, room mapping, setup and content publishing change what
  // guests can book and what they pay, so they are not tools.
  const tiketHotelId = z
    .string()
    .describe(
      "tiket.com Hotel ID (`propertyId` from `repull_list_tiket_properties`)."
    );
  server.registerTool(
    "repull_list_tiket_properties",
    {
      title: "List tiket.com properties",
      description:
        "List the tiket.com properties connected to this workspace, each with its room types, rate " +
        "plans and the Repull listing each room type is mapped to (`mappingStatus`: mapped, partial, " +
        "unmapped), plus `activationStatus` and `priceModel` (Room Based or Occupancy Based). Use it to " +
        "find the Hotel ID and room type codes the other `repull_*_tiket_*` tools take.",
      inputSchema: {
        status: z.enum(["active", "inactive", "all"]).optional().describe(
          "'active' (default) hides inactive listings, 'inactive' shows only them, 'all' shows both."
        ),
      },
    },
    async (args) => {
      try {
        return jsonText(
          await client.get(TOOL_PATHS.repull_list_tiket_properties, { query: compact(args) })
        );
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "repull_get_tiket_availability",
    {
      title: "Get tiket.com rates, availability and restrictions",
      description:
        "Read what tiket.com holds for a property, live from tiket.com, one row per night, room type and " +
        "rate plan: rooms to sell and booked, price (Room Based) or occupancy prices, children prices, " +
        "and restrictions (minStay, maxStay, stopSell, closedToArrival/Departure, min/maxAdvanceDays). " +
        "Default window: today plus 30 days; at most 366 days per call.",
      inputSchema: {
        property_id: tiketHotelId,
        start_date: z.string().optional().describe("First night, YYYY-MM-DD (default today)."),
        end_date: z.string().optional().describe("Last night, YYYY-MM-DD, inclusive."),
        number_of_days: z.number().int().min(1).max(366).optional().describe(
          "Window length when end_date is omitted (default 31)."
        ),
        room_type_code: z.string().optional().describe("Only this tiket.com room type."),
        rate_plan_code: z.string().optional().describe("Only this tiket.com rate plan."),
      },
    },
    async (args) => {
      try {
        return jsonText(
          await client.get(TOOL_PATHS.repull_get_tiket_availability, { query: compact(args) })
        );
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "repull_get_tiket_listing_pricing",
    {
      title: "Get tiket.com rates for a listing",
      description:
        "The same live tiket.com read as `repull_get_tiket_availability`, addressed by Repull listing: " +
        "the listing's room type and every active rate plan of it. 409 `listing_not_on_tiket` means the " +
        "listing is not mapped to a tiket.com room; 409 `ambiguous_tiket_mapping` means pass `hotel_id`.",
      inputSchema: {
        id: z.string().describe("Repull listing id (numeric string)."),
        hotel_id: z.string().optional().describe(
          "tiket.com Hotel ID — only when the listing is mapped on more than one tiket.com property."
        ),
        start_date: z.string().optional().describe("First night, YYYY-MM-DD (default today)."),
        end_date: z.string().optional().describe("Last night, YYYY-MM-DD, inclusive."),
        number_of_days: z.number().int().min(1).max(366).optional().describe("Default 31."),
      },
    },
    async ({ id, ...query }) => {
      try {
        return jsonText(
          await client.get(resolvePath(TOOL_PATHS.repull_get_tiket_listing_pricing, { id }), {
            query: compact(query),
          })
        );
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "repull_list_tiket_reservations",
    {
      title: "List tiket.com reservations as tiket.com sent them",
      description:
        "tiket.com's own record of its bookings, newest first, one row per booked room: tiket.com ids, " +
        "rate plan, meal plan, cancellation policy, what the guest paid, the net amount tiket.com pays the " +
        "property, how tiket.com pays (`paymentMethod`: Virtual Credit Card or Bank Transfer) and the Repull " +
        "reservation it became (`reservationId`). A date change arrives from tiket.com as a cancellation " +
        "plus a new booking (`previousTiketReservationId`). Card details are never returned. For the " +
        "normalized bookings use `repull_list_reservations` with platform 'tiket'.",
      inputSchema: {
        property_id: z.string().optional().describe("tiket.com Hotel ID."),
        status: z.enum(["confirmed", "cancelled"]).optional(),
        check_in_from: z.string().optional().describe("Check-in on or after, YYYY-MM-DD."),
        check_in_to: z.string().optional().describe("Check-in on or before, YYYY-MM-DD."),
        limit: z.number().int().min(1).max(200).optional().describe("Default 50."),
        offset: z.number().int().min(0).optional(),
      },
    },
    async (args) => {
      try {
        return jsonText(
          await client.get(TOOL_PATHS.repull_list_tiket_reservations, { query: compact(args) })
        );
      } catch (err) {
        return errorText(err);
      }
    }
  );

  // Booking.com rooms and rate plans — reads. The matching writes (rename a
  // property, change a room's occupancy/bathrooms, change a rate plan) are
  // explicit-only write scopes in registerWriteTools().
  server.registerTool(
    "repull_list_booking_rooms",
    {
      title: "List a listing's Booking.com rooms",
      description:
        "Every Booking.com room of the property a Repull listing is on, with its rate plans and the " +
        "Booking.com `roomId` / `rateId` the other Booking.com tools take. A listing with no active " +
        "Booking.com mapping answers 404.",
      inputSchema: {
        id: z.string().describe("Repull listing id (numeric string), not a Booking.com hotel id."),
        hotel_id: z.string().optional().describe(
          "Booking.com hotel id — only when the listing is published under more than one property."
        ),
      },
    },
    async ({ id, ...query }) => {
      try {
        return jsonText(
          await client.get(resolvePath(TOOL_PATHS.repull_list_booking_rooms, { id }), { query: compact(query) })
        );
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "repull_get_booking_room",
    {
      title: "Get a Booking.com room's occupancy and bathrooms",
      description:
        "A Booking.com room's max guests, adults, children and infants and its bathrooms, read live " +
        "from Booking.com. Get `room_id` from `repull_list_booking_rooms`.",
      inputSchema: {
        id: z.string().describe("Repull listing id (numeric string), not a Booking.com hotel id."),
        room_id: z.string().describe("Booking.com room id, from `repull_list_booking_rooms`."),
        hotel_id: z.string().optional().describe(
          "Booking.com hotel id — only when the listing is published under more than one property."
        ),
      },
    },
    async ({ id, room_id, ...query }) => {
      try {
        return jsonText(
          await client.get(resolvePath(TOOL_PATHS.repull_get_booking_room, { id, roomId: room_id }), {
            query: compact(query),
          })
        );
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "repull_list_listing_rate_plans",
    {
      title: "List a listing's rate plans",
      description:
        "The listing's Booking.com and Expedia rate plans: name, derived/standalone, meal plan, " +
        "cancellation policy, pricing type, the rooms each is sold on, and `isCalendarPlan` (the plan " +
        "the listing calendar prices). The `id` (e.g. `booking:70596571`) is what " +
        "`repull_update_listing_rate_plan` takes and what reservations carry in `financials.ratePlan.id`. " +
        "Airbnb and Vrbo have no rate plans.",
      inputSchema: {
        id: z.string().describe("Repull listing id (numeric string)."),
        channel: z.enum(["booking", "expedia"]).optional().describe("Only this channel's plans."),
        status: z.enum(["active", "inactive", "all"]).optional().describe("Default `active`."),
        propertyId: z.string().optional().describe(
          "Booking.com Hotel ID — only when the listing has a room on several Booking.com properties."
        ),
      },
    },
    async ({ id, ...query }) => {
      try {
        return jsonText(
          await client.get(resolvePath(TOOL_PATHS.repull_list_listing_rate_plans, { id }), {
            query: compact(query),
          })
        );
      } catch (err) {
        return errorText(err);
      }
    }
  );

  // ---- Guests ------------------------------------------------------------
  server.registerTool(
    "repull_list_guests",
    {
      title: "List guests",
      description:
        "List guest profiles across all connected platforms. Use this when the user asks 'find guest " +
        "John Smith' or 'show me all repeat guests'. Supports cursor pagination. To get reservation " +
        "history for a specific guest, use `repull_get_guest`.",
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional().describe("Page size (1–100). Defaults to 20."),
        cursor: z.string().optional().describe("Opaque cursor from `pagination.nextCursor`."),
      },
    },
    async (args) => {
      try {
        return jsonText(await client.get(TOOL_PATHS.repull_list_guests, { query: compact(args) }));
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "repull_get_guest",
    {
      title: "Get a guest profile",
      description:
        "Fetch a single guest profile by ID, including contact methods, flags, and reservation history. " +
        "Use this after `repull_list_guests` to drill in.",
      inputSchema: {
        id: z.string().describe("Guest ID."),
      },
    },
    async ({ id }) => {
      try {
        return jsonText(await client.get(resolvePath(TOOL_PATHS.repull_get_guest, { id })));
      } catch (err) {
        return errorText(err);
      }
    }
  );

  // ---- Conversations -----------------------------------------------------
  server.registerTool(
    "repull_list_conversations",
    {
      title: "List guest conversations",
      description:
        "List guest message threads across every connected channel (Airbnb inbox, Booking.com inbox, " +
        "direct, SMS, etc.). Use this when the user asks 'show me unread messages' or 'find the " +
        "thread for reservation X'. Supports cursor pagination. To read messages in a thread, use " +
        "`repull_list_conversation_messages`.",
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional().describe("Page size (1–100). Defaults to 20."),
        cursor: z.string().optional().describe("Opaque cursor from `pagination.nextCursor`."),
      },
    },
    async (args) => {
      try {
        return jsonText(await client.get(TOOL_PATHS.repull_list_conversations, { query: compact(args) }));
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "repull_list_conversation_messages",
    {
      title: "List messages in a conversation",
      description:
        "List the messages in a single conversation thread (oldest-first). Use this after " +
        "`repull_list_conversations` to read the thread. Supports cursor pagination.",
      inputSchema: {
        id: z.string().describe("Conversation ID."),
        limit: z.number().int().min(1).max(100).optional().describe("Page size (1–100)."),
        cursor: z.string().optional().describe("Opaque cursor from `pagination.nextCursor`."),
      },
    },
    async ({ id, limit, cursor }) => {
      try {
        return jsonText(
          await client.get(resolvePath(TOOL_PATHS.repull_list_conversation_messages, { id }), {
            query: compact({ limit, cursor }),
          })
        );
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "repull_list_inquiries",
    {
      title: "List Airbnb inquiries",
      description:
        "List Airbnb inquiries — guests asking about a listing before booking — with the dates, guest " +
        "counts, expected payout and `respondBy` deadline. `status` defaults to `open` (still waiting " +
        "on a host answer); pass `all` for every state. Use for 'which inquiries need an answer?' or " +
        "'what did guests ask about listing 4118 this week?'. Each row carries `conversationId`, which " +
        "`repull_list_conversation_messages` reads. Supports cursor pagination.",
      inputSchema: {
        status: z
          .enum([
            "open",
            "pre_approved",
            "special_offer_sent",
            "booked",
            "expired",
            "declined",
            "not_possible",
            "all",
          ])
          .optional()
          .describe("Filter by inquiry state. Defaults to `open`."),
        listing_id: z.number().int().positive().optional().describe("Only inquiries about this listing."),
        conversation_id: z.number().int().positive().optional().describe("Only the inquiry on this conversation."),
        limit: z.number().int().min(1).max(100).optional().describe("Page size (1–100, default 50)."),
        cursor: z.string().optional().describe("Opaque cursor from `pagination.nextCursor`."),
      },
    },
    async (args) => {
      try {
        return jsonText(await client.get(TOOL_PATHS.repull_list_inquiries, { query: compact(args) }));
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "repull_get_conversation_special_offer",
    {
      title: "Get a special offer",
      description:
        "Read one Airbnb special offer sent on a conversation — dates, nights, total price and whether " +
        "the guest has booked it. Use the offer `id` returned when the offer was sent.",
      inputSchema: {
        id: z.number().int().positive().describe("Repull conversation ID the offer was sent on."),
        offer_id: z.string().min(1).describe("Airbnb special-offer id."),
      },
    },
    async ({ id, offer_id }) => {
      try {
        return jsonText(
          await client.get(
            resolvePath(TOOL_PATHS.repull_get_conversation_special_offer, { id, offerId: offer_id })
          )
        );
      } catch (err) {
        return errorText(err);
      }
    }
  );
}

// ---------------------------------------------------------------------------
// Write tools — reservations.create/update, guests.create, messaging.send.
// Every tool here mutates real state (books a stay, edits dates, texts a
// real guest), so none of them register unless the operator explicitly
// opts in via REPULL_MCP_ENABLE_WRITES. See parseWriteScopes() and the
// README's "Write tools (opt-in)" section for the scope syntax.
// ---------------------------------------------------------------------------

export function registerWriteTools(
  server: McpServer,
  client: RepullClient,
  enabledScopes: ReadonlySet<WriteScope>
): void {
  if (enabledScopes.has("reservations:create")) {
    server.registerTool(
      "repull_create_reservation",
      {
        title: "Create a reservation",
        description:
          "Create a reservation on one of the workspace's own listings. `platform` is limited to " +
          "'direct', 'website' and 'owner' — OTA reservations are owned by the channel and arrive " +
          "through sync, so they cannot be created here. On a listing managed in a PMS the booking is " +
          "written to the PMS: pass `adults`/`children`, `totalPrice` (omit it and the PMS prices the " +
          "stay — check first with `repull_quote_reservation`), `notes`, `unitId`, `status: 'tentative'` " +
          "for a hold and `sendConfirmationEmail`, then read the `pms` block on the response. On any other " +
          "listing the stay is priced by the pricing engine: read `totalPrice` and `currency` back off the " +
          "response. Pass either an inline `guest` or an existing `guestId`. Pass `idempotency_key` so a " +
          "retry cannot create a duplicate booking.",
        inputSchema: {
          listingId: z.number().int().positive().describe(
            "Internal Repull property ID — from `repull_list_properties` or `repull_list_listings`."
          ),
          checkIn: z.string().describe("Check-in date, ISO YYYY-MM-DD."),
          checkOut: z.string().describe("Check-out date, ISO YYYY-MM-DD. Must be after `checkIn`."),
          guest: z
            .object({
              firstName: z.string(),
              lastName: z.string().optional(),
              email: z.string().email().optional(),
              phone: z.string().optional(),
            })
            .optional()
            .describe(
              "Guest identity to match or create. Required unless `guestId` is supplied."
            ),
          guestId: z.number().int().positive().optional().describe(
            "Attach an existing guest instead of matching/creating one. Must belong to this workspace."
          ),
          platform: z.enum(["direct", "website", "owner"]).optional().describe(
            "Booking origin. Defaults to 'direct'. OTA platforms are deliberately not accepted."
          ),
          status: z.enum(["confirmed", "tentative"]).optional().describe(
            "`confirmed` (default) or `tentative` — an optional hold, where the PMS has one."
          ),
          adults: z.number().int().min(1).optional().describe("Number of adults."),
          children: z.number().int().min(0).optional().describe("Number of children."),
          totalPrice: z.number().nonnegative().optional().describe(
            "PMS listings only: the total for the whole stay, in the listing's currency. Honoured where " +
              "`capabilities.reservations.customPrice` is true; omit it and the PMS prices the stay. " +
              "Refused on a listing not managed in a PMS."
          ),
          notes: z.string().optional().describe("PMS listings only: booking notes stored in the PMS."),
          unitId: z.string().optional().describe(
            "PMS listings only: book this unit (`units[].id` on the listing). Refused by PMSs that cannot target a unit."
          ),
          sendConfirmationEmail: z.boolean().optional().describe(
            "PMS listings only: ask the PMS to email the guest its own confirmation, where the PMS supports it."
          ),
          checkInTime: z.string().optional().describe("Check-in time, 24h HH:MM (e.g. '16:00')."),
          checkOutTime: z.string().optional().describe("Check-out time, 24h HH:MM (e.g. '10:00')."),
          guestCount: z.number().int().min(1).optional().describe("Number of guests."),
          currency: z.string().length(3).optional().describe("Three-letter currency code, e.g. 'USD'."),
          idempotency_key: z.string().optional().describe(
            "Optional Idempotency-Key header. Send a unique string per distinct request: the same key replays the stored response for 24 hours; the same key with a CHANGED payload is rejected with 422 idempotency_key_reused. Strongly recommended — it is what stops a retry double-booking a property."
          ),
        },
      },
      async ({ idempotency_key, ...body }) => {
        try {
          const data = await client.post(TOOL_PATHS.repull_create_reservation, {
            body: compact(body as Record<string, unknown>),
            idempotencyKey: idempotency_key,
          });
          return jsonText(data);
        } catch (err) {
          return errorText(err);
        }
      }
    );
  }

  if (enabledScopes.has("reservations:update")) {
    server.registerTool(
      "repull_update_reservation",
      {
        title: "Update a reservation",
        description:
          "Change a reservation's dates, times, guest count, or move it to another property in the same " +
          "workspace. At least one field is required. Guest identity, pricing, `status`, `platform` and " +
          "notes are rejected by name — they are not editable here. A `listingId` change combined with " +
          "new dates is applied as ONE move, so the access code is re-issued once rather than twice, and " +
          "a move forces the reservation to a confirmed status: read `status` and `changed` back off the " +
          "response rather than assuming they are unchanged.",
        inputSchema: {
          id: z.number().int().positive().describe("Internal Repull reservation ID."),
          checkIn: z.string().optional().describe("New check-in date, ISO YYYY-MM-DD."),
          checkOut: z.string().optional().describe("New check-out date, ISO YYYY-MM-DD."),
          checkInTime: z.string().optional().describe("New check-in time, 24h HH:MM."),
          checkOutTime: z.string().optional().describe("New check-out time, 24h HH:MM."),
          guestCount: z.number().int().min(1).optional().describe("New guest count."),
          listingId: z.number().int().positive().optional().describe(
            "Move the reservation to another property in this workspace."
          ),
          idempotency_key: z.string().optional().describe(
            "Optional Idempotency-Key header. The same key replays the stored response for 24 hours; the same key with a CHANGED payload is rejected with 422 idempotency_key_reused."
          ),
        },
      },
      async ({ id, idempotency_key, ...body }) => {
        try {
          const data = await client.patch(resolvePath(TOOL_PATHS.repull_update_reservation, { id }), {
            body: compact(body as Record<string, unknown>),
            idempotencyKey: idempotency_key,
          });
          return jsonText(data);
        } catch (err) {
          return errorText(err);
        }
      }
    );
  }

  if (enabledScopes.has("guests:create")) {
    server.registerTool(
      "repull_create_guest",
      {
        title: "Create a guest",
        description:
          "Create a guest profile, or match an existing one. Only `firstName` is required. The API " +
          "matches on email/phone plus name before writing, so ALWAYS read `created` on the response " +
          "rather than assuming a 2xx means a new record was made — `created: false` means an existing " +
          "guest matched and was returned. Email and phone come back as separate entries in `contacts`. " +
          "Pass `idempotency_key` so a retry cannot create a duplicate.",
        inputSchema: {
          firstName: z.string().describe("Guest's first name. The only required field."),
          lastName: z.string().optional().describe("Guest's last name."),
          email: z.string().email().optional().describe("Email address. Used for matching an existing guest."),
          phone: z.string().optional().describe(
            "Phone number, E.164 preferred (e.g. '+14035551234'). Stored normalised. Used for matching."
          ),
          language: z.string().optional().describe("BCP-47 language tag, e.g. 'en-GB'."),
          currency: z.string().length(3).optional().describe("Three-letter currency code, e.g. 'GBP'."),
          isBusinessTraveler: z.boolean().optional().describe("Mark the guest as a business traveller. Defaults to false."),
          provider: z.string().optional().describe(
            "Optional connected PMS to create the guest in as well, e.g. 'guesty'. The guest is created in the PMS " +
              "FIRST and its id there comes back as `pms.externalId`. A PMS whose API cannot create guest profiles " +
              "(Hostaway) answers 422 pms_write_unsupported and nothing is created — do not retry; tell the user."
          ),
          idempotency_key: z.string().optional().describe(
            "Optional Idempotency-Key header. Send a unique string per distinct request: the same key replays the stored response for 24 hours; the same key with a CHANGED payload is rejected with 422 idempotency_key_reused. Recommended for production agents."
          ),
        },
      },
      async ({ idempotency_key, ...body }) => {
        try {
          const data = await client.post(TOOL_PATHS.repull_create_guest, {
            body: compact(body as Record<string, unknown>),
            idempotencyKey: idempotency_key,
          });
          return jsonText(data);
        } catch (err) {
          return errorText(err);
        }
      }
    );
  }

  if (enabledScopes.has("guests:update")) {
    server.registerTool(
      "repull_update_guest",
      {
        title: "Update a guest",
        description:
          "Change a guest's first name, last name, email, phone or language. Send only the fields that change " +
          "(at least one). Email and phone are ADDED as the guest's newest contact; earlier ones are kept. " +
          "A guest linked to a connected PMS (created with `provider`, or imported from one) is changed in that " +
          "PMS first, and `pms` on the response lists each PMS written to. A PMS whose API cannot change guest " +
          "profiles (Hostaway) answers 422 pms_write_unsupported naming it, and nothing is written — do not retry; " +
          "tell the user to make the change in that PMS. Pass `idempotency_key` so a retry is safe.",
        inputSchema: {
          id: z.number().int().positive().describe("Internal Repull guest ID — from `repull_list_guests` / `repull_get_guest`."),
          firstName: z.string().min(1).optional().describe("New first name."),
          lastName: z.string().optional().describe("New last name."),
          email: z.string().email().optional().describe("Email to add as the guest's newest email."),
          phone: z.string().optional().describe("Phone to add as the guest's newest phone, E.164 preferred."),
          language: z.string().optional().describe("BCP-47 language tag, e.g. 'en-GB'."),
          idempotency_key: z.string().optional().describe(
            "Optional Idempotency-Key header. The same key replays the stored response for 24 hours; the same key with a CHANGED payload is rejected with 422 idempotency_key_reused."
          ),
        },
      },
      async ({ id, idempotency_key, ...body }) => {
        const fields = compact(body as Record<string, unknown>);
        if (Object.keys(fields).length === 0) {
          return errorText(new Error("Pass at least one of `firstName`, `lastName`, `email`, `phone`, `language`."));
        }
        try {
          const data = await client.patch(resolvePath(TOOL_PATHS.repull_update_guest, { id }), {
            body: fields,
            idempotencyKey: idempotency_key,
          });
          return jsonText(data);
        } catch (err) {
          return errorText(err);
        }
      }
    );
  }

  if (enabledScopes.has("messaging:send")) {
    server.registerTool(
      "repull_send_conversation_message",
      {
        title: "Send a message to the guest",
        description:
          "Send a message to the guest on an existing conversation thread. This reaches a real person — " +
          "confirm the text with the user before calling it. Omit `channel` to send on whichever channel " +
          "the thread already uses, which is the right default. ALWAYS check `contentRewritten` on the " +
          "response: when it is true the channel altered the text before delivery (today that means " +
          "Airbnb stripped a link, an email address or a phone number), so the guest received " +
          "`deliveredContent`, NOT `submittedContent` — tell the user when that happens. Pass " +
          "`idempotency_key` so a retry cannot send the guest the same message twice.",
        inputSchema: {
          id: z.number().int().positive().describe(
            "Internal Repull thread ID — from `repull_list_conversations`."
          ),
          message: z.string().min(1).max(4000).optional().describe(
            "The text to send the guest. 1–4000 characters. Required unless `attachments` is present " +
              "(and always required on Booking.com)."
          ),
          channel: z.string().optional().describe(
            "Force a channel. Omit to send on whichever channel the conversation already uses (the right default). " +
              "One of airbnb, booking, vrbo, sms, email, website — except on a conversation a connected PMS relays " +
              "(Guesty, Hostaway), where the message goes through the PMS and `channel` may also be the PMS's own " +
              "module name (Guesty: airbnb2, platform, email, sms, whatsapp, or note for an internal note the guest does not see; " +
              "Hostaway: channel, email, sms, whatsapp). " +
              "A PMS that cannot choose a channel answers 422 pms_write_unsupported."
          ),
          attachments: z
            .array(
              z.object({
                url: z.string().url().describe("Public https:// URL of the file. A short-lived signed URL is fine."),
                contentType: z.string().optional().describe("Optional type hint, e.g. image/jpeg."),
                filename: z.string().max(200).optional().describe("Optional filename shown to the guest."),
              })
            )
            .min(1)
            .max(5)
            .optional()
            .describe(
              "Files to send (1–5). Airbnb: JPEG/PNG/GIF/WebP/MP4/QuickTime, each sent as its own message. " +
                "Booking.com: JPEG/PNG, `message` required. SMS/email/website chat reject attachments (422). " +
                "On a conversation a connected PMS relays, files go through the PMS — Guesty and Hostaway cannot " +
                "send attachments and answer 422 pms_write_unsupported."
            ),
          idempotency_key: z.string().optional().describe(
            "Optional Idempotency-Key header. Send a unique string per distinct message: the same key replays the stored response for 24 hours instead of sending again; the same key with CHANGED text is rejected with 422 idempotency_key_reused."
          ),
        },
      },
      async ({ id, idempotency_key, ...body }) => {
        if (!body.message && !body.attachments) {
          return errorText(new Error("Pass `message`, `attachments`, or both."));
        }
        try {
          const data = await client.post(
            resolvePath(TOOL_PATHS.repull_send_conversation_message, { id }),
            {
              body: compact(body as Record<string, unknown>),
              idempotencyKey: idempotency_key,
            }
          );
          return jsonText(data);
        } catch (err) {
          return errorText(err);
        }
      }
    );
  }

  const idempotencyKeySchema = z.string().optional().describe(
    "Optional Idempotency-Key header — the same key replays the stored response for 24 hours instead of acting twice."
  );

  if (enabledScopes.has("inquiries:preapprove")) {
    server.registerTool(
      "repull_preapprove_conversation",
      {
        title: "Pre-approve an Airbnb inquiry",
        description:
          "Pre-approve the guest on an Airbnb inquiry so they can book the dates and price they asked " +
          "about. This commits the listing to that guest — confirm with the user first. Leave " +
          "`block_instant_booking` off unless the guest must book through this pre-approval. Read " +
          "`expiresAt` on the response for when it lapses.",
        inputSchema: {
          id: z.number().int().positive().describe("Repull conversation ID — from `repull_list_inquiries`."),
          block_instant_booking: z.boolean().optional().describe(
            "When true, the guest cannot Instant Book and must book through this pre-approval."
          ),
          idempotency_key: idempotencyKeySchema,
        },
      },
      async ({ id, block_instant_booking, idempotency_key }) => {
        try {
          return jsonText(
            await client.post(resolvePath(TOOL_PATHS.repull_preapprove_conversation, { id }), {
              body: compact({ blockInstantBooking: block_instant_booking }),
              idempotencyKey: idempotency_key,
            })
          );
        } catch (err) {
          return errorText(err);
        }
      }
    );
  }

  if (enabledScopes.has("offers:send")) {
    server.registerTool(
      "repull_send_special_offer",
      {
        title: "Send an Airbnb special offer",
        description:
          "Send the guest on an Airbnb inquiry a special offer: your own dates and whole-stay total. " +
          "The guest can book it straight away, so confirm the dates and price with the user first. " +
          "`total_price` is the whole stay in the listing's Airbnb currency. Keep the returned `id` to " +
          "read or withdraw the offer.",
        inputSchema: {
          id: z.number().int().positive().describe("Repull conversation ID — from `repull_list_inquiries`."),
          check_in: z.string().describe("Check-in date, YYYY-MM-DD."),
          check_out: z.string().describe("Check-out date, YYYY-MM-DD. Must be after check_in."),
          adults: z.number().int().min(1).describe("Number of adults."),
          children: z.number().int().min(0).optional().describe("Number of children."),
          infants: z.number().int().min(0).optional().describe("Number of infants."),
          pets: z.number().int().min(0).optional().describe("Number of pets."),
          total_price: z.number().positive().describe("Total the guest pays for the whole stay."),
          listing_id: z.number().int().positive().optional().describe(
            "Repull listing ID to offer. Defaults to the listing the conversation is about."
          ),
          idempotency_key: idempotencyKeySchema,
        },
      },
      async ({ id, check_in, check_out, adults, children, infants, pets, total_price, listing_id, idempotency_key }) => {
        try {
          return jsonText(
            await client.post(resolvePath(TOOL_PATHS.repull_send_special_offer, { id }), {
              body: compact({
                listingId: listing_id,
                checkIn: check_in,
                checkOut: check_out,
                guests: compact({ adults, children, infants, pets }),
                totalPrice: total_price,
              }),
              idempotencyKey: idempotency_key,
            })
          );
        } catch (err) {
          return errorText(err);
        }
      }
    );
  }

  if (enabledScopes.has("offers:withdraw")) {
    server.registerTool(
      "repull_withdraw_special_offer",
      {
        title: "Withdraw an Airbnb special offer",
        description:
          "Withdraw a special offer the guest has not booked yet. The guest can no longer book it.",
        inputSchema: {
          id: z.number().int().positive().describe("Repull conversation ID the offer was sent on."),
          offer_id: z.string().min(1).describe("Airbnb special-offer id."),
        },
      },
      async ({ id, offer_id }) => {
        try {
          return jsonText(
            await client.delete(
              resolvePath(TOOL_PATHS.repull_withdraw_special_offer, { id, offerId: offer_id })
            )
          );
        } catch (err) {
          return errorText(err);
        }
      }
    );
  }

  if (enabledScopes.has("reservations:accept")) {
    server.registerTool(
      "repull_accept_reservation_request",
      {
        title: "Accept an Airbnb booking request",
        description:
          "Accept a pending Airbnb booking request, turning it into a confirmed reservation. Only a " +
          "reservation with status `pending` and a future `respondBy` can be answered. Confirm with the " +
          "user first — this books the stay.",
        inputSchema: {
          id: z.number().int().positive().describe("Repull reservation ID of the pending request."),
          idempotency_key: idempotencyKeySchema,
        },
      },
      async ({ id, idempotency_key }) => {
        try {
          return jsonText(
            await client.post(resolvePath(TOOL_PATHS.repull_accept_reservation_request, { id }), {
              body: {},
              idempotencyKey: idempotency_key,
            })
          );
        } catch (err) {
          return errorText(err);
        }
      }
    );
  }

  if (enabledScopes.has("reservations:decline")) {
    server.registerTool(
      "repull_decline_reservation_request",
      {
        title: "Decline an Airbnb booking request",
        description:
          "Decline a pending Airbnb booking request. `message` is sent to the guest with the decline. " +
          "Confirm with the user first — the guest loses the booking.",
        inputSchema: {
          id: z.number().int().positive().describe("Repull reservation ID of the pending request."),
          reason: z
            .enum([
              "dates_not_available",
              "not_comfortable",
              "listing_not_ready",
              "different_dates_needed",
              "spam",
              "other",
            ])
            .describe("Airbnb's decline reason."),
          message: z.string().min(1).max(500).describe("Sent to the guest by Airbnb with the decline."),
          idempotency_key: idempotencyKeySchema,
        },
      },
      async ({ id, reason, message, idempotency_key }) => {
        try {
          return jsonText(
            await client.post(resolvePath(TOOL_PATHS.repull_decline_reservation_request, { id }), {
              body: { reason, message },
              idempotencyKey: idempotency_key,
            })
          );
        } catch (err) {
          return errorText(err);
        }
      }
    );
  }

  if (enabledScopes.has("booking-properties:rename")) {
    server.registerTool(
      "repull_rename_booking_property",
      {
        title: "Rename a Booking.com property",
        description:
          "Change the property name guests see on Booking.com. Only the name is sent — never rooms, " +
          "prices or availability. 3–255 characters, no emoji, none of `| < >`, not all capitals " +
          "(`422 invalid_params`). Booking.com's own refusal comes back as `422 booking_rejected`. " +
          "Sending the current name changes nothing (`changed: false`). Confirm the new name with the user first.",
        inputSchema: {
          id: z.string().describe("Repull listing id (numeric string); the property is the one this listing is on."),
          name: z.string().min(3).max(255).describe("The new property name."),
          hotel_id: z.string().optional().describe(
            "Booking.com hotel id — required when the listing is on several properties (else `409 ambiguous_booking_mapping`)."
          ),
          idempotency_key: idempotencyKeySchema,
        },
      },
      async ({ id, name, hotel_id, idempotency_key }) => {
        try {
          return jsonText(
            await client.patch(resolvePath(TOOL_PATHS.repull_rename_booking_property, { id }), {
              query: compact({ hotel_id }),
              body: { name },
              idempotencyKey: idempotency_key,
            })
          );
        } catch (err) {
          return errorText(err);
        }
      }
    );
  }

  if (enabledScopes.has("booking-rooms:update")) {
    server.registerTool(
      "repull_update_booking_room",
      {
        title: "Change a Booking.com room: name, occupancy, bathrooms",
        description:
          "Change a Booking.com room's name (by `name` or `unitNameId`, optionally with `unitTypeId`), its " +
          "occupancy (`maxGuests`, `maxAdults`, `maxChildren` — adults and children at most guests) and its " +
          "bathrooms (`bathrooms` as a count, or `bathroomDetails` as the exact list). Send any combination; " +
          "prices, availability and restrictions are never sent. The room is read back and the answer is " +
          "what Booking.com now holds. Read the room first with `repull_get_booking_room` and confirm the " +
          "change with the user — occupancy decides who can book.",
        inputSchema: {
          id: z.string().describe("Repull listing id (numeric string), not a Booking.com hotel id."),
          room_id: z.string().describe("Booking.com room id, from `repull_list_booking_rooms`."),
          hotel_id: z.string().optional().describe(
            "Booking.com hotel id — only when the listing is published under more than one property."
          ),
          name: z.string().optional().describe("Exact text of a Booking.com unit name (case-insensitive)."),
          unitNameId: z.number().int().optional().describe("Booking.com unit name id."),
          unitTypeId: z.number().int().optional().describe("Change the unit type too; needs a name of that type."),
          maxGuests: z.number().int().min(1).max(100).optional().describe("Max guests in the room."),
          maxAdults: z.number().int().min(1).max(100).optional().describe("Max adults, at most max guests."),
          maxChildren: z.number().int().min(0).max(100).optional().describe("Max children (3-17), at most max guests."),
          bathrooms: z.number().int().min(0).max(20).optional().describe(
            "How many bathrooms; existing ones are kept, private ones added or the last ones removed. Send this or `bathroomDetails`."
          ),
          bathroomDetails: z
            .array(
              z.object({
                type: z.enum(["private", "shared"]),
                location: z
                  .enum([
                    "ensuite",
                    "next_door",
                    "down_the_hall",
                    "opposite_the_room",
                    "in_the_hallway",
                    "other",
                    "inside_the_unit",
                  ])
                  .nullable()
                  .optional(),
              })
            )
            .max(20)
            .optional()
            .describe("The room's bathrooms, exactly (replaces what Booking.com has; `[]` removes them all)."),
          idempotency_key: idempotencyKeySchema,
        },
      },
      async ({ id, room_id, hotel_id, idempotency_key, ...body }) => {
        const fields = compact(body as Record<string, unknown>);
        if (Object.keys(fields).length === 0) {
          return errorText(
            new Error("Pass at least one of `name`, `unitNameId`, `maxGuests`, `maxAdults`, `maxChildren`, `bathrooms`, `bathroomDetails`.")
          );
        }
        try {
          return jsonText(
            await client.patch(resolvePath(TOOL_PATHS.repull_update_booking_room, { id, roomId: room_id }), {
              query: compact({ hotel_id }),
              body: fields,
              idempotencyKey: idempotency_key,
            })
          );
        } catch (err) {
          return errorText(err);
        }
      }
    );
  }

  if (enabledScopes.has("rate-plans:update")) {
    server.registerTool(
      "repull_update_listing_rate_plan",
      {
        title: "Update a rate plan",
        description:
          "Change a listing's rate plan: `name`, `mealPlan`, `cancellationPolicy`, `active`, or its Booking.com " +
          "pricing type (`pricingType`: standard, rlo, obp, los; `maxOccupancy` with rlo). Send only what changes. " +
          "CHANGING THE PRICING TYPE REMOVES THE PLAN'S PRICES ON BOOKING.COM for every room-rate that changes " +
          "type: it needs `confirm: true` (else `422 confirmation_required` and nothing is sent), and the prices " +
          "must be sent again afterwards. Confirm with the user first. Get `rate_plan_id` from `repull_list_listing_rate_plans`.",
        inputSchema: {
          id: z.string().describe("Repull listing id (numeric string)."),
          rate_plan_id: z.string().describe("Rate plan id, e.g. `booking:70596571`, from `repull_list_listing_rate_plans`."),
          propertyId: z.string().optional().describe(
            "Booking.com Hotel ID — only when the listing has a room on several Booking.com properties."
          ),
          name: z.string().max(100).optional().describe("New plan name."),
          mealPlan: z
            .enum([
              "none",
              "breakfast",
              "half_board",
              "full_board",
              "all_inclusive",
              "lunch",
              "dinner",
              "breakfast_and_lunch",
              "lunch_and_dinner",
            ])
            .optional()
            .describe("Meal plan, applied on every room the plan is sold on."),
          cancellationPolicy: z
            .enum(["free_cancellation", "flexible", "moderate", "strict", "super_strict_30", "super_strict_60", "non_refundable"])
            .optional()
            .describe("Cancellation policy, applied on every room the plan is sold on."),
          active: z.boolean().optional().describe("`false` deactivates the plan, `true` reactivates it."),
          pricingType: z.enum(["standard", "rlo", "obp", "los"]).optional().describe(
            "Booking.com pricing type for every room-rate of the plan. Removes the existing prices of each room-rate that changes type."
          ),
          maxOccupancy: z.number().int().min(1).optional().describe(
            "With `pricingType: rlo` only: the occupancy the single price is for (default the room's max adults)."
          ),
          confirm: z.boolean().optional().describe(
            "Required as true with a `pricingType` that changes a room-rate: accepts that Booking.com removes its prices."
          ),
          idempotency_key: idempotencyKeySchema,
        },
      },
      async ({ id, rate_plan_id, propertyId, idempotency_key, ...body }) => {
        const fields = compact(body as Record<string, unknown>);
        if (Object.keys(fields).length === 0) {
          return errorText(
            new Error("Pass at least one of `name`, `mealPlan`, `cancellationPolicy`, `active`, `pricingType`.")
          );
        }
        try {
          return jsonText(
            await client.patch(
              resolvePath(TOOL_PATHS.repull_update_listing_rate_plan, { id, ratePlanId: rate_plan_id }),
              { query: compact({ propertyId }), body: fields, idempotencyKey: idempotency_key }
            )
          );
        } catch (err) {
          return errorText(err);
        }
      }
    );
  }
}

// ---------------------------------------------------------------------------
// Connect tools. These kick off OAuth flows or provision sessions; they don't
// mutate listings or reservations. The guest/reservation/messaging writes live
// in registerWriteTools() above, gated behind REPULL_MCP_ENABLE_WRITES.
// ---------------------------------------------------------------------------

export function registerConnectTools(server: McpServer, client: RepullClient): void {
  server.registerTool(
    "repull_list_connections",
    {
      title: "List active PMS/OTA connections",
      description:
        "List every PMS/OTA connection on the workspace, with status (`connected`, `disconnected`, " +
        "`error`, ...). Use this to check what the user has wired up before suggesting actions. Also " +
        "surfaced inside `repull_whoami`.",
      inputSchema: {},
    },
    async () => {
      try {
        return jsonText(await client.get(TOOL_PATHS.repull_list_connections));
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "repull_list_connect_providers",
    {
      title: "List connectable channels (registry)",
      description:
        "List every channel the user can connect to (PMS adapters + OTAs), with metadata like " +
        "display name, supported features, and required credentials. Use this to answer 'what can I " +
        "connect Repull to?' before kicking off a Connect flow.",
      inputSchema: {},
    },
    async () => {
      try {
        return jsonText(await client.get(TOOL_PATHS.repull_list_connect_providers));
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "repull_create_connect_session",
    {
      title: "Start a single-provider Connect flow",
      description:
        "Create a Connect session for ONE specific provider. For Airbnb (and other OAuth-based " +
        "channels), returns a hosted `oauthUrl` to redirect the user to. For PMS providers, accepts " +
        "API-key credentials directly in the request body. For 'track' (TRACK Hospitality Software) pass " +
        "`domain`, `apiKey` and `apiSecret` (plus the optional Track fields); the call goes to " +
        "`POST /v1/connect/track/credentials`, which validates the key against Track, stores the connection " +
        "and queues the first sync. This is the safe, read-mostly write surface " +
        "— no reservations or listings are mutated. For a multi-channel picker UI, use " +
        "`repull_create_connect_picker_session` instead.",
      inputSchema: {
        provider: z
          .enum([
            "airbnb",
            "booking",
            "vrbo",
            "plumguide",
            "guesty",
            "hostaway",
            "hostfully",
            "lodgify",
            "ownerrez",
            "stayntouch",
            "track",
          ])
          .describe(
            "Target provider. Use 'airbnb' for OAuth flows; PMS providers expect API-key credentials in the request."
          ),
        redirectUrl: z
          .string()
          .url()
          .optional()
          .describe(
            "Airbnb only — where to redirect the user after the OAuth flow completes."
          ),
        accessType: z
          .enum(["read_only", "full_access", "messaging"])
          .optional()
          .describe(
            "Airbnb only — OAuth scope set. 'read_only' grants read-only scopes; 'messaging' adds message read/send " +
              "without property management (coexists with a PMS that holds it); 'full_access' grants full host " +
              "scopes. Passing it LOCKS the consent screen to that tier. Omit it (recommended) to let the host choose."
          ),
        apiKey: z.string().optional().describe(
          "PMS providers only — the customer's API key for the target PMS."
        ),
        domain: z.string().optional().describe(
          "Track only (required) — the Track domain, e.g. `acme.trackhs.com` or just `acme`."
        ),
        apiSecret: z.string().optional().describe(
          "Track only (required) — the API secret paired with `apiKey`."
        ),
        keyType: z.enum(["server", "channel"]).optional().describe(
          "Track only — 'server' (default; Configuration → Company Setup → API Keys, full access) or " +
            "'channel' (PMS Setup → Distribution Channels, booking only)."
        ),
        authMode: z.enum(["hmac", "basic"]).optional().describe(
          "Track only — how requests to Track are signed. Default 'hmac'; leave it unless Track support said otherwise."
        ),
        hmacRealm: z.string().optional().describe("Track only — HMAC realm. Defaults to `Acquia`."),
        secretIsBase64: z.boolean().optional().describe(
          "Track only — whether `apiSecret` is base64-encoded, as Track issues it (default true)."
        ),
        paymentTypeId: z.number().int().optional().describe(
          "Track only — the Track payment type that payments recorded through this connection post to."
        ),
        moveReasonId: z.number().int().optional().describe(
          "Track only — the Track move reason used when a reservation moves to another unit. Without it, unit changes are refused."
        ),
        clientId: z.string().optional().describe(
          "Plumguide only — client ID for the customer's Plumguide partner credentials."
        ),
        clientSecret: z.string().optional().describe(
          "Plumguide only — client secret for the customer's Plumguide partner credentials."
        ),
        idempotency_key: z.string().optional().describe(
          "Optional Idempotency-Key header — pass the same value to retry a Connect call without creating a duplicate session. Recommended for production agents."
        ),
      },
    },
    async (args) => {
      try {
        const { provider, idempotency_key, ...body } = args;
        if (provider === "track") {
          const { domain, apiKey, apiSecret, keyType, authMode, hmacRealm, secretIsBase64, paymentTypeId, moveReasonId } =
            body;
          if (!domain || !apiKey || !apiSecret) {
            return errorText(
              new Error("Track needs `domain`, `apiKey` and `apiSecret` (a Server Key from Configuration → Company Setup → API Keys).")
            );
          }
          const credentials = compact({
            domain,
            apiKey,
            apiSecret,
            keyType,
            authMode,
            hmacRealm,
            secretIsBase64,
            paymentTypeId,
            moveReasonId,
          } as Record<string, unknown>);
          const data = await client.post(TOOL_PATHS.repull_create_connect_session_track, {
            body: { credentials },
            idempotencyKey: idempotency_key,
          });
          return jsonText(data);
        }
        const data = await client.post(resolvePath(TOOL_PATHS.repull_create_connect_session, { provider }), {
          body: compact(body as Record<string, unknown>),
          idempotencyKey: idempotency_key,
        });
        return jsonText(data);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.registerTool(
    "repull_create_connect_picker_session",
    {
      title: "Start a multi-channel Connect picker session",
      description:
        "Create a Connect picker session that shows the user a UI listing every connectable channel, " +
        "lets them pick one, and routes them through the right OAuth/API-key flow. Use this when the " +
        "user wants to connect 'something' but hasn't picked a provider yet. Returns a hosted URL the " +
        "user opens in a browser. After they finish, they land back on `redirectUrl` with status query params.",
      inputSchema: {
        redirectUrl: z.string().url().describe(
          "Where to send the user after they finish (or cancel) the picker. Status query params are appended (e.g. `?session=...&status=connected`)."
        ),
        state: z.string().optional().describe(
          "Optional opaque correlation token. Echoed back unchanged in the response so you can match the session to your own context."
        ),
        allowed_providers: z.array(z.string()).optional().describe(
          "Optional whitelist of provider IDs the picker should expose (e.g. ['airbnb', 'booking', 'guesty']). Omit to show every channel in the registry. tiket.com connects only through this picker: pass ['tiket'] to open straight on it."
        ),
        idempotency_key: z.string().optional().describe(
          "Optional Idempotency-Key header — pass the same value to safely retry without spawning a duplicate session."
        ),
      },
    },
    async ({ idempotency_key, ...body }) => {
      try {
        const data = await client.post(TOOL_PATHS.repull_create_connect_picker_session, {
          body: compact(body as Record<string, unknown>),
          idempotencyKey: idempotency_key,
        });
        return jsonText(data);
      } catch (err) {
        return errorText(err);
      }
    }
  );
}

// ---------------------------------------------------------------------------

// Only auto-run the server when this file is executed directly (`node
// dist/index.js`, the package's `bin` entry point) — NOT when it's imported,
// e.g. by src/write-tools.test.ts to exercise registerWriteTools()/
// parseWriteScopes() against a fake McpServer without booting a real stdio
// server.
const isMainModule =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];

if (isMainModule) {
  main().catch((err) => {
    process.stderr.write(
      `[${PACKAGE_NAME}] fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`
    );
    process.exit(1);
  });
}
