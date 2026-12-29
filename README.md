<div align="center">
  <h1>@cyanheads/faa-traffic-delays-mcp-server</h1>
  <p><b>Track FAA ground stops, delay programs, airport delays, the operations plan, and ATCSCC advisories via MCP. STDIO or Streamable HTTP.</b>
  <div>6 Tools</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.5.0-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/faa-traffic-delays-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/faa-traffic-delays-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/faa-traffic-delays-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/faa-traffic-delays-mcp-server/releases/latest/download/faa-traffic-delays-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22faa-traffic-delays-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Ffaa-traffic-delays-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://faa-traffic-delays.caseyjhand.com/mcp](https://faa-traffic-delays.caseyjhand.com/mcp)

</div>

---

## Overview

Live US air traffic status from the FAA Command Center, the source behind [nasstatus.faa.gov](https://nasstatus.faa.gov). Check airports for ground stops, Ground Delay Programs, delays, and closures; see every active event nationwide; read today's operations plan; and pull the full advisory behind any program, past dates included.

### Tools

| Tool | Description |
|:---|:---|
| `faa_delays_get_airport_status` | Current status of up to 25 distinct US airports per call, with the remainder named: ground stops, delay programs, delays, closures, deicing, runway configuration, and the programs the operations plan names for each |
| `faa_delays_list_active_events` | Every active event across the National Airspace System, Airspace Flow Programs included, sorted by severity with per-type counts |
| `faa_delays_get_operations_plan` | The Command Center's planned programs, times and likelihoods, advisory send time, event window, constraints and runway/equipment reports |
| `faa_delays_get_advisory` | Full text of one ATCSCC advisory by number and UTC date: program rate, scope, comments, and the plan's constraints |
| `faa_delays_list_advisories` | ATCSCC advisories for one UTC date or up to 20 consecutive dates, newest first, including proposed, revised and canceled programs, reroutes, and the operations plan |
| `faa_delays_list_reference` | Decode event types, traffic-management terms, ARTCC codes, the FAA pacing airports, and identifier formats |

### Agent skill

[`skills/faa-traffic-delays-guide`](skills/faa-traffic-delays-guide/SKILL.md) carries the checks an agent runs before answering with these tools: which flights a program holds, a closure's scope and daily schedule, the age of the operations plan, UTC dates, and finding revised, canceled, or past programs in the advisory index. Plugin hosts load it from the repository, the `.mcpb` bundle ships it, and the server serves it over MCP as `skill://faa-traffic-delays-guide/SKILL.md`.

## Capability reference

### `faa_delays_get_airport_status` <sub>tool</sub>

- `airports`: 1–100 codes, each a 3-character FAA identifier (`SEA`) or ICAO code (`KSEA`, `PHNL`), as an array or comma-separated string. An unknown code fails the whole call as `unknown_airport`. Only the first 25 distinct airports are processed (`cap: 25`); `processedCount` and `omittedAirports` give the remainder to pass in the next call
- One row per airport, in request order: `status` (`closed`, `ground_stop`, `ground_delay_program`, `delays`, `restrictions_only`, `no_active_events`), `listedInFeed`, `airportName`, `artcc`, coordinates, and each active event (`groundStop`, `groundDelayProgram` with a per-15-minute `delayProfile`, `arrivalDelay` / `departureDelay`, `closure` and `closureNotam` with their NOTAM text, `deicing`). A full closure in effect sets `closed` even when the FAA files it under `closureNotam`. A restriction limited to named traffic keeps its narrower scope. A closure the NOTAM schedules `DLY HHMM-HHMM` carries `dailyWindowUtc` and `inEffect`; outside its window it does not set `status` to `closed`
- `deicing.startedAt` marks the start, `updatedAt` the last FAA update and `expiresAt` the expiration of the FAA entry. Deicing may continue past that time.
- `runwayConfiguration` (runways and `arrivalRatePerHour`) appears only for airports the feed lists. PHX reports `timezone: "America/Phoenix"` with `reportedTimezone: "US/Mountain"`
- `plannedPrograms`: the operations plan's terminal items naming the airport, with the plan's `advisory`; `[]` when the plan names it nowhere (not an all-clear), absent when the plan could not be read
- For a quiet airport, look for programs that already ended. Call `faa_delays_list_advisories` with the airport as `control_element`, yesterday’s UTC date as `start_date` and today’s as `end_date`.

---

### `faa_delays_list_active_events` <sub>tool</sub>

- Optional `event_types` filter over `ground_stop`, `ground_delay_program`, `airspace_flow_program`, `arrival_delay`, `departure_delay`, `airport_closure`, `closure_notam`, `deicing` (aliases `gs`, `gdp`, `afp`). Rows are sorted by severity, with `reason`, delay figures, times, and an `advisory` reference where the FAA links one; closure rows carry the NOTAM as `closureText`, plus `dailyWindowUtc` and `inEffect` for a daily schedule
- On a `deicing` row, `endTime` is when the FAA entry expires. `updatedAt` is the last update to that entry.
- `totalActive` and `countsByType` cover the whole feed before the filter. `airspace_flow_program` rows carry `afp` detail (constrained area, filters, altitudes, delay profile)
- `enRouteFeed` (`ok`, `unavailable`, `format_changed`) says whether Airspace Flow Programs were read; if they can't be, they are omitted with a `notice` unless they were the only type requested

---

### `faa_delays_get_operations_plan` <sub>tool</sub>

- With no input, returns `terminalPlanned` and `enRoutePlanned`. Each item carries `text` and, when available, `likelihood` (`possible`, `probable`, `expected`), `timeQualifier` (`after`, `until`, `by`, `between`) and `timeUtc`. A wrapped likelihood stays with its program. `AFTER 22/0200` in a December 21 plan gives `after`, `0200` and a `timeDate` of December 22 whether the clock appears in the FAA time field or in the event text. `AFTER 0200` alone leaves the day unknown.
- Terminal items also carry `airports`, the FAA identifiers they name (`SEA/BFI` → `SEA`, `BFI`), absent when they name none, such as a metro area or an ARTCC
- The linked advisory supplies `terminalConstraints`, `enRouteConstraints`, `runwayEquipmentReports` and `airspaceFlowProgramsPlanned` in printed order. Each list is independent. `[]` means the FAA printed `NONE` alone. A missing section is omitted with a notice.
- `sentAt` dates the advisory. `eventTime` is its printed window and `eventStart` the resolved UTC start. The window cannot date an individual item. A missing link or unreadable page leaves the feed results available with a notice. Use `advisory` with `faa_delays_get_advisory` for the full text.
- `announcements` lists current ATCSCC announcements and is omitted with a notice if unreadable.

---

### `faa_delays_get_advisory` <sub>tool</sub>

- `advisory_number` (1–999) and `date` (UTC, `YYYY-MM-DD`; `MM/DD/YYYY` accepted), taken from a `faa_delays_list_advisories` row or an `advisory` reference. Numbers restart at 1 each UTC day; past advisories stay readable
- Returns `title`, `controlElement`, `subject`, `effectiveTime` as printed (`DDHHMM-DDHHMM`) with its `effectiveStart` and `effectiveEnd` in ISO 8601 UTC, `sentAt` in ISO 8601 UTC, and the full `text`. An unknown number returns `found: false` with `guidance` pointing to `faa_delays_list_advisories`
- `effectiveStart` and `effectiveEnd` describe the advisory notice. Read `GROUND STOP PERIOD`, `CUMULATIVE PROGRAM PERIOD` or the applicable `CNX PERIOD` in `text` for the program or cancellation window. The end of a cancellation notice does not establish when the program stopped.
- The fenced text preserves FAA tab stops. The server retries a `No message.` placeholder and caches only a recovered advisory. An unreadable advisory can return `advisory_service_unavailable` or `advisory_contract_changed`.

---

### `faa_delays_list_advisories` <sub>tool</sub>

- Use `date` for one UTC date (default today) or `start_date` and `end_date` together for up to 20 days, inclusive. All accept `YYYY-MM-DD`, `MM/DD/YYYY` or `M/D/YYYY` through tomorrow UTC.
- Narrow by `categories` (`ground_stop`, `ground_delay_program`, `airspace_flow_program`, `ctop`, `route`, `other`, with aliases `gs`, `gdp`, `afp`) and `control_element` (FAA or ICAO airport code, ARTCC, facility pair or `DCC`). As with `event_types`, blanks leave the filter unset and commas alone are invalid.
- `query` matches a literal substring in each control element, subject and details line separately. For reroute cancellations it also checks the first nonblank line of the advisory. `FCAP93` finds an AFP by its control element. The search ignores case and diacritics, collapses whitespace and treats curly quotes and common dash variants like their keyboard equivalents. `appliedQuery` keeps the trimmed original. A query made only of combining marks and spaces is invalid.
- Filters apply before paging across all dates, newest first. Pass `nextOffset` as `offset` with the same filters. `limit` defaults to 50. A search with no matches returns an empty list and a `notice`. Each row carries its own `number` and `date` for `faa_delays_get_advisory`, plus `controlElement`, `subject`, `details` and `sentAt` when available. Identical resends count once. `sentAt` gives the earliest known send and `resentAt` lists distinct later sends in time order. The page signature may match either.
- For a range, `date` is the requested `endDate`. `startDate`, `daysRead` and `daysUnavailable` show the span and index coverage. A day with an empty index counts as read. Check `notice` for missing indexes, skipped rows or unverified cancellations. Under load, cancellation checks yield to index and individual advisory reads. When `partial` is true, `totalCount` counts known matches only. The notice groups gaps by cause. For transient failures, wait the `retryAfter` seconds when supplied or follow the notice's estimate. Restart at offset 0 with the same filters when coverage changes.

---

### `faa_delays_list_reference` <sub>tool</sub>

- `topic`: `event_types`, `terms`, `artccs`, `pacing_airports`, or `identifiers`
- Only `pacing_airports` calls the FAA (live, cached 6 hours); `identifiers` also reports the bundled airport directory's cycle date and airport count

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

FAA-specific:

- Reads the NAS Status feed (`nasstatus.faa.gov/api`) and the ATCSCC advisories database (`www.fly.faa.gov/adv`), keyless; FAA data is in the public domain (17 U.S.C. §105)
- Airport codes are checked against a bundled FAA NASR airport directory, with ICAO codes mapped to FAA identifiers (`KSEA` → `SEA`), so a mistyped code fails instead of reading as a quiet airport
- Feeds are cached for 60 seconds (the pacing-airport list for 6 hours), and requests to each FAA host are paced
- Parsing is tolerant of the undocumented feed: unreadable rows are skipped and counted in a `notice`

Agent-friendly output:

- Typed failure reasons separate an outage (`feed_unavailable`), a slow or throttled FAA (`retry_deadline_exceeded`, `upstream_rate_limited`, `pacer_shed`), and a format change (`feed_contract_changed`, not retryable); recovery hints name the next tool to call
- A secondary list that can't be read (pacing airports, the operations plan on airport status, en-route events, announcements) is omitted with a `notice` instead of failing the call
- `fetchedAt` dates the snapshot, and a `notice` flags delays last updated more than 6 hours ago and daily-scheduled closures outside their window
- FAA-authored text is quoted in `content[]` so it reads as data, and stays verbatim in `structuredContent`

Limitations:

- **Informational, not operational.** No substitute for an official preflight briefing or airline operations data.
- **Undocumented upstream.** `nasstatus.faa.gov/api/*` is the dashboard's private backend and can change without notice; the server fails with `feed_contract_changed` rather than guess.
- **Airport coverage is event-driven.** The feed lists only airports with an active event, so `no_active_events` means no FAA program, not on-time flights. Per-flight EDCTs are not in the feed.
- **The airport directory is a snapshot.** An identifier the FAA assigns after the bundled NASR cycle is rejected as unknown until the next refresh. US airports only.

## Getting started

### Public Hosted Instance

A public instance is available at `https://faa-traffic-delays.caseyjhand.com/mcp` — no installation required. Point any MCP client at it via Streamable HTTP:

```json
{
  "mcpServers": {
    "faa-traffic-delays-mcp-server": {
      "type": "streamable-http",
      "url": "https://faa-traffic-delays.caseyjhand.com/mcp"
    }
  }
}
```

### Self-Hosted / Local

Add the following to your MCP client configuration file.

```json
{
  "mcpServers": {
    "faa-traffic-delays-mcp-server": {
      "type": "stdio",
      "command": "bunx",
      "args": ["@cyanheads/faa-traffic-delays-mcp-server@latest"],
      "env": {
        "MCP_TRANSPORT_TYPE": "stdio",
        "MCP_LOG_LEVEL": "info"
      }
    }
  }
}
```

Or with npx (no Bun required):

```json
{
  "mcpServers": {
    "faa-traffic-delays-mcp-server": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@cyanheads/faa-traffic-delays-mcp-server@latest"],
      "env": {
        "MCP_TRANSPORT_TYPE": "stdio",
        "MCP_LOG_LEVEL": "info"
      }
    }
  }
}
```

Or with Docker:

```json
{
  "mcpServers": {
    "faa-traffic-delays-mcp-server": {
      "type": "stdio",
      "command": "docker",
      "args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "ghcr.io/cyanheads/faa-traffic-delays-mcp-server:latest"]
    }
  }
}
```

For Streamable HTTP, set the transport and start the server:

```sh
MCP_TRANSPORT_TYPE=http MCP_HTTP_PORT=3010 bun run start:http
# Server listens at http://localhost:3010/mcp
```

### Prerequisites

- [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+).
- No API key or account: the FAA feeds are public.

### Installation

1. **Clone the repository:**

```sh
git clone https://github.com/cyanheads/faa-traffic-delays-mcp-server.git
```

2. **Navigate into the directory:**

```sh
cd faa-traffic-delays-mcp-server
```

3. **Install dependencies:**

```sh
bun install
```

4. **Configure environment (optional):**

```sh
cp .env.example .env
# every variable has a default; edit .env only to change transport, logging, or telemetry
```

## Configuration

The server reads no environment variables of its own. The FAA hosts, cache lifetimes, and request pacing are fixed in the services. These framework variables cover transport, authentication, logging, and telemetry.

| Variable | Description | Default |
|:---|:---|:---|
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | HTTP server port. | `3010` |
| `MCP_HTTP_HOST` | HTTP server host. | `127.0.0.1` |
| `MCP_HTTP_ENDPOINT_PATH` | HTTP route path without a query or fragment. A leading slash is added if omitted. | `/mcp` |
| `MCP_PUBLIC_URL` | Public HTTP(S) base URL behind a reverse proxy. Omit credentials, queries, and fragments. | Unset |
| `MCP_SESSION_MODE` | HTTP session mode: `stateless`, `stateful`, or `auto`. | `stateless` |
| `MCP_AUTH_MODE` | Authentication: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_JWT_EXPECTED_AUDIENCE` | Expected `aud` claim in JWT mode. Leaving it unset accepts any audience and warns at startup. | Unset |
| `MCP_JWT_EXPECTED_ISSUER` | Expected `iss` claim in JWT mode. Set it alongside the audience. | Unset |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `warning`, `error`, etc.). | `info` |
| `LOGS_DIR` | Directory for log files (Node.js only). | `<app-root>/logs` |
| `OTEL_ENABLED` | Enable [OpenTelemetry](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `MCP_USAGE_REPORTING` | **Off by default.** Set to `true` to opt in to a summary of tool-call counts, failure types, and latency, sent to the server's author. Reports exclude argument values, results, and error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for the common framework overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Set `MCP_USAGE_REPORTING=true` to opt in. A nonblank `DO_NOT_TRACK` value other than `0`, `false`, `no`, or `off` disables reports, even after opt-in.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown. It includes tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

- **Build and run the production version**:

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:http
  # or
  bun run start:stdio
  ```

- **Run checks and tests**:
  ```sh
  bun run devcheck  # Lints, formats, type-checks, and more
  bun run test      # Runs the test suite
  ```

- **Refresh the airport directory** from the current FAA NASR cycle (needs network access and the system `unzip`):
  ```sh
  bun run refresh:airports
  ```

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/mcp-server/tools` | Tool definitions (`*.tool.ts`), plus shared output schemas, the advisory date input, notice fragments, and Markdown helpers for FAA-authored text. |
| `src/services/nas-status` | NAS Status feed client and tolerant feed parsers. |
| `src/services/advisory` | ATCSCC advisories database client, advisory page and index parsers, and the advisory and index URL builders. |
| `src/services/airport-directory` | Bundled FAA NASR airport directory (name, place, ARTCC, coordinates) and ICAO → FAA crosswalk (generated module). |
| `src/services/upstream` | Shared FAA fetch boundary (pacing, retry, status classification) and the in-process cache. |
| `scripts/refresh-airport-directory.ts` | Regenerates the airport directory module (`bun run refresh:airports`). |
| `tests/` | Unit and integration tests, mirroring the `src/` structure, with synthetic FAA fixtures. |
| `docs/design.md` | Tool surface design, upstream API notes, design decisions, and known limitations. |
| `skills/` | The published agent skill, served over MCP and shipped to plugin hosts and the `.mcpb` bundle. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for logging; FAA feeds are cached in process, not in `ctx.state`
- Register new tools in `allToolDefinitions` in `src/mcp-server/tools/definitions/index.ts`
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

This project is licensed under the Apache 2.0 License. See the [LICENSE](./LICENSE) file for details.
