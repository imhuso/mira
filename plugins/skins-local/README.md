# Local skins

Adds the skins in `~/.mira/skins/` to **Settings → General → Color Theme**. A skin is a folder with a `skin.json` and images. It contains no code.

```bash
mira plugin enable skins-local
mira skin create alice.forest   # writes a starter skin
mira skin create alice.star --from mira.starlet  # or copies another skin
mira skin reload                # after changing a file
mira skin check alice.forest    # says what is wrong and how to fix it
mira theme set alice.forest
```

To share a skin, share its folder. To install one, copy it into `~/.mira/skins/` and run `mira skin reload`. See [how to make a skin](https://github.com/imhuso/mira/blob/main/docs/skins.md).

A skin that is not valid is skipped; `mira skin check` shows why.
