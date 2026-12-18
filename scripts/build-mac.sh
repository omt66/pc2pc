#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
mkdir -p build
compile() {
  swiftc -O -module-cache-path "${TMPDIR:-/tmp}/pc2pc-bridge-swift-cache" "$@"
}

build_helper() {
  if [ "$3" = "--universal" ]; then
    mkdir -p build/npm/build
    for arch in arm64 x86_64; do
      compile -target "$arch-apple-macosx12.0" "$1" -o "build/$2-$arch"
    done
    lipo -create "build/$2-arm64" "build/$2-x86_64" -output "build/npm/build/$2"
    codesign --force --sign - "build/npm/build/$2"
  else
    compile "$1" -o "build/$2"
  fi
}

build_helper native/macos/Control.swift pc2pc-control "${1:-}"
build_helper native/macos/Clipboard.swift pc2pc-bridge-clipboard "${1:-}"
