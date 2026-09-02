# @rasputin-ai/elysia

## 0.4.1

### Patch Changes

- Updated dependencies [68b0b45]
  - @rasputin-ai/node@0.4.1
  - @rasputin-ai/core@0.4.1

## 0.4.0

### Patch Changes

- Updated dependencies [0bf6131]
  - @rasputin-ai/core@0.4.0
  - @rasputin-ai/node@0.4.0

## 0.3.0

### Minor Changes

- 14e1def: Add bounded error runtime state, generic execution boundaries, automatic Elysia HTTP scoping, and SDK-owned Bun and Node source instrumentation for application function arguments, returns, throws, nesting, and duration. Repeated successful calls are sampled and represented by source-addressable aggregate events while throwing calls remain fully captured. Repo-relative file, directory, glob, and regular-expression exclusions can omit noisy source subtrees before values are serialized. Successful execution state is discarded and request bodies are never consumed.

### Patch Changes

- Updated dependencies [9021126]
- Updated dependencies [4ee636a]
- Updated dependencies [14e1def]
- Updated dependencies [d02cfb3]
  - @rasputin-ai/core@0.3.0
  - @rasputin-ai/node@0.3.0

## 0.2.0

### Minor Changes

- 7a1c752: `RasputinInit` now requires `moduleUrl` or `repoRoot` so error file paths match your source. You'll get a warning if the folder looks like compiled output (`dist`, `build`, `out`, `.next`, `coverage`).

### Patch Changes

- Updated dependencies [93ce0ca]
- Updated dependencies [cd1e154]
- Updated dependencies [8927179]
- Updated dependencies [7a1c752]
  - @rasputin-ai/core@0.2.0
  - @rasputin-ai/node@0.2.0

## 0.1.4

### Patch Changes

- 7206511: Fix Bun module resolution by removing unpublished src export paths from published packages.
- Updated dependencies [7206511]
  - @rasputin-ai/core@0.1.4
  - @rasputin-ai/node@0.1.4

## 0.1.3

### Patch Changes

- 822bba3: Added README.md files for packages
- Updated dependencies [822bba3]
  - @rasputin-ai/core@0.1.3
  - @rasputin-ai/node@0.1.3

## 0.1.2

### Patch Changes

- Updated dependencies [44af7bb]
  - @rasputin-ai/core@0.1.2
  - @rasputin-ai/node@0.1.2

## 0.1.1

### Patch Changes

- Add automated SDK releases and publish under the @rasputin-ai npm scope.

- Updated dependencies:
  - @rasputin-ai/core@0.1.1
  - @rasputin-ai/node@0.1.1
