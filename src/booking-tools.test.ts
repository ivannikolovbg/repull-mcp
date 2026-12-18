/**
 * Booking.com room / property / rate-plan tools (vanio-repull-api#916).
 * Reads are always on; the three writes are explicit-only scopes — the
 * `*` / `all` wildcard never turns them on, because they change what guests
 * see (property name), who can book (room occupancy) and what a stay costs
 * (a pricing-type change removes the plan's prices on Booking.com).
 */

import { describe, it, expect } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RepullClient } from "./client.js";
import { parseWriteScopes, registerReadTools, registerWriteTools, type WriteScope } from "./index.js";
import { TOOL_PATHS, SPEC_PATHS, OPENAPI_SPEC } from "./openapi-paths.js";

type Handler = (args: Record<string, unknown>) => Promise<{ isError?: boolean }>;
type Call = { method: string; path: string; query?: Record<string, unknown>; body?: unknown };

function capture(register: (s: McpServer, c: RepullClient) => void) {
  const handlers = new Map<string, Handler>();
  const calls: Call[] = [];
  const server = {
    registerTool: (name: string, _config: unknown, handler: Handler) => {
      handlers.set(name, handler);
    },
  } as unknown as McpServer;
  const record =
    (method: string) =>
    async (path: string, opts?: { query?: Record<string, unknown>; body?: unknown }) => {
      calls.push({ method, path, query: opts?.query, body: opts?.body });
      return { ok: true };
    };
  const client = {
    get: record("GET"),
    post: record("POST"),
    put: record("PUT"),
    patch: record("PATCH"),
    delete: record("DELETE"),
  } as unknown as RepullClient;
  register(server, client);
  return { handlers, calls };
}

const READS = ["repull_list_booking_rooms", "repull_get_booking_room", "repull_list_listing_rate_plans"] as const;
const WRITES = {
  "booking-properties:rename": "repull_rename_booking_property",
  "booking-rooms:update": "repull_update_booking_room",
  "rate-plans:update": "repull_update_listing_rate_plan",
} as const;

function opId(path: string, method: string): string | undefined {
  const ops = (OPENAPI_SPEC.paths as Record<string, Record<string, { operationId?: string }>>)[path];
  return ops?.[method]?.operationId;
}

describe("Booking.com room, property and rate-plan tools", () => {
  it("reads are registered on paths the bundled spec declares", () => {
    const { handlers } = capture(registerReadTools);
    for (const name of READS) {
      expect(handlers.has(name), name).toBe(true);
      expect(SPEC_PATHS.has(TOOL_PATHS[name]), TOOL_PATHS[name]).toBe(true);
    }
    expect(opId(TOOL_PATHS.repull_get_booking_room, "get")).toBe("get_booking_room");
    expect(opId(TOOL_PATHS.repull_rename_booking_property, "patch")).toBe("rename_booking_property");
    expect(opId(TOOL_PATHS.repull_update_booking_room, "patch")).toBe("rename_booking_room");
    expect(opId(TOOL_PATHS.repull_update_listing_rate_plan, "patch")).toBe("update_listing_rate_plan");
  });

  it("reads send GET with the API's query names", async () => {
    const { handlers, calls } = capture(registerReadTools);
    await handlers.get("repull_list_booking_rooms")!({ id: "4118" });
    await handlers.get("repull_get_booking_room")!({ id: "4118", room_id: "123401", hotel_id: "1234" });
    await handlers.get("repull_list_listing_rate_plans")!({ id: "4118", channel: "booking" });
    expect(calls).toEqual([
      { method: "GET", path: "/v1/channels/booking/properties/4118/rooms", query: {}, body: undefined },
      {
        method: "GET",
        path: "/v1/channels/booking/properties/4118/rooms/123401",
        query: { hotel_id: "1234" },
        body: undefined,
      },
      { method: "GET", path: "/v1/listings/4118/rate-plans", query: { channel: "booking" }, body: undefined },
    ]);
  });

  it("writes are explicit-only: the wildcard does not register them", () => {
    const { enabled } = parseWriteScopes("all");
    const { handlers } = capture((s, c) => registerWriteTools(s, c, enabled));
    for (const name of Object.values(WRITES)) expect(handlers.has(name), name).toBe(false);
  });

  it("writes register when named and PATCH the spec's paths with the API's body", async () => {
    const { enabled } = parseWriteScopes(Object.keys(WRITES).join(","));
    expect([...enabled].sort()).toEqual((Object.keys(WRITES) as WriteScope[]).sort());
    const { handlers, calls } = capture((s, c) => registerWriteTools(s, c, enabled));
    await handlers.get("repull_rename_booking_property")!({ id: "4118", name: "Maple Road Apartments" });
    await handlers.get("repull_update_booking_room")!({
      id: "4118",
      room_id: "123401",
      maxGuests: 6,
      maxAdults: 4,
      bathroomDetails: [{ type: "private", location: "ensuite" }],
    });
    await handlers.get("repull_update_listing_rate_plan")!({
      id: "4118",
      rate_plan_id: "booking:70596571",
      pricingType: "rlo",
      maxOccupancy: 2,
      confirm: true,
    });
    expect(calls).toEqual([
      {
        method: "PATCH",
        path: "/v1/channels/booking/properties/4118",
        query: {},
        body: { name: "Maple Road Apartments" },
      },
      {
        method: "PATCH",
        path: "/v1/channels/booking/properties/4118/rooms/123401",
        query: {},
        body: { maxGuests: 6, maxAdults: 4, bathroomDetails: [{ type: "private", location: "ensuite" }] },
      },
      {
        method: "PATCH",
        path: "/v1/listings/4118/rate-plans/booking%3A70596571",
        query: {},
        body: { pricingType: "rlo", maxOccupancy: 2, confirm: true },
      },
    ]);
  });

  it("an update with nothing to change is refused before any call", async () => {
    const { enabled } = parseWriteScopes(Object.keys(WRITES).join(","));
    const { handlers, calls } = capture((s, c) => registerWriteTools(s, c, enabled));
    expect((await handlers.get("repull_update_booking_room")!({ id: "4118", room_id: "1" })).isError).toBe(true);
    expect(
      (await handlers.get("repull_update_listing_rate_plan")!({ id: "4118", rate_plan_id: "booking:1" })).isError
    ).toBe(true);
    expect(calls).toEqual([]);
  });
});
