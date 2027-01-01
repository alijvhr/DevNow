#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
export CARGO_TARGET_DIR="$(realpath -m "${CARGO_TARGET_DIR:-target}")"
export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="${CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER:-${ANDROID_NDK_HOME:?}/toolchains/llvm/prebuilt/linux-x86_64/bin/aarch64-linux-android26-clang}"
export PATH="${ANDROID_HOME:?}/build-tools/35.0.0:$PATH"
platform="$ANDROID_HOME/platforms/android-35/android.jar"
if [[ ${1:-} != --unsigned ]]; then
    key="$(realpath "${DEVNOW_KEYSTORE:?}")"
fi
export CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS="-C link-arg=-Wl,-z,max-page-size=16384"
cargo build --locked --lib --release --target aarch64-linux-android
out="$CARGO_TARGET_DIR/aarch64-linux-android/release"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/classes" "$work/lib/arm64-v8a"
cp "$out/libdevnow_client.so" "$work/lib/arm64-v8a/"
javac --release 8 -classpath "$platform" -d "$work/classes" android/MainActivity.java
d8 --min-api 26 --lib "$platform" --output "$work" "$work"/classes/io/github/alijvhr/devnow/*.class
manifest=android/AndroidManifest.xml
if [[ -n ${DEVNOW_VERSION:-} ]]; then
    [[ $DEVNOW_VERSION =~ ^([0-9]+)\.([0-9]{1,3})\.([0-9]{1,3})$ ]]
    code=$((BASH_REMATCH[1] * 1000000 + BASH_REMATCH[2] * 1000 + BASH_REMATCH[3]))
    sed -E "s/versionCode=\"[0-9]+\"/versionCode=\"$code\"/; s/versionName=\"[^\"]+\"/versionName=\"$DEVNOW_VERSION\"/" "$manifest" > "$work/AndroidManifest.xml"
    manifest="$work/AndroidManifest.xml"
fi
aapt package -f -M "$manifest" -S android/res -I "$platform" -F "$work/base.apk"
cd "$work"
aapt add base.apk classes.dex lib/arm64-v8a/libdevnow_client.so
zipalign -f -P 16 4 base.apk aligned.apk
if [[ ${1:-} == --unsigned ]]; then
    cp aligned.apk "$out/DevNow-unsigned.apk"
    exit 0
fi
apksigner sign --ks "$key" --ks-pass env:DEVNOW_KEYSTORE_PASSWORD --out "$out/DevNow.apk" aligned.apk
apksigner verify --verbose "$out/DevNow.apk"
