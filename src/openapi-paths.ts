/**
 * Spec-derived path resolution for @repull/mcp.
 *
 * Every tool in `index.ts` used to hardcode its own `/v1/...` literal. That
 * meant a path removed or renamed on the live API would silently start
 * 404ing at runtime instead of failing loudly at build/test time. This
 * module is the single place tool handlers resolve paths through:
 *
 *   1. `openapi/v1.json` — a committed snapshot of the live spec
 *      (https://api.repull.dev/openapi.json), loaded from disk so the
 *      server has zero network dependency at startup.
 *   2. `TOOL_PATHS` — a plain typed map from tool name -> spec path
 *      template (e.g. `/v1/reservations/{id}`).
 *   3. `resolvePath()` — fills in `{param}` placeholders for templated
 *      paths, in one place instead of scattered template literals.
 *   4. `assertToolPathsExistInSpec()` — verifies every template in
 *      `TOOL_PATHS` is still a real key in the bundled spec's `paths`
 *      object. Runs at module load (so a stale map crashes server startup
 *      loudly) and is also asserted directly in `openapi-paths.test.ts`.
 *
 * This is deliberately NOT a generic router — just a const map + a small
 * interpolation helper. Keep it that way.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const moduleDir = dirname(fileURLToPath(import.meta.url));
// Compiled output lives at dist/openapi-paths.js; the spec snapshot ships
// alongside dist/ at the package root (see package.json "files").
const SPEC_PATH = join(moduleDir, "..", "openapi", "v1.json");

interface OpenApiSpec {
  info?: { title?: string; version?: string };
  paths?: Record<string, unknown>;
  [key: string]: unknown;
}

function loadSpec(): OpenApiSpec {
  let raw: string;
  try {
    raw = readFileSync(SPEC_PATH, "utf-8");
  } catch (err) {
    throw new Error(
      `[openapi-paths] Failed to read bundled OpenAPI spec snapshot at ${SPEC_PATH}: ` +
        `${err instanceof Error ? err.message : String(err)}. This file ships with the ` +
        `package (openapi/v1.json) — if it's missing, reinstall @repull/mcp.`
    );
  }
  try {
    return JSON.parse(raw) as OpenApiSpec;
  } catch (err) {
    throw new Error(
      `[openapi-paths] Bundled OpenAPI spec snapshot at ${SPEC_PATH} is not valid JSON: ` +
        `${err instanceof Error ? err.message : String(err)}.`
    );
  }
}

/** The bundled OpenAPI spec snapshot, parsed once at module load. */
export const OPENAPI_SPEC: OpenApiSpec = loadSpec();

/** Every path template declared in the bundled spec, e.g. `/v1/reservations/{id}`. */
export const SPEC_PATHS: ReadonlySet<string> = new Set(Object.keys(OPENAPI_SPEC.paths ?? {}));

/**
 * Maps each MCP tool (or tool sub-call, for tools that hit more than one
 * endpoint) to the OpenAPI path template it calls. Tool handlers in
 * `index.ts` resolve paths ONLY through this map — never a literal string.
 */
export const TOOL_PATHS = {
  repull_health_check: "/v1/health",
  repull_whoami_usage: "/v1/usage/tier",
  repull_whoami_connect: "/v1/connect",
  repull_list_reservations: "/v1/reservations",
  repull_get_reservation: "/v1/reservations/{id}",
  repull_create_reservation: "/v1/reservations",
  repull_quote_reservation: "/v1/reservations/quote",
  repull_update_reservation: "/v1/reservations/{id}",
  repull_list_properties: "/v1/properties",
  repull_get_property: "/v1/properties/{id}",
  repull_list_listings: "/v1/listings",
  repull_list_airbnb_listings: "/v1/channels/airbnb/listings",
  repull_get_airbnb_listing: "/v1/channels/airbnb/listings/{id}",
  repull_get_airbnb_booking_settings: "/v1/channels/airbnb/listings/{id}/booking-settings",
  repull_get_airbnb_listing_details: "/v1/channels/airbnb/listings/{id}/details",
  repull_list_airbnb_listing_photos: "/v1/channels/airbnb/listings/{id}/photos",
  repull_list_airbnb_listing_rooms: "/v1/channels/airbnb/listings/{id}/rooms",
  repull_list_airbnb_listing_amenities: "/v1/channels/airbnb/listings/{id}/amenities",
  repull_list_airbnb_listing_descriptions: "/v1/channels/airbnb/listings/{id}/descriptions",
  repull_list_airbnb_listing_permits: "/v1/channels/airbnb/listings/{id}/permits",
  repull_list_airbnb_listing_safety_disclosures:
    "/v1/channels/airbnb/listings/{id}/safety-disclosures",
  repull_list_tiket_properties: "/v1/channels/tiket/properties",
  repull_get_tiket_availability: "/v1/channels/tiket/availability",
  repull_get_tiket_listing_pricing: "/v1/channels/tiket/listings/{id}/pricing",
  repull_list_tiket_reservations: "/v1/channels/tiket/reservations",
  repull_list_vrbo_listings: "/v1/channels/vrbo/listings",
  repull_get_vrbo_listing_content: "/v1/channels/vrbo/listings/{id}/content",
  repull_get_vrbo_listing: "/v1/channels/vrbo/listings/{id}",
  repull_get_vrbo_reservation: "/v1/channels/vrbo/reservations/{code}",
  repull_list_vrbo_listing_descriptions: "/v1/channels/vrbo/listings/{id}/descriptions",
  repull_get_vrbo_listing_details: "/v1/channels/vrbo/listings/{id}/details",
  repull_list_vrbo_listing_photos: "/v1/channels/vrbo/listings/{id}/photos",
  repull_list_vrbo_listing_amenities: "/v1/channels/vrbo/listings/{id}/amenities",
  repull_list_vrbo_listing_rooms: "/v1/channels/vrbo/listings/{id}/rooms",
  repull_get_vrbo_listing_house_rules: "/v1/channels/vrbo/listings/{id}/house-rules",
  repull_get_vrbo_listing_booking_settings: "/v1/channels/vrbo/listings/{id}/booking-settings",
  repull_get_vrbo_listing_cancellation: "/v1/channels/vrbo/listings/{id}/cancellation",
  repull_get_vrbo_listing_fees: "/v1/channels/vrbo/listings/{id}/fees",
  repull_get_vrbo_listing_rates: "/v1/channels/vrbo/listings/{id}/rates",
  repull_list_vrbo_listing_permits: "/v1/channels/vrbo/listings/{id}/permits",
  repull_list_vrbo_listing_safety_disclosures:
    "/v1/channels/vrbo/listings/{id}/safety-disclosures",
  repull_list_booking_rooms: "/v1/channels/booking/properties/{id}/rooms",
  repull_get_booking_room: "/v1/channels/booking/properties/{id}/rooms/{roomId}",
  repull_list_listing_rate_plans: "/v1/listings/{id}/rate-plans",
  repull_rename_booking_property: "/v1/channels/booking/properties/{id}",
  repull_update_booking_room: "/v1/channels/booking/properties/{id}/rooms/{roomId}",
  repull_update_listing_rate_plan: "/v1/listings/{id}/rate-plans/{ratePlanId}",
  repull_list_guests: "/v1/guests",
  repull_get_guest: "/v1/guests/{id}",
  repull_create_guest: "/v1/guests",
  repull_update_guest: "/v1/guests/{id}",
  repull_list_conversations: "/v1/conversations",
  repull_list_conversation_messages: "/v1/conversations/{id}/messages",
  repull_send_conversation_message: "/v1/conversations/{id}/messages",
  repull_list_inquiries: "/v1/inquiries",
  repull_get_conversation_special_offer: "/v1/conversations/{id}/special-offers/{offerId}",
  repull_preapprove_conversation: "/v1/conversations/{id}/pre-approval",
  repull_send_special_offer: "/v1/conversations/{id}/special-offers",
  repull_withdraw_special_offer: "/v1/conversations/{id}/special-offers/{offerId}",
  repull_accept_reservation_request: "/v1/reservations/{id}/accept",
  repull_decline_reservation_request: "/v1/reservations/{id}/decline",
  repull_list_connections: "/v1/connect",
  repull_list_connect_providers: "/v1/connect/providers",
  repull_create_connect_session: "/v1/connect/{provider}",
  // Track connects through its credentials endpoint, not POST /v1/connect/{provider}.
  repull_create_connect_session_track: "/v1/connect/track/credentials",
  repull_create_connect_picker_session: "/v1/connect",
} as const satisfies Record<string, string>;

export type ToolPathName = keyof typeof TOOL_PATHS;

/**
 * Fills in `{param}` placeholders in a spec path template with concrete,
 * URI-encoded values. Keeps interpolation in one place instead of scattered
 * template literals across tool handlers.
 *
 *   resolvePath(TOOL_PATHS.repull_get_reservation, { id: 12345 })
 *   -> "/v1/reservations/12345"
 */
export function resolvePath(
  template: string,
  params: Record<string, string | number>
): string {
  return template.replace(/\{([^}]+)\}/g, (_match, key: string) => {
    if (!(key in params)) {
      throw new Error(`resolvePath: missing param "${key}" for template "${template}"`);
    }
    return encodeURIComponent(String(params[key]));
  });
}

/**
 * Verifies every path template referenced in `TOOL_PATHS` still exists as a
 * key in the bundled spec's `paths` object. This is the "fail loudly
 * instead of silently drifting" guarantee: if the live API removes or
 * renames a path and the snapshot is refreshed without updating this map
 * (or vice versa), this throws instead of the tool quietly 404ing at
 * runtime.
 */
export function assertToolPathsExistInSpec(): void {
  const missing = Object.entries(TOOL_PATHS).filter(([, path]) => !SPEC_PATHS.has(path));
  if (missing.length > 0) {
    const detail = missing.map(([tool, path]) => `${tool} -> ${path}`).join(", ");
    throw new Error(
      `[openapi-paths] Path(s) referenced by TOOL_PATHS are missing from the bundled ` +
        `OpenAPI spec (openapi/v1.json): ${detail}. Either the live API removed/renamed ` +
        `these paths (update TOOL_PATHS) or the snapshot is stale (refresh openapi/v1.json).`
    );
  }
}

// Run at module load so a stale/drifted map crashes server startup loudly
// rather than letting an individual tool call fail confusingly later.
assertToolPathsExistInSpec();
