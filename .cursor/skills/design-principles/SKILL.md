---
name: design-principles
description: Design rules for Tesla Fleet MCP changes. Use when adding tools, CLI flags, docs, or safety gates.
---

# Design principles

- Keep tool names and schemas backward compatible. `vehicle` stays the primary selector; `vin` is an alias.
- Fail closed. Never pick a disallowed car, never guess among several cars, never skip `confirm`.
- Cached reads never wake the car. Location stays on `get_vehicle_location`.
- Keep `tools/list` under 55,000 bytes. Short descriptions. Omit annotation defaults.
- Secrets stay in XDG files or env. Never log tokens, keys, VINs, or personal hostnames.
- Prefer additive tests. Do not weaken or skip existing tests.
