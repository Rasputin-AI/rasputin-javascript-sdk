---
"@rasputin-ai/node": minor
"@rasputin-ai/sveltekit": minor
---

`dynamicDurationSampling` is now on by default to keep overhead low: every call and failure is still counted, but only a sample of calls is timed. Set it to `false` to time every call.
