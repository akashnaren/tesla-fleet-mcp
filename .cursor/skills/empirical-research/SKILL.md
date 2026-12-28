---
name: empirical-research
description: How to verify Tesla Fleet MCP behavior with local evidence instead of guesses.
---

# Empirical research

- Reproduce with `npm test`, `npm run verify`, and `npm run smoke:stdio` before claiming a fix.
- Measure `tools/list` bytes. Stay under 55,000.
- Use dummy VINs ending in `000001` or `000002`. Never use a real account or car.
- Check allowlists with both an allowed VIN and a blocked VIN.
- For CLI parsing, test both `--flag value` and `--flag=value`.
- For leaks, run `node scripts/check-leaks.mjs` after docs or tests change.
- Record the command, the failing assertion, and the passing rerun.
