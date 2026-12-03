#!/bin/sh
set -eu

if [ "$#" != 1 ]; then
    printf '%s\n' 'Usage: build-app.sh /absolute/output/path/CoNET-Vault-Unlock.app' >&2
    exit 64
fi
case "$1" in /*.app) ;; *) exit 64 ;; esac
app=$1
if [ -e "$app" ]; then
    printf '%s\n' 'Output already exists.' >&2
    exit 73
fi
source_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
mkdir -p "$app/Contents/MacOS"
/usr/bin/xcrun --sdk macosx swiftc -swift-version 5 -enable-bare-slash-regex \
    -target "$(/usr/bin/uname -m)-apple-macosx13.0" -O \
    "$source_dir/VaultUnlock.swift" -o "$app/Contents/MacOS/CoNETVaultUnlock"
cp "$source_dir/Info.plist" "$app/Contents/Info.plist"
/usr/bin/codesign --force --sign - "$app"
