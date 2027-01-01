# DevNow clients

The standalone Cargo project in `clients/` embeds the server prompt. The Windows binary uses Tao and Wry (WebView2). The Android activity uses the same Rust library over JNI and provides the system WebView and file picker. Neither build packages a copy of the server or frontend. Deploying a new DevNow web interface updates both clients through the server.

The local form submits to the reserved address `https://connect.invalid/`. Each host intercepts this navigation locally and passes it to Rust. Rust parses and saves only the selected HTTPS origin through the host, then checks subsequent main-frame navigation requests against it. The Android WebView callback does not cover every navigation, including POST requests. Only use trusted servers. No JavaScript bridge to native commands is exposed.

Windows stores the address and browser profile under `%LOCALAPPDATA%\DevNow`. Uninstalling leaves that data in place. Android stores them in private app data. Switching addresses preserves sign-ins by origin.

The connection screen embeds the transparent DevNow mark. Android uses an adaptive launcher icon: the gradient fills the background layer and the dark mark sits in the foreground’s 66dp safe zone, so launchers draw a full-bleed tile instead of shrinking a legacy icon onto a white plate. For a multiple-file WebView request the activity sets `EXTRA_ALLOW_MULTIPLE` and returns the picker’s `ClipData` URIs in order. Single-file results and cancellation still use the platform parser. To check a device build, select two documents together, verify both chips, then cancel a second picker and confirm the original pair remains.

## Build on Linux

Use stable Rust with edition 2024 support. Run from the repository root.

```bash
rustup target add x86_64-pc-windows-gnu aarch64-linux-android
cargo test --locked --manifest-path clients/Cargo.toml
node tests/client-launcher.mjs
```

The browser check uses the same Playwright installation as the chat panel suite. Set `CHROME` to override the Chrome executable.

### Windows x64

Install the x86_64 MinGW-w64 compiler and NSIS 3. Run `clients/build-windows.sh`. The output is `clients/target/x86_64-pc-windows-gnu/release/DevNow-Setup.exe`. The per-user installer includes the x64 WebView2 loader from the Cargo build. It requires the WebView2 runtime on the device. The script does not apply an Authenticode signature.

### Android ARM64

Install JDK 17, Android SDK Platform 35, Build Tools 35.0.0 and NDK r27c or newer. Export `ANDROID_HOME` and `ANDROID_NDK_HOME` pointing to the SDK and NDK roots. Set `DEVNOW_KEYSTORE` to a private, single-key keystore outside the checkout and supply `DEVNOW_KEYSTORE_PASSWORD` through the environment. The key and store must use the same password. Keep this key for updates. Set `DEVNOW_VERSION` to the release version without the leading `v` for both builds. Android computes the version code as major × 1,000,000 + minor × 1,000 + patch.

Run `clients/build-android.sh`. It compiles the Rust shared library and Java activity, packages and aligns the APK, signs it and verifies its signature. The output is `clients/target/aarch64-linux-android/release/DevNow.apk`. Both build scripts respect `CARGO_TARGET_DIR` if set.

## GitHub releases

Merging `dev` into `main` triggers the Release workflow. It calculates the next tag, tests the Rust client, builds both packages, signs and verifies the APK, and publishes the EXE, APK and SHA256SUMS alongside the source. To rebuild the current release, run Release manually on `main`. This replaces the three assets at that tag.

The repository secrets `ANDROID_KEYSTORE` (base64 PKCS12) and `ANDROID_KEYSTORE_PASSWORD` are only available to the signing step. Preserve the signing key to let Android upgrade existing installations. CI uses `clients/build-android.sh --unsigned` so compilation runs without the key.

## Device checks

Install on each target and check that invalid addresses stay on the prompt. Connect to a trusted test instance, sign in, open a chat, attach a file and confirm streaming replies. Restart the app and check the remembered address. Test Android Back, rotation, keyboard and server switching. Verify that a different server cannot read the first server’s session.
