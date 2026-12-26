/**
 * Shared by the updater and `scripts/write-update-manifest.ts`. Keep it free of imports: the
 * release job runs without installing dependencies.
 */

/** Release asset the updater looks for. */
export const UPDATE_MANIFEST_ASSET = "mira-update.json";
