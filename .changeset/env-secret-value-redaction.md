---
"@rasputin-ai/core": patch
"@rasputin-ai/node": patch
---

On Node startup, automatically redact likely `process.env` secret values inside captured strings — including error messages, return values, URL-encoded forms, and passwords extracted from connection URLs.
