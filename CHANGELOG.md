# Changelog

All notable changes to `@repull/mcp` are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project
adheres to [Semantic Versioning](https://semver.org/).

## 0.2.25 — 2026-12-29

Bundled spec refreshed with everything the API gained since 0.2.24. No tool changes; existing tools keep working.

Highlights from Dec 28-29:

- Seasonal rule groups: save a set of seasonal pricing rules once and reuse it across listings (`/v1/pricing/seasonal-rule-groups`), and apply or remove them on a listing (`PUT /v1/listings/{id}/pricing`).
- `PUT /v1/availability/{propertyId}` accepts an `operations[]` list (several changes in one request) and channel-scoped changes.
- Booking.com: claim several hotels in one `POST /v1/connect/booking/verify` request; refresh a listing from Booking.com (`POST /v1/listings/{id}/pull/booking`).
- Expedia: turn Rate Auto-Renewal off or on (`PUT`/`PATCH /v1/channels/expedia/listings/{id}/connectivity`), promotions, and Expedia versions of the invalid-card and guest-misconduct reports.
- `airbnbStanding` on listings and Airbnb connections, guest `reputation` on reservations and inquiries, `roomAccessibilityFeatures` on Airbnb rooms, and host payout before and after on Airbnb alterations.
- Type changes: `Transaction.reservationId`/`listingId` and `promotionId` are strings.

Also since 0.2.24: Airbnb Seamless Entry and listing optimization, Booking.com listing details, photos, rooms and quality, listing settings and quality, reservation virtual cards, channel login health and transaction refresh.

## 0.2.24 — 2026-12-19

Bundled spec refreshed with the unified availability and rates API: `GET /v1/availability` (one call across listings, with `listing_ids`, `source=channel`, `room_level`, `include`, `hotel_id`, `channel`), `GET /v1/availability/{propertyId}/jobs/{jobId}`, `GET`/`PUT /v1/listings/{id}/base-rates`, the rate-plan write on `PUT /v1/availability/{id}` (`ratePlanId`, `occupancyPrices`, arrival/advance restrictions, `closed`, `verify`, `currency`, `channels: ["vrbo"]`), `items[]` on `PATCH /v1/availability/batch` and `occupancyRules` on `PATCH /v1/listings/{id}/rate-plans/{ratePlanId}`. The unified availability read gains `storedWindow`, `dataFreshness` and `fullStayRequired`. Reviews carry `replyStatus`/`replyStatusAt`.

Newly deprecated on the API (they keep working; see https://repull.dev/docs/channel-endpoints-migration): `GET`/`PUT /v1/channels/booking/availability`, `GET /v1/channels/airbnb/reservations`, `GET /v1/channels/airbnb/listings/{id}/availability`, `GET`/`PUT /v1/channels/vrbo/listings/{id}/availability` and `GET`/`PUT /v1/channels/vrbo/listings/{id}/rates`. `repull_get_vrbo_listing_rates` still reads the deprecated Vrbo rates endpoint, which keeps working. No tool changes.

## 0.2.23 — 2026-12-18

Bundled spec refreshed with the Booking.com setup endpoints: rename a property, a room's occupancy and bathrooms, a rate plan's pricing type, the new `create-property` fields and listing content `occupancy.maxAdults`/`maxChildren`/`bathroomDetails` and `policies.booking.advanceBooking`.

New tools. Reads, always on: `repull_list_booking_rooms` (`GET /v1/channels/booking/properties/{id}/rooms`), `repull_get_booking_room` (`GET …/rooms/{roomId}` — occupancy and bathrooms, live from Booking.com), `repull_list_listing_rate_plans` (`GET /v1/listings/{id}/rate-plans`). Writes, explicit-only scopes (`*`/`all` does not enable them): `repull_rename_booking_property` (`booking-properties:rename`, `PATCH /v1/channels/booking/properties/{id}`), `repull_update_booking_room` (`booking-rooms:update`, `PATCH …/rooms/{roomId}` — name, occupancy, bathrooms), `repull_update_listing_rate_plan` (`rate-plans:update`, `PATCH /v1/listings/{id}/rate-plans/{ratePlanId}` — name, meal plan, cancellation policy, active, pricing type with `confirm`).

## 0.2.22 — 2026-12-18

Bundled spec refreshed. Booking.com host profile: read and set the host profile, photo, host messages and languages spoken, on one property or all — `GET`/`PUT /v1/channels/booking/properties/{id}/host-profile`, `PUT`/`DELETE …/host-profile/photo`, `PUT /v1/channels/booking/host-profile`. No tool changes.

## 0.2.21 — 2026-12-16

Bundled spec refreshed. Webhooks: `workspaceScope` (`all` | `attached`) — send events only to attached workspaces, e.g. to keep staging and production apart. An attached endpoint with no workspaces receives nothing. Also includes the Airbnb checkout-guide update and house-rules request fields. No tool changes.

## 0.2.20 — 2026-12-16

Bundled spec refreshed with Booking.com rooms: rename a room (`PATCH /v1/channels/booking/properties/{id}/rooms/{roomId}`) and list the names it can take (`GET …/rooms/{roomId}/names`), without touching prices or availability. No tool changes.

## 0.2.19 — 2026-12-16

Bundled spec refreshed: `active` on `GET /v1/workspaces` no longer declares a schema default, so clients send it only when set (an `externalRef` lookup then also finds a deactivated workspace). No tool changes.

## 0.2.18 — 2026-12-15

Bundled spec refreshed with `policyCode` on each rate plan of `GET /v1/channels/booking/properties/{id}/rooms` (Booking.com's own cancellation policy code; `policy` is named from it with the same names as `GET /v1/listings/{id}/rate-plans`). No tool changes.

## 0.2.17 — 2026-12-15

- Rate plans (Booking.com and Expedia): `GET/POST /v1/listings/{id}/rate-plans`, `GET /v1/listings/{id}/rate-plans/catalog`, `GET/PATCH/DELETE /v1/listings/{id}/rate-plans/{ratePlanId}`. Covers standalone and derived plans (`adjustPercent` against a parent), meal plans, cancellation policies, linked listings, deactivate and reactivate. New schemas: `RatePlan`, `RatePlanCreateRequest`, `RatePlanUpdateRequest`, `RatePlanListResponse`, `RatePlanResponse`, `RatePlanCatalogResponse`.
- Length-of-stay pricing: `GET/PUT /v1/listings/{id}/pricing/length-of-stay` (discount tiers for Airbnb, Booking.com and Vrbo) and `PUT /v1/listings/{id}/pricing/length-of-stay/prices` (beta).
- `GET /v1/listings/{id}`: `capabilities.ratePlans` and `capabilities.pricing.lengthOfStay`.
- Regenerated from the live spec.

## 0.2.16 — 2026-12-15

Bundled spec refreshed with `workspaceIds` on webhook create/update and `WebhookSubscription` (limit an endpoint to chosen workspaces, e.g. staging and production sub-workspaces). No tool changes.

## 0.2.15 — 2026-12-15

Bundled spec refreshed with Airbnb promotion blackout dates (`blackoutDates` on promotion update and bulk `update`), the `status` filter on the promotions list, `Promotion.blackoutDates` / `blackoutQuota`, and per-reservation promotion lines. No tool changes.

## 0.2.14 — 2026-11-24

tiket.com (read-only, like the Airbnb and Vrbo tools): `repull_list_tiket_properties` (properties, room types, rate plans and mapped listings), `repull_get_tiket_availability` and `repull_get_tiket_listing_pricing` (rates, rooms to sell and restrictions, read live from tiket.com), `repull_list_tiket_reservations` (bookings as tiket.com sent them; card details are never returned). `repull_list_reservations` documents `platform: 'tiket'`; `repull_create_connect_picker_session` documents `allowedProviders: ['tiket']`. Bundled spec refreshed with the tiket.com operations.

## 0.2.13 — 2026-11-21

`repull_get_vrbo_reservation`: a Vrbo booking by its confirmation code as Vrbo shows it, or Vrbo's choices for cancel / change / decline (read-only).

## [Unreleased]

## [0.2.12] — 2026-11-21

### Changed

- Vrbo read tools use the Airbnb tools' names: `repull_list_vrbo_listing_descriptions` (every language), `repull_get_vrbo_listing_details` and `repull_list_vrbo_listing_permits` replace `repull_get_vrbo_listing_description`, `…_property` and `…_registration`. Vrbo reads answer from Repull's copy (`dataFreshness`).

### Added

- `repull_get_vrbo_listing` (the listing's Vrbo units; `include: 'content'` adds the stored sections) and `repull_list_vrbo_listing_safety_disclosures`.

## [0.2.11] - 2026-11-21

### Added

- Vrbo listing-content reads, matching the Airbnb content tools. All are READ
  ONLY: the API's Vrbo writes (PUT on every section, video add/delete, the push
  onto an existing Vrbo listing) are not exposed. Each tool takes the Repull
  listing id (not the Vrbo listing number) and an optional `vrboListingNumber`
  for a listing linked to more than one Vrbo unit. Every read goes live to Vrbo
  (no cache, ~3 s between Vrbo calls per account), and each description says
  what the call costs.
  - `repull_list_vrbo_listings` — `GET /v1/channels/vrbo/listings`.
  - `repull_get_vrbo_listing_content` — `GET /v1/channels/vrbo/listings/{id}/content`
    with a required `sections` (`all` is ~45 Vrbo calls, ~2.5 minutes).
  - `repull_get_vrbo_listing_description`, `..._property`, `..._house_rules`,
    `..._booking_settings`, `..._cancellation`, `..._fees`, `..._registration`;
    `repull_list_vrbo_listing_photos`, `..._rooms`, `..._amenities` (`groups`);
    `repull_get_vrbo_listing_rates` (`start`/`end`, per-night rate, weekly and
    monthly discount, minimum stay).
- Bundled spec snapshot: the 22 new `/v1/channels/vrbo/listings/{id}/…` paths,
  taken from the Repull API branch `feat/vrbo-content-api` (33b630f) because
  they are not live yet. Run `scripts/refresh-spec.sh` once they are, before
  release.

## [0.2.10] - 2026-10-15

### Changed

- `repull_get_docs` now reads Repull's own docs from repull.dev (`llms.txt` +
  `llms-full.txt`). The slug is the page's path under `https://repull.dev/docs/`
  (e.g. `errors`, `channels/vrbo`); a read returns the page URL and the matching
  sections of the full docs. Listing returns every doc page, filterable by
  section (`channels`, `pms`, `general`, …) or search text.

## [0.2.9] - 2026-10-03

### Added

- `repull_update_guest` (write scope `guests:update`, off by default) —
  `PATCH /v1/guests/{id}`: change a guest's `firstName`, `lastName`, `email`,
  `phone` or `language`. A guest linked to a connected PMS (Guesty) is changed
  there first and `pms` on the response names it; Hostaway, which has no guest
  API, answers `422 pms_write_unsupported`. An empty change is refused before
  any request is made. Accepts `idempotency_key`.
- `repull_create_guest` accepts `provider` to also create the guest in a
  connected PMS; its id there comes back as `pms.externalId`.

### Changed

- `repull_send_conversation_message`: `channel` is a free string. On a
  conversation a connected PMS relays, it may be the PMS's own module name
  (Guesty `airbnb2`, `platform`, `email`, `sms`, `whatsapp`, `note`; Hostaway
  `channel`, `email`, `sms`, `whatsapp`). Guesty and Hostaway refuse
  attachments with `422 pms_write_unsupported`.
- Bundled spec snapshot refreshed from `https://api.repull.dev/openapi.json`
  (`PATCH /v1/guests/{id}`, `capabilities.pms`, PMS review replies and
  request/pre-approval routing).

## [0.2.8] - 2026-10-03

### Added

- `repull_create_connect_session` accepts `provider: "track"` (TRACK Hospitality
  Software). Pass `domain`, `apiKey` and `apiSecret`, plus the optional Track
  fields `keyType` (`server` / `channel`), `authMode` (`hmac` / `basic`),
  `hmacRealm`, `secretIsBase64`, `paymentTypeId`, `moveReasonId`. The call goes
  to `POST /v1/connect/track/credentials`, which validates the key against
  Track, stores the connection and queues the first sync. Missing `domain` /
  `apiKey` / `apiSecret` is refused before any request is made.

### Changed

- Bundled spec snapshot refreshed from `https://api.repull.dev/openapi.json`
  (`POST /v1/connect/track/credentials`, `POST /v1/connect/booking-extranet-login/recheck`,
  `GET /v1/connect/resume`).

## [0.2.7] - 2026-10-02

### Added

- `repull_quote_reservation` (read, always on) — `POST /v1/reservations/quote`:
  prices a stay and checks availability in the PMS that manages the listing,
  without booking anything. `available: false` is an answer; the PMS's reasons
  are in `restrictions`.
- `repull_create_reservation` (still behind `reservations:create`) takes the PMS
  booking fields `adults`, `children`, `totalPrice`, `notes`, `unitId`,
  `sendConfirmationEmail`, and `status` is now `confirmed` | `tentative`. The
  response carries a `pms` block saying what the PMS did.

### Changed

- Bundled spec snapshot refreshed from `https://api.repull.dev/openapi.json`:
  `capabilities.reservations` on listings and connections, connection
  `action` / `fixUrl`, Smoobu `apiSecret`, new error codes
  (`pms_not_linked`, `pms_write_unsupported`, …). Reservation, listing and
  guest ids on reservation write responses are documented as strings.

## [0.2.6] - 2026-09-22

### Added

- Two read tools, always on:
  - `repull_list_inquiries` — Airbnb inquiries with dates, guest counts,
    expected payout and the `respondBy` deadline. `status` defaults to `open`;
    `all` for every state.
  - `repull_get_conversation_special_offer` — one special offer sent on a
    conversation.
- `repull_send_conversation_message` takes `attachments` (1–5 files by public
  `https://` URL). `message` is now optional when attachments are present
  (Booking.com still requires it).
- Five write tools for answering inquiries and booking requests, each behind
  its own scope: `repull_preapprove_conversation` (`inquiries:preapprove`),
  `repull_send_special_offer` (`offers:send`), `repull_withdraw_special_offer`
  (`offers:withdraw`), `repull_accept_reservation_request`
  (`reservations:accept`), `repull_decline_reservation_request`
  (`reservations:decline`).

### Changed

- **These five scopes are explicit-only: `*` / `all` does not enable them.**
  They decide whether a booking happens and at what price, and an operator
  who set `all` to unlock message-sending never agreed to that. Name them in
  `REPULL_MCP_ENABLE_WRITES` (alongside `all` if you like). The four existing
  scopes still come on with the wildcard, as before.
- Refreshed `openapi/v1.json` against the live API (191 → 199 operations,
  nothing removed).
- The startup log's read-only tool count was stale (said 24); it now reports
  the real 35. The server's reported version was also stale (0.2.4) and now
  matches the package.

### Notes

- Airbnb listing-content writes remain unexposed, as in 0.2.5.

## [0.2.5] - 2026-09-18

### Added

- Nine read-only Airbnb listing-content tools, covering the reads the API
  added in this wave:
  - `repull_get_airbnb_listing` — one Airbnb listing with its connection rows,
    including `syncCategory`: whether Repull manages content, only rates and
    availability, or nothing at all. Worth reading before assuming a listing's
    content can be changed.
  - `repull_get_airbnb_booking_settings` — Instant Book, the check-in and
    check-out windows, advance notice, and the cancellation policy including
    any non-refundable option.
  - `repull_get_airbnb_listing_details` — property type, room type, capacity,
    quiet hours, check-in method, and `lockedFields`.
  - `repull_list_airbnb_listing_photos`, `..._rooms`, `..._amenities`,
    `..._descriptions` (per locale), `..._permits` (with `source`),
    `..._safety_disclosures`.

### Changed

- Refreshed `openapi/v1.json` against the live API (175 → 191 operations,
  nothing removed). The 16 new operations are the Airbnb listing-content
  surface (booking settings, details, permits, safety disclosures, photos
  incl. reorder and cover, rooms, amenities, per-locale descriptions), an
  alteration cancel, and a listing refresh from Airbnb.
- `repull_list_airbnb_listings` gains `include` (`amenities`, `thumbnail`) and
  `account_id`, which scopes the read to one connected Airbnb account — with
  it, `dataFreshness.accounts[]` holds exactly that account. Its description
  now says the endpoint reads the local mirror rather than Airbnb, and points
  at `dataFreshness` before trusting a null column.
- `repull_list_listings` gains `include` (`content`, `details`, `thumbnail`).
  `thumbnail` is the only expansion that applies to inactive listings.

### Notes

- **No write tool was added for any of it.** The API also lets you write
  booking settings and the cancellation policy, details, photos and their
  order, rooms, amenities, descriptions, permits and safety disclosures, plus
  refresh a listing from Airbnb and cancel a reservation alteration. Those
  change what guests see, what a stay costs, and whether a booking stands —
  and an operator who set `REPULL_MCP_ENABLE_WRITES=all` to unlock
  message-sending would inherit every one of them silently. The reads are
  here; the writes stay in the REST API and the SDKs.
- New `src/airbnb-content-tools.test.ts` pins both halves: the content reads
  are registered and resolve to real spec paths, and no tool — not even with
  every write scope enabled — reaches a content write route.

## [0.2.4] - 2026-09-15

### Changed

- Refreshed `openapi/v1.json` against the live API (174 → 175 operations):
  new `POST /v1/listings/status` (bulk activate/deactivate); `DELETE
  /v1/connect/{provider}` gains an optional `accountId` query param and a
  typed `{ disconnected, provider, accountId, listingsDeactivated }` response;
  `GET /v1/connect/{provider}` declares `accounts[]`; a new `403
  listing_inactive` error response on 83 operations; Airbnb calendar writes
  gain `busy_subtype`, stricter validation and new errors (`422
  airbnb_rejected`, `403 connection_reauth_required`, `429
  airbnb_rate_limited`); Booking.com webhooks endpoints are deprecated (always
  `403`).
- `repull_list_listings` and `repull_list_properties` gain a `status` filter
  (`active|inactive|archived|all` and `active|inactive|all`). The API now
  returns active rows only by default, so without it an agent could not see
  inactive listings at all. Descriptions explain that inactive listings keep
  syncing but return `403 listing_inactive` until activated.
- `repull_create_connect_session`: `accessType` accepts `messaging`, and its
  description now says passing it locks the host's consent screen to that
  tier — omit it to let the host choose. The old text called `full_access`
  the default, which nudged agents into always sending it.

### Notes

- No tool was added for `POST /v1/listings/status` or account disconnect:
  both change billing/connection state, and a new write scope would be
  auto-enabled for existing `REPULL_MCP_ENABLE_WRITES=*` installs.
- New `src/list-status-filters.test.ts` pins those tool enums to the enums in
  the bundled spec snapshot.

## [0.2.3] - 2026-09-11

### Added

- Four opt-in write tools, gated behind the new `REPULL_MCP_ENABLE_WRITES`
  environment variable (comma-separated `domain:action` scopes, forgiving of
  whitespace/case, `*`/`all` for every scope):
  - `repull_create_reservation` (`reservations:create`) — `POST /v1/reservations`.
  - `repull_update_reservation` (`reservations:update`) — `PATCH /v1/reservations/{id}`.
  - `repull_create_guest` (`guests:create`) — `POST /v1/guests`.
  - `repull_send_conversation_message` (`messaging:send`) — `POST /v1/conversations/{id}/messages`.
  None of these register — or appear in `tools/list` — unless their scope is
  explicitly enabled; the default install stays 100% read-only (24 tools).
  With every scope enabled the server registers 28 tools. Unrecognised scopes
  are rejected with a stderr warning naming the bad scope and the valid list,
  and enable nothing. The server logs which write scopes (if any) are active
  at startup.

### Fixed

- Refreshed `openapi/v1.json` against the live API. 19 schema corrections
  landed upstream since the last snapshot: 10 fields renamed snake_case →
  camelCase (`data_freshness` → `dataFreshness`, `last_synced_at` →
  `lastSyncedAt`, `fix_url` → `fixUrl`, `next_cursor` → `nextCursor`,
  `has_more` → `hasMore`, `monthly_requests` → `monthlyRequests`,
  `daily_ai_requests` → `dailyAiRequests`, `daily_ai` → `dailyAi`,
  `dynamic_pricing_listings` → `dynamicPricingListings`, `resets_at` →
  `resetsAt`); `BookingPropertyListResponse`, `BookingConversationListResponse`,
  and `VrboListingListResponse` changed from `{ data, pagination }` objects to
  bare arrays; 4 id fields and `Property.latitude`/`Property.longitude`
  changed integer/number → string. Path/operation inventory is unchanged
  (124 paths / 174 operations). Updated the hand-written pagination doc
  strings in `src/index.ts` (`next_cursor`/`has_more` → `nextCursor`/`hasMore`)
  to match.

## [0.2.2] - 2026-09-11

### Fixed

- `repull_whoami` called `GET /v1/billing`, which unconditionally returns a
  `501 not_implemented` on the live API — every call surfaced a `billing_error`
  instead of real plan data. Repointed the sub-call to `GET /v1/usage/tier`
  (confirmed live: 200, `{ tier, limits, used, remaining, resetsAt }`) and
  renamed the result field from `billing`/`billing_error` to `plan`/`plan_error`
  to match the actual shape. The tool's description no longer references
  `GET /v1/billing`.

### Changed

- All `/v1/...` REST paths used by tool handlers are now resolved through a
  spec-derived map (`src/openapi-paths.ts`) instead of hardcoded string
  literals scattered across `src/index.ts`. The map is checked against a
  committed snapshot of the live OpenAPI spec (`openapi/v1.json`) both at
  server startup and in a dedicated test — a path removed or renamed on the
  live API now fails loudly instead of the affected tool silently 404ing at
  runtime.

## [0.2.1] - 2026-05-04

### Added

- 6 new Studio tools for driving Repull Studio from MCP clients:
  - `studio_list_projects` — list Studio projects, with optional search and
    offset pagination.
  - `studio_create_project` — create a new project, optionally seeded with
    a Repull AI generation prompt.
  - `studio_get_project` — fetch a single project.
  - `studio_list_files` — list every file in a project.
  - `studio_generate` — run a code-generation pass against an existing
    project using Repull AI.
  - `studio_deploy` — kick off a deploy of the current project state to
    the Repull deploy fleet.
- `REPULL_API_URL` environment variable as the canonical name for the API
  base URL. `REPULL_API_BASE_URL` continues to work for backwards
  compatibility.

## [0.2.0] - 2026-05-02

- Initial public release. 18 tools covering discovery, introspection,
  reads, and Connect session creation.
