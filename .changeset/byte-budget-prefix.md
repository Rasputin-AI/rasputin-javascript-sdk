---
"@rasputin-ai/core": patch
---

Keep a complete prefix of a value when the serialized-byte budget is hit, instead of replacing the whole snapshot with a stub. The existing `max_serialized_value_bytes` marker is reused; encode still falls back to today's stub if the prefix itself cannot fit. The default budget is now 16 KiB.
