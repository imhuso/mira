import type { RuntimePlatformAsset, RuntimePlatformKey } from "@mira/runtime-api";

/**
 * Official Antigravity CLI release Mira installs when the user has no `agy`.
 *
 * To upgrade, copy `version`, `url` and `sha512` (hex to base64) from the manifests
 * the official installer reads (`<base>/manifests/<os>_<arch>.json`, base URL in
 * https://antigravity.google/cli/install.sh).
 */
export const AGY_LOCKED_VERSION = "1.6.4";

const RELEASE_BASE_URL =
  "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.4-4620199824064512";

export const AGY_MANAGED_PLATFORMS: Readonly<
  Partial<Record<RuntimePlatformKey, RuntimePlatformAsset>>
> = {
  "darwin-arm64": {
    url: `${RELEASE_BASE_URL}/darwin-arm/cli_mac_arm64.tar.gz`,
    integrity:
      "sha512-4lD9+7cgNJnmbxUWZoN4pCaVzkUAgIz8K+1XFXnA9WfWb9eRjGB4ICFoVkLPSsHMs3H4eF5bPGm26pe2tDwx6Q==",
    archive: "tgz",
    executable: "antigravity",
  },
  "darwin-x64": {
    url: `${RELEASE_BASE_URL}/darwin-x64/cli_mac_x64.tar.gz`,
    integrity:
      "sha512-ci7vLLEQwxHtoOoWHMhyNNh1kfUsOvPIf08cZAcf1MvPJzrE9GcPBtLxffwt+qSTwOzPO2ctWOl0U9pO3caNPg==",
    archive: "tgz",
    executable: "antigravity",
  },
  "linux-arm64": {
    url: `${RELEASE_BASE_URL}/linux-arm/cli_linux_arm64.tar.gz`,
    integrity:
      "sha512-TMymTdfriq/MBRM1D01/O0bHHCpxdR7KMpoMSStMWf5ifZ50F4bcug+wLHAUN0c5LrE4BXPOBilpCGiv7kCSZQ==",
    archive: "tgz",
    executable: "antigravity",
  },
  "linux-x64": {
    url: `${RELEASE_BASE_URL}/linux-x64/cli_linux_x64.tar.gz`,
    integrity:
      "sha512-7FhEwxMM14uczbEOyb9vbslgkztMw+/nwjxqgLRjVZHSpLPMnY4lxa/gtgrd3KNFLL6mcRK63kLwkkCtXh0ycg==",
    archive: "tgz",
    executable: "antigravity",
  },
  "win32-x64": {
    url: `${RELEASE_BASE_URL}/windows-x64/cli_windows_x64.exe`,
    integrity:
      "sha512-I6Y6yB6sU7VbYvQWOLaEo4yAqWGodZmecaFCeebjOFgiZKJwwfoJhxAGUig5w6+N0eIqmA8U5uZyjJD87RS7LA==",
    archive: "raw",
    executable: "agy.exe",
  },
  "win32-arm64": {
    url: `${RELEASE_BASE_URL}/windows-arm/cli_windows_arm64.exe`,
    integrity:
      "sha512-NB9kBH3AHWMf8COvn3OZiYEs1Hb51RN+HphqKGFUMI9X/fKYsF/mWdtvtdkswM3o73IttoO84PwaLF+PBaarLQ==",
    archive: "raw",
    executable: "agy.exe",
  },
};
