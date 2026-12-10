#!/bin/sh
# Downloads the wireproxy binary bundled into release builds (vendor/bin/wireproxy).
set -eu
VERSION=${WIREPROXY_VERSION:-v1.0.9}
case "$(uname -m)" in
  x86_64) arch=amd64 ;;
  aarch64) arch=arm64 ;;
  *) echo "unsupported arch $(uname -m)" >&2; exit 1 ;;
esac
dir=$(dirname "$0")/../vendor/bin
mkdir -p "$dir"
curl -fsSL "https://github.com/pufferffish/wireproxy/releases/download/$VERSION/wireproxy_linux_$arch.tar.gz" \
  | tar -xz -C "$dir" wireproxy
chmod +x "$dir/wireproxy"
"$dir/wireproxy" --version || true
