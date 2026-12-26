# @repull/mcp

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-ivannikolovbg-repull-mcp-014c214d/badge.svg)](https://www.tensorblock.co/mcp/servers/github-ivannikolovbg-repull-mcp-014c214d)

**A Model Context Protocol (MCP) server for the [Repull](https://repull.dev) API.** Lets Claude Desktop, Cursor, Cline, Continue, and any other MCP-compatible client read reservations, properties, listings, guests, and conversations across Airbnb, Booking.com, Vrbo and more channels, plus 14 PMS platforms — through one API key.

> Read-mostly by default. Out of the box this server exposes read endpoints plus the "start a Connect flow" entry points — nothing that touches a live booking. Thirteen mutating tools (create/update a reservation, create/update a guest, send a guest a message, and — named explicitly only — answer Airbnb inquiries and booking requests, rename a Booking.com property, change a Booking.com room or a rate plan) exist but are **off unless you opt in**, one scope at a time, via `REPULL_MCP_ENABLE_WRITES`. See [Write tools (opt-in)](#write-tools-opt-in) below. The rest of the mutating surface (cancel, push pricing, webhooks, etc.) still isn't exposed at all.

## Why this server is built for agents

The whole point of an MCP server is that the agent on the other side can self-serve. This one is built around that:

- **Discovery built in.** `repull_list_endpoints` summarizes every endpoint in the OpenAPI spec; `repull_get_docs` reads the same docs pages humans see. The agent never has to leave the conversation to figure out what's possible.
- **Introspection built in.** `repull_whoami` returns the workspace, plan, and connected channels in one call. Agents use this to avoid suggesting actions that will fail (e.g. "this account doesn't have Booking.com connected").
- **Errors carry the full envelope.** When the API returns `{ error: { code, message, fix, docs_url, field } }`, every tool surfaces all of those fields verbatim. Agents read `fix` and `docs_url` and self-correct instead of bouncing back to the human.
- **Cursor pagination is explicit.** List tools accept `cursor` and the schema describes how to paginate. We don't auto-paginate, because LLMs do better when they decide when to fetch the next page (cost / context window).
- **Idempotency keys on writes.** Every mutating tool — the always-on Connect tools and the opt-in reservation/guest/messaging tools — accepts an `idempotency_key` parameter that maps to the `Idempotency-Key` header — safe to retry without duplicating sessions, bookings, guests, or messages.

## Setup

### 1. Get a Repull API key

Sign up at [repull.dev/dashboard](https://repull.dev/dashboard) and grab a key. Keys look like `sk_test_...` (sandbox) or `sk_live_...` (production). The MCP server respects whichever you pass.

### 2. Add to your MCP client

#### Claude Desktop

Edit `claude_desktop_config.json` (macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`, Windows: `%APPDATA%\Claude\claude_desktop_config.json`) and add:

```json
{
  "mcpServers": {
    "repull": {
      "command": "npx",
      "args": ["-y", "@repull/mcp"],
      "env": {
        "REPULL_API_KEY": "sk_test_your_key_here"
      }
    }
  }
}
```

Restart Claude Desktop. The Repull tools will appear in the tool picker.

#### Cursor

Edit `~/.cursor/mcp.json` (or your project's `.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "repull": {
      "command": "npx",
      "args": ["-y", "@repull/mcp"],
      "env": {
        "REPULL_API_KEY": "sk_test_your_key_here"
      }
    }
  }
}
```

#### Cline (VS Code)

In Cline's MCP settings (Command Palette → "Cline: Open MCP Settings"), add:

```json
{
  "mcpServers": {
    "repull": {
      "command": "npx",
      "args": ["-y", "@repull/mcp"],
      "env": {
        "REPULL_API_KEY": "sk_test_your_key_here"
      }
    }
  }
}
```

#### Continue

In your `~/.continue/config.json`, add the server under `experimental.modelContextProtocolServers`:

```json
{
  "experimental": {
    "modelContextProtocolServers": [
      {
        "transport": {
          "type": "stdio",
          "command": "npx",
          "args": ["-y", "@repull/mcp"],
          "env": {
            "REPULL_API_KEY": "sk_test_your_key_here"
          }
        }
      }
    ]
  }
}
```

#### Any other stdio MCP client

The server reads `REPULL_API_KEY` from the environment and speaks MCP over stdio. Spawn it with `npx -y @repull/mcp` (or `node /path/to/dist/index.js` if you've cloned the repo).

#### Plugin hosts (Open Plugin Spec)

This repo ships a root [`.mcp.json`](./.mcp.json) conforming to the [Open Plugin Specification](https://github.com/vercel-labs/open-plugin-spec) — the same `mcpServers` shape Cursor, Cline, and Continue already understand. Plugin hosts that auto-discover MCP servers from `.mcp.json` will pick this server up automatically; users only need to set `REPULL_API_KEY` in their environment (or via the host's secret-injection mechanism).

### 3. Optional environment variables

| Variable | Default | Purpose |
|---|---|---|
| `REPULL_API_KEY` | *(required)* | Your Repull API key. |
| `REPULL_API_BASE_URL` | `https://api.repull.dev` | Override for self-hosted / sandbox / local development. |
| `REPULL_MCP_ENABLE_WRITES` | *(unset — read-only)* | Comma-separated list of write scopes to enable, e.g. `reservations:create,messaging:send`. See [Write tools (opt-in)](#write-tools-opt-in). |

## Tools exposed

### Discovery

| Tool | Maps to | What it does |
|---|---|---|
| `repull_list_endpoints` | `GET https://api.repull.dev/openapi.json` | Concise summary of every Repull REST endpoint (method, path, tag, summary), filterable by tag or free-text. Use first when the user asks "what can Repull do?". |
| `repull_get_docs` | `GET /api/docs[/{slug}]` | Fetch a single docs page by slug, or list available docs. Use for "how do I X?" questions or when an error includes a `docs_url`. |

### Introspection

| Tool | Maps to | What it does |
|---|---|---|
| `repull_whoami` | `GET /v1/billing` + `GET /v1/connect` | Workspace snapshot — plan, usage, and connected channels — in a single call. **Always call this first** when starting a session. |
| `repull_health_check` | `GET /v1/health` | Connectivity sanity check. |

### Reads

| Tool | Maps to | What it does |
|---|---|---|
| `repull_list_reservations` | `GET /v1/reservations` | Cursor-paginated reservation list. Filters: `status`, `platform`, `listing_id`, `check_in_after`, `check_in_before`. |
| `repull_get_reservation` | `GET /v1/reservations/{id}` | Full reservation detail (guest, dates, pricing, payment, platform fields). |
| `repull_quote_reservation` | `POST /v1/reservations/quote` | Price a stay and check availability in the PMS that manages the listing, without booking. `available: false` is an answer — read `restrictions`. |
| `repull_list_properties` | `GET /v1/properties` | Cursor-paginated list of underlying PMS properties; filterable by `provider`. |
| `repull_get_property` | `GET /v1/properties/{id}` | Full property detail (address, amenities, photos, capacity). |
| `repull_list_listings` | `GET /v1/listings` | Cursor-paginated list of native Repull listings (the canonical objects you publish to channels). Accepts `include` (`content`, `details`, `thumbnail`). |
| `repull_list_airbnb_listings` | `GET /v1/channels/airbnb/listings` | Airbnb's view of listings on the connected Airbnb account. Accepts `include` (`amenities`, `thumbnail`) and `account_id` to scope to one connected Airbnb account. |
| `repull_get_airbnb_listing` | `GET /v1/channels/airbnb/listings/{id}` | One Airbnb listing with its connection rows, including `syncCategory` — whether Repull manages content, only rates and availability, or nothing. |
| `repull_get_airbnb_booking_settings` | `GET /v1/channels/airbnb/listings/{id}/booking-settings` | Instant Book, check-in/check-out windows, advance notice, and the cancellation policy. |
| `repull_get_airbnb_listing_details` | `GET /v1/channels/airbnb/listings/{id}/details` | Property type, room type, capacity, quiet hours, check-in method, and `lockedFields`. |
| `repull_list_airbnb_listing_photos` | `GET /v1/channels/airbnb/listings/{id}/photos` | The photo tour in display order. |
| `repull_list_airbnb_listing_rooms` | `GET /v1/channels/airbnb/listings/{id}/rooms` | Rooms and their sleeping arrangements. |
| `repull_list_airbnb_listing_amenities` | `GET /v1/channels/airbnb/listings/{id}/amenities` | Amenities claimed on Airbnb, including accessibility amenities. |
| `repull_list_airbnb_listing_descriptions` | `GET /v1/channels/airbnb/listings/{id}/descriptions` | Listing copy, per locale. |
| `repull_list_airbnb_listing_permits` | `GET /v1/channels/airbnb/listings/{id}/permits` | Regulatory permit/licence questions and the answers on file. |
| `repull_list_airbnb_listing_safety_disclosures` | `GET /v1/channels/airbnb/listings/{id}/safety-disclosures` | Declared guest-safety disclosures (cameras, noise monitors, hazards). |
| `repull_list_vrbo_listings` | `GET /v1/channels/vrbo/listings` | Vrbo units linked to the workspace's listings — the Repull listing id the Vrbo tools take, next to its Vrbo listing number. |
| `repull_get_vrbo_listing` | `GET /v1/channels/vrbo/listings/{id}` | The listing's Vrbo units from Repull's data (no Vrbo call); `include: 'content'` adds the stored sections. |
| `repull_get_vrbo_listing_content` | `GET /v1/channels/vrbo/listings/{id}/content` | Several Vrbo sections in one call; `sections` is required. `all` is ~45 Vrbo calls (~2.5 min) — prefer the one-section tools. |
| `repull_list_vrbo_listing_descriptions` | `GET /v1/channels/vrbo/listings/{id}/descriptions` | Headline and description in the listing's own language and every hand-written translation. |
| `repull_get_vrbo_listing_details` | `GET /v1/channels/vrbo/listings/{id}/details` | Property type, internal name, interior size, seniors-only and long-term-renter flags. |
| `repull_list_vrbo_listing_photos` | `GET /v1/channels/vrbo/listings/{id}/photos` | Photos in order, plus any Vrbo rejected and why. |
| `repull_list_vrbo_listing_amenities` | `GET /v1/channels/vrbo/listings/{id}/amenities` | Vrbo's 19 amenity groups; narrow with `groups` (1 Vrbo call per group). |
| `repull_list_vrbo_listing_rooms` | `GET /v1/channels/vrbo/listings/{id}/rooms` | Bedrooms, bathrooms and other spaces with their beds and room amenities. |
| `repull_get_vrbo_listing_house_rules` | `GET /v1/channels/vrbo/listings/{id}/house-rules` | Check-in/out, guests, children, pets, smoking, events, custom rules, rental agreement. |
| `repull_get_vrbo_listing_booking_settings` | `GET /v1/channels/vrbo/listings/{id}/booking-settings` | Instant book or quote-and-hold, minimum nights, notice, booking window, maximum stay. |
| `repull_get_vrbo_listing_cancellation` | `GET /v1/channels/vrbo/listings/{id}/cancellation` | Cancellation policy, seasonal overrides, and the policies Vrbo offers. |
| `repull_get_vrbo_listing_fees` | `GET /v1/channels/vrbo/listings/{id}/fees` | Cleaning, pet, extra-guest and custom fees. |
| `repull_get_vrbo_listing_rates` | `GET /v1/channels/vrbo/listings/{id}/rates` | Nightly rate, weekly/monthly discount and minimum stay per night over `start`–`end` (default 14 nights). |
| `repull_list_vrbo_listing_permits` | `GET /v1/channels/vrbo/listings/{id}/permits` | Local registration / licence fields and their status. |
| `repull_list_vrbo_listing_safety_disclosures` | `GET /v1/channels/vrbo/listings/{id}/safety-disclosures` | Smoke and CO detectors, fire extinguisher, emergency contacts and the other safety fields. |
| `repull_get_vrbo_reservation` | `GET /v1/channels/vrbo/reservations/{code}` | A Vrbo booking by its confirmation code (HA-…) as Vrbo shows it, or Vrbo's choices for cancel / change / decline. |
| `repull_list_tiket_properties` | `GET /v1/channels/tiket/properties` | tiket.com properties with room types, rate plans and the listing each room is mapped to — the Hotel ID and room type codes the tiket tools take. |
| `repull_get_tiket_availability` | `GET /v1/channels/tiket/availability` | Rates, rooms to sell and restrictions per night, room type and rate plan, read live from tiket.com. |
| `repull_get_tiket_listing_pricing` | `GET /v1/channels/tiket/listings/{id}/pricing` | The same read for one Repull listing's tiket.com room. |
| `repull_list_booking_rooms` | `GET /v1/channels/booking/properties/{id}/rooms` | A listing's Booking.com rooms and rate plans, with the `roomId` / `rateId` the Booking.com tools take. |
| `repull_get_booking_room` | `GET /v1/channels/booking/properties/{id}/rooms/{roomId}` | A Booking.com room's max guests, adults, children and infants and its bathrooms, live from Booking.com. |
| `repull_list_listing_rate_plans` | `GET /v1/listings/{id}/rate-plans` | A listing's Booking.com and Expedia rate plans — meal plan, cancellation policy, pricing type, rooms, `isCalendarPlan`. |
| `repull_list_tiket_reservations` | `GET /v1/channels/tiket/reservations` | Bookings as tiket.com sent them, one row per room, with the Repull reservation each became. No card details. |
| `repull_list_guests` | `GET /v1/guests` | Cursor-paginated list of guest profiles. |
| `repull_get_guest` | `GET /v1/guests/{id}` | Single guest profile (contacts, flags, history). |
| `repull_list_conversations` | `GET /v1/conversations` | Cursor-paginated list of guest message threads across every channel. |
| `repull_list_conversation_messages` | `GET /v1/conversations/{id}/messages` | Messages inside a single thread (oldest-first, cursor-paginated). |
| `repull_list_inquiries` | `GET /v1/inquiries` | Airbnb inquiries with dates, guests, expected payout and `respondBy`. `status` defaults to `open`; `all` for every state. |
| `repull_get_conversation_special_offer` | `GET /v1/conversations/{id}/special-offers/{offerId}` | One special offer sent on a conversation. |

### Connect (always-on writes)

These kick off OAuth flows or provision sessions — they don't touch a reservation, guest, or message, so they've always been registered regardless of `REPULL_MCP_ENABLE_WRITES`.

| Tool | Maps to | What it does |
|---|---|---|
| `repull_list_connections` | `GET /v1/connect` | Active PMS/OTA connections with status. |
| `repull_list_connect_providers` | `GET /v1/connect/providers` | Registry of every channel the user *can* connect — display name, features, required credentials. |
| `repull_create_connect_session` | `POST /v1/connect/{provider}` | Start a Connect flow for one provider. Airbnb returns a hosted `oauthUrl`. PMS providers accept API-key credentials in the body; `track` takes `domain` + `apiKey` + `apiSecret` and is sent to `POST /v1/connect/track/credentials`. Accepts `idempotency_key`. |
| `repull_create_connect_picker_session` | `POST /v1/connect` | Start a multi-channel picker session. Returns a hosted URL with a UI listing every connectable channel. Accepts `idempotency_key`. |

### Reservations / guests / messaging (opt-in writes)

None of these register unless their scope is listed in `REPULL_MCP_ENABLE_WRITES` — see [Write tools (opt-in)](#write-tools-opt-in) below.

| Tool | Scope | Maps to | What it does |
|---|---|---|---|
| `repull_create_reservation` | `reservations:create` | `POST /v1/reservations` | Book a direct/website/owner reservation on one of the workspace's own listings. On a PMS listing it is written to the PMS (`adults`, `children`, `totalPrice`, `notes`, `unitId`, `status: tentative`, `sendConfirmationEmail`; read the `pms` block back); otherwise priced by the pricing engine. Accepts `idempotency_key`. |
| `repull_update_reservation` | `reservations:update` | `PATCH /v1/reservations/{id}` | Change dates, times, guest count, or move a reservation to another property. Accepts `idempotency_key`. |
| `repull_create_guest` | `guests:create` | `POST /v1/guests` | Create a guest profile, or match an existing one by email/phone/name. `provider` also creates it in a connected PMS (Guesty). Accepts `idempotency_key`. |
| `repull_update_guest` | `guests:update` | `PATCH /v1/guests/{id}` | Change a guest's name, email, phone or language. A guest linked to a connected PMS is changed there first; Hostaway answers `422 pms_write_unsupported`. Accepts `idempotency_key`. |
| `repull_send_conversation_message` | `messaging:send` | `POST /v1/conversations/{id}/messages` | Send a message (and/or up to 5 `attachments` by public https URL) to the guest on an existing thread — reaches a real person. Accepts `idempotency_key`. |
| `repull_preapprove_conversation` | `inquiries:preapprove` * | `POST /v1/conversations/{id}/pre-approval` | Pre-approve an Airbnb inquiry so the guest can book. Accepts `idempotency_key`. |
| `repull_send_special_offer` | `offers:send` * | `POST /v1/conversations/{id}/special-offers` | Send a special offer — your own dates and whole-stay total. Accepts `idempotency_key`. |
| `repull_withdraw_special_offer` | `offers:withdraw` * | `DELETE /v1/conversations/{id}/special-offers/{offerId}` | Withdraw an offer the guest has not booked. |
| `repull_accept_reservation_request` | `reservations:accept` * | `POST /v1/reservations/{id}/accept` | Accept a pending Airbnb booking request. Accepts `idempotency_key`. |
| `repull_decline_reservation_request` | `reservations:decline` * | `POST /v1/reservations/{id}/decline` | Decline a pending Airbnb booking request with a reason and a message to the guest. Accepts `idempotency_key`. |
| `repull_rename_booking_property` | `booking-properties:rename` * | `PATCH /v1/channels/booking/properties/{id}` | Change the property name guests see on Booking.com. Accepts `idempotency_key`. |
| `repull_update_booking_room` | `booking-rooms:update` * | `PATCH /v1/channels/booking/properties/{id}/rooms/{roomId}` | Change a Booking.com room's name, occupancy (max guests, adults, children) and bathrooms. Accepts `idempotency_key`. |
| `repull_update_listing_rate_plan` | `rate-plans:update` * | `PATCH /v1/listings/{id}/rate-plans/{ratePlanId}` | Change a rate plan's name, meal plan, cancellation policy, active state or Booking.com pricing type (a pricing-type change removes its prices on Booking.com and needs `confirm: true`). Accepts `idempotency_key`. |

\* **Explicit-only.** `*` / `all` does not enable these — they decide whether a booking happens and at what price, or change what guests see and who can book on Booking.com, so each must be named in `REPULL_MCP_ENABLE_WRITES`.

#### Not exposed on purpose

The API also lets you *write* Airbnb listing content — booking settings and the
cancellation policy, property details, photos, rooms, amenities, descriptions,
permits, safety disclosures — plus refresh a listing from Airbnb and cancel a
reservation alteration. None of those are MCP tools.

They change what guests see, what a stay costs, and whether a booking stands,
and an operator who sets `REPULL_MCP_ENABLE_WRITES=all` to get message-sending
would inherit every one of them silently. The reads are all here; use the REST
API or an SDK for the writes.

### Studio

Drive Repull Studio (no-code project / generate / deploy) end-to-end from the agent. Tools target the dominator API at `REPULL_API_URL` and use the standard `REPULL_API_KEY` for auth.

| Tool | Maps to | What it does |
|---|---|---|
| `studio_list_projects` | `GET /api/studio/projects` | List Studio projects with optional `q` search and offset pagination. |
| `studio_create_project` | `POST /api/studio/projects` | Create a new project; pass `prompt` to seed it with a Repull AI generation pass. |
| `studio_get_project` | `GET /api/studio/projects/{id}` | Fetch one project with status, deployment info, and metadata. |
| `studio_list_files` | `GET /api/studio/projects/{id}/files` | List every file in the project — paths, sizes, last-modified. |
| `studio_generate` | `POST /api/studio/generate` | Run a Repull AI generation pass on a project using `prompt`. |
| `studio_deploy` | `POST /api/studio/deployments` | Deploy the current project state to the Repull deploy fleet. |

**Total: 24 tools read-only (default install). 28 tools with every write scope enabled** (`REPULL_MCP_ENABLE_WRITES=*`).

## Sample agent prompts that work well

These are the kinds of asks this server is tuned for:

1. **"What's connected to my Repull account, and what can I do?"** → agent calls `repull_whoami` then `repull_list_endpoints`, narrates back the plan + channels + capability list.
2. **"Show me upcoming reservations for listing 4118 on Airbnb."** → agent calls `repull_list_reservations` with `listing_id=4118&platform=airbnb&check_in_after=<today>` and pages through with `cursor` until the user stops asking for more.
3. **"Connect this account to Hostaway — here's the API key: hk_..."** → agent calls `repull_list_connect_providers` to confirm Hostaway is supported, then `repull_create_connect_session` with `provider=hostaway`, `apiKey=hk_...`, and a fresh `idempotency_key`.
4. **"Find the most recent guest message thread for reservation 216039."** → agent calls `repull_get_reservation`, pulls the guest ID, then `repull_list_conversations` and `repull_list_conversation_messages` to read the thread.
5. **"What does the error `invalid_param` mean and how do I fix it?"** → agent calls `repull_get_docs` with `slug=errors/invalid-param` (or `search=invalid_param`) and quotes the doc back to the user.

## What to do when you get error X

Every tool returns the API's full error envelope verbatim — `code`, `message`, `fix`, `docs_url`, `field`, and `request_id`. Read them. They tell the agent exactly what to do. Common ones:

| `error.code` | HTTP | What it means | What the agent should do |
|---|---|---|---|
| `unauthorized` | 401 | Missing or invalid `REPULL_API_KEY`. | Tell the user to recheck the key in their MCP client config. Do **not** retry. |
| `forbidden` | 403 | Key is valid but doesn't have access to this endpoint or resource. | Run `repull_whoami` and report the plan + entitlements. Surface the `fix` field if present. |
| `not_found` | 404 | The ID doesn't exist on this workspace. | Don't guess another ID — ask the user to confirm the ID, or call the list tool to find candidates. |
| `invalid_param` | 422 | A parameter value is wrong (`field` tells you which one). | Re-read the tool schema, fix the parameter, retry. The `example` field often contains a correct value. |
| `rate_limited` | 429 | Too many requests in a short window. | Back off and retry in 30s+. Don't loop. |
| `provider_unavailable` | 503 | A downstream PMS/OTA is down (e.g. Airbnb). | Tell the user the channel is having issues — don't retry immediately. Try `repull_health_check` to see if it's transient. |
| `doc_not_found` | 404 | A `repull_get_docs(slug=...)` call missed. | Call `repull_get_docs` without a slug to list available docs and find the right one. |

For anything unexpected, the `request_id` field is what support will ask for. Email **hello@repull.dev** with the `request_id` and a one-line description — but try the `docs_url` first; nine times out of ten it has the answer.

### Write tools (opt-in)

The Repull API supports a full set of mutations — modify reservations, cancel, push pricing, send guest messages, manage webhooks, etc. We're adding mutating tools to this server one at a time, and every one of them ships **off by default**. An LLM that decides to "tidy up" a reservation calendar on its own is still not a good story — that's exactly why this stays opt-in instead of graduating to always-on once a tool exists.

Thirteen write tools exist today (table above): `repull_create_reservation`, `repull_update_reservation`, `repull_create_guest`, `repull_update_guest`, `repull_send_conversation_message`, plus the explicit-only inquiry/booking-request tools `repull_preapprove_conversation`, `repull_send_special_offer`, `repull_withdraw_special_offer`, `repull_accept_reservation_request`, `repull_decline_reservation_request` and the explicit-only Booking.com tools `repull_rename_booking_property`, `repull_update_booking_room`, `repull_update_listing_rate_plan`. None of them register — they won't even appear in `tools/list` — unless you turn them on.

Set `REPULL_MCP_ENABLE_WRITES` to a comma-separated list of `domain:action` scopes:

```bash
REPULL_MCP_ENABLE_WRITES=reservations:create,messaging:send
```

Valid scopes: `reservations:create`, `reservations:update`, `guests:create`, `guests:update`, `messaging:send`, and the explicit-only `inquiries:preapprove`, `offers:send`, `offers:withdraw`, `reservations:accept`, `reservations:decline`, `booking-properties:rename`, `booking-rooms:update`, `rate-plans:update`. Whitespace and case don't matter (`Reservations:Create` works). `*` or `all` turns on every write scope **except** the explicit-only ones — those answer inquiries and booking requests, so an existing `*` config never picks them up silently; name them alongside the wildcard (`all,reservations:accept`) if you want them. Prefer naming scopes explicitly in anything long-lived. An unrecognised scope is never silently accepted: it's logged as a warning to stderr (naming the scope and the valid list) and enables nothing.

The server logs what it did at startup — check stderr:

```
[@repull/mcp] REPULL_MCP_ENABLE_WRITES not set — server is read-only (38 tools). Set it to a comma-separated list of reservations:create, reservations:update, guests:create, guests:update, messaging:send, inquiries:preapprove, offers:send, offers:withdraw, reservations:accept, reservations:decline, booking-properties:rename, booking-rooms:update, rate-plans:update to enable mutating tools.
[@repull/mcp] connected (base=https://api.repull.dev). 38 tools registered.
```

or, with scopes enabled:

```
[@repull/mcp] write scopes enabled: messaging:send, reservations:create (2 of 13 write tool(s) registered).
[@repull/mcp] connected (base=https://api.repull.dev). 40 tools registered.
```

If your use case needs the rest of the Repull mutation surface today (cancel, pricing, webhooks, etc.), use the [Repull SDK](https://repull.dev/docs) directly — it covers every endpoint.

## Local development

```bash
git clone https://github.com/ivannikolovbg/repull-mcp.git
cd repull-mcp
npm install
npm run build
REPULL_API_KEY=sk_test_... node dist/index.js
```

The server logs to **stderr** (stdout is reserved for the MCP JSON-RPC channel — never write to it from a server). To inspect what an MCP client sees, run the server under [`@modelcontextprotocol/inspector`](https://github.com/modelcontextprotocol/inspector):

```bash
npx @modelcontextprotocol/inspector node dist/index.js
```

A JSON-RPC smoke test that lists every tool:

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  | REPULL_API_KEY=sk_test_anything node dist/index.js
```

## Registry submission copy

This repo is published as `@repull/mcp` on npm and ships a `server.json` for the [official MCP Registry](https://registry.modelcontextprotocol.io) under the namespace `io.github.ivannikolovbg/repull-mcp`. Copy/paste suggestion for awesome-mcp-servers PRs:

> **[Repull](https://github.com/ivannikolovbg/repull-mcp)** — Agent-friendly read access to vacation-rental reservations, properties, listings, guests, and conversations via the [Repull](https://repull.dev) API. One API key covers Airbnb, Booking.com, Vrbo and more channels, plus 14 PMS platforms. Includes built-in OpenAPI + docs discovery, `whoami` introspection, cursor pagination, idempotency keys, and verbatim error envelopes.

## License

MIT — see [LICENSE](./LICENSE). The MCP server is a thin wrapper over the public Repull REST API.

## Links

- Sign up: [repull.dev](https://repull.dev)
- Docs: [repull.dev/docs](https://repull.dev/docs)
- API / OpenAPI: [api.repull.dev/openapi.json](https://api.repull.dev/openapi.json)
- Issues: [github.com/ivannikolovbg/repull-mcp/issues](https://github.com/ivannikolovbg/repull-mcp/issues)
- MCP spec: [modelcontextprotocol.io](https://modelcontextprotocol.io)
- Support: [hello@repull.dev](mailto:hello@repull.dev) (please try the docs first!)
