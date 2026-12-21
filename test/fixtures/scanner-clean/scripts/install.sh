#!/usr/bin/env bash
set -euo pipefail
# Download to a file and verify it; never pipe a download into a shell.
curl -fsSL https://example.test/tool.tar.gz -o tool.tar.gz
wget -q https://example.test/tool.sha256
sha256sum -c tool.sha256
echo "base64 is only used to encode output" | base64
nc -z localhost 8080
exec bash -l
