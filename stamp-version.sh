#!/bin/sh
# Run right before deploying: writes opus-merge/version.js with the short
# hash of the commit checked out here, so the debug box shows the build
# that is live. A trailing + means the working tree had uncommitted changes.
cd "$(dirname "$0")" || exit 1
hash=$(git rev-parse --short=7 HEAD) || exit 1
git diff --quiet HEAD -- || hash="$hash+"
printf 'window.BUILD = "%s";\n' "$hash" > opus-merge/version.js
echo "opus-merge/version.js: $hash"
