---
name: Playwright runtime
description: Browser runtime behavior in the Replit Nix environment.
---

Playwright's downloaded browser may lack shared libraries in the base runtime; the Nix-provided `chromium` binary is the reliable fallback.

**Why:** A downloaded Playwright browser failed to launch on missing GLib, XKB, and GBM libraries even after browser installation.

**How to apply:** Prefer `BROWSER_EXECUTABLE_PATH` when supplied, then discover `chromium` on `PATH`, and only then use the managed Playwright cache.