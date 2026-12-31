# Starlet skin

Adds **Starlet** to **Settings → General → Color Theme**: light and dark colors, window and sidebar backgrounds, and a little star that reacts to what Mira is doing. It does not change your current theme until you choose it.

To use it as the starting point of your own skin, enable Local skins and copy it:

```bash
mira plugin enable skins-local
mira skin create alice.star --from mira.starlet
```

See [how to make a skin](https://github.com/imhuso/mira/blob/main/docs/skins.md).

## Artwork

The character and backgrounds are original work made for Mira, based on the four-pointed star of its logo. They are released under the repository's MIT license; no third-party material is used. `art/generate.ts` draws every file in `assets/`.
