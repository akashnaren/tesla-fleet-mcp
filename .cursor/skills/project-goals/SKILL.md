---
name: project-goals
description: What Tesla Fleet MCP is for and what a change must preserve.
---

# Project goals

Ship a portable Tesla Fleet API MCP server that agents can install, inspect, and operate safely.

Preserve:

- Safety tiers, confirm gates, read-only mode, and command denylist
- `TESLA_ALLOWED_VINS` and per-client allowlists
- Official `tesla-http-proxy` signing
- Zero personal data in the public repo

Onboarding path: `init`, `doctor`, `print-config`, then a client snippet. Deep reference lives in `docs/`. README stays short.
