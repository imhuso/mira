# Security policy

## Reporting a vulnerability

Report it privately through [GitHub security advisories](https://github.com/imhuso/mira/security/advisories/new). Do not open a public issue or pull request.

Include the affected version, steps to reproduce, and the impact you expect. Remove real credentials and private data.

## Supported versions

Security fixes are made for the latest release only.

## Areas of particular interest

- Running commands or changing files without the approval the permission mode requires
- Reading credentials from the system's key storage, logs, or model requests
- Access to the local Core service or the remote listener without authorization
- Plugins or project files escaping the limits described in the documentation

Plugins run with the same access as Mira itself. Installing a malicious plugin is therefore not a vulnerability in Mira; install only plugins you trust.

## In-app updates

In-app updates are available on Apple silicon Macs only. Updates come from this repository's GitHub Releases over HTTPS, and Mira installs one only when the download matches the size and SHA-256 in the release manifest. Updates are not signed, so their safety depends on the security of this repository. The macOS app is not notarized by Apple, and the Windows installer is not code-signed.

## Verifying a download

Each release includes `SHA256SUMS` and a build provenance attestation. The packages are:

- `Mira-vX.Y.Z-macos-arm64.zip`
- `Mira-vX.Y.Z-windows-x64.exe`
- `Mira-vX.Y.Z-linux-x64.AppImage`
- `Mira-vX.Y.Z-linux-x64.deb`

Download `SHA256SUMS` into the same folder as your package, then check it:

```bash
# macOS
shasum -a 256 --ignore-missing -c SHA256SUMS
# Linux
sha256sum --ignore-missing -c SHA256SUMS
```

On Windows, run this in PowerShell and compare the result with the line for your file in `SHA256SUMS`:

```powershell
Get-FileHash .\Mira-vX.Y.Z-windows-x64.exe -Algorithm SHA256
```

On any system, check the attestation with the name of the file you downloaded, for example:

```bash
gh attestation verify Mira-vX.Y.Z-linux-x64.deb --repo imhuso/mira
```
