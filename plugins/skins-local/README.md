# Local skins

Adds the skins in `~/.mira/skins/` to **Settings → General → Color Theme**. A skin is a folder with a `skin.json` and images. It contains no code.

```bash
mira plugin enable skins-local
mira skin create alice.forest   # writes a starter skin
mira skin reload                # after changing a file
mira theme set alice.forest
```

To share a skin, share its folder. To install one, copy it into `~/.mira/skins/` and run `mira skin reload`. The format is described in the [plugin guide](https://github.com/imhuso/mira/blob/main/docs/plugins.md#skins).

A skin that is not valid is skipped, and the reason is written to the Core log.
