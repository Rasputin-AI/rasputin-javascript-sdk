---
'@rasputin-ai/node': patch
---

Keep duration-sampling caller tracking on the current async store. Repeated calls no longer enter a new async context just to remember the caller, whether or not sampling is enabled.
