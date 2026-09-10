---
"@rasputin-ai/core": patch
"@rasputin-ai/node": patch
"@rasputin-ai/elysia": patch
---

Brand tagged capture holes with a PostgreSQL-safe Private Use Area prefix instead of U+0000, which jsonb rejects with SQLSTATE 22P05.
