# Hidden headless Chrome on macOS

- Launch headless Chrome through `open -gjna` when the executable belongs to a macOS `.app` bundle.
- Keep visible Chrome and custom standalone binaries on the direct-launch path.
- Stop managed instances by their dedicated profile so launcher-wrapper exit does not orphan Chrome.
- Added launch-selection regression coverage.
