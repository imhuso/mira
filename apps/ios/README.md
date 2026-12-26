# Mira for iOS

Native hybrid companion shell (iOS 17+) for away-from-desk use. Connects directly over Tailscale or LAN to the persistent Mira Core running on your Mac without any cloud relay server.

The app shows the same screens as the desktop app and pairs with one or more Macs by QR code. Mira currently sends no push notifications. See [Remote access](../../docs/remote.md).

## Protocol Sync and Unit Tests

After changing the protocol models in `@mira/ui-api`, regenerate the Swift types from the repository root:

```bash
bun run gen:ios
cd apps/ios && swift test
```

## Building and Installing on a Physical Device

1. Ensure both your Mac and iPhone are signed in to the same Tailscale network and connected.
2. Enable remote access on your Mac and generate a pairing QR code:
   ```bash
   mira remote enable
   mira device pair begin
   ```
   (You can also open the QR code dialog directly from desktop **Settings → Remote Access & Devices**.)
3. Generate the Xcode project with [XcodeGen](https://github.com/yonaskolb/XcodeGen), sign it, and install it on your device:
   ```bash
   cd apps/ios
   xcodegen generate
   open MiraIOSApp.xcodeproj
   ```
   Under **Signing & Capabilities** in Xcode, select your own Apple Developer Team (if `app.mira.ios` is already taken, change the Bundle Identifier to your own unique suffix).
4. Open Mira on iOS and scan the `mira-pair://` QR code on your Mac to complete pairing.
