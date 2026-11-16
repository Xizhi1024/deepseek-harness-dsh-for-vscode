# runtime-integration/

## Responsibility

Vendored DSH integration packages copied by `src/dshIntegration.js` into the selected profile during runtime preparation. The current package is `dsh-vscode-integration@0.12.0`. This directory contains no independent runtime entry point.

## Version and data boundaries

- Target: exact DSH `0.2.2-rc.1` only (subtraction decision: the extension keeps a single exact runtime; older target and legacy versions are intentionally unsupported and acquire no managed integration capabilities).
- Target preparation uses the profile suffix `-dsh022rc1`. Plugin configuration is separated; home-level sessions and credentials remain shared when the home is shared.
- Source bytes are synchronized before the owned child starts. Activation without runtime selection does not overwrite a profile.
- Packaging and synchronization allowlists cover host modules, shared contracts and flat browser chunks. A candidate artifact is not a Marketplace release.

## Integration points

- `src/dshIntegration.js`: content-aware copy, integration manifest/version and foreign-file cleanup.
- `src/runtime/supervisor.js`: preparation, owned process lifecycle and authenticated readiness.
- `scripts/check-package-contents.js`: packaging contract.
- [Integration package map](dsh-vscode-integration/codemap.md): facade, exact upstream adapter, browser bridge and notification transport.
