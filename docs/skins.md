# How to make a skin

[中文](skins.zh-CN.md)

A skin changes how Mira looks: colors, background pictures and an animated character. It is a folder with one text file, `skin.json`, and some pictures. You do not write any code.

Mira ships with one skin that uses everything described here: **Starlet**, under **Settings → General → Color Theme**. The easiest way to make your own is to copy it and change the copy.

## 1. Your first skin in five minutes

You type a few commands in a terminal (on a Mac, the app called Terminal). The installed macOS app provides the `mira` command; if it is not found, reopen the terminal. The Windows and Linux packages do not include it yet, so there you run Mira [from source](../README.md#install) and type `bun apps/cli/src/index.ts` wherever this guide says `mira`.

In the commands below, `alice.star` is the ID of your skin. Choose your own: two or more words joined by dots, using lowercase letters, digits and `-`, such as `yourname.skinname`.

```bash
mira plugin enable skins-local                   # lets Mira read your own skins (once)
mira skin create alice.star --from mira.starlet  # copies Starlet
mira theme set alice.star                        # switches to your copy
```

The second command prints the folder of your skin, normally `~/.mira/skins/alice.star` (on Windows `%USERPROFILE%\.mira\skins\alice.star`). On a Mac, `open ~/.mira/skins/alice.star` shows it in Finder. It contains:

```text
alice.star/
  skin.json     names, colors, and which picture goes where
  assets/       the pictures
```

Open `skin.json` in a plain text editor (in TextEdit, choose **Format → Make Plain Text** first, and turn off smart quotes). Change the name:

```json
  "name": "My first skin",
```

Save, then run:

```bash
mira skin reload
```

The new name appears in **Settings → General → Color Theme**. That is the whole routine: change something, save, run `mira skin reload`. The copy never changes Starlet itself, and `create` never overwrites a folder you already have.

To start from nothing instead, leave out `--from`: you get a short `skin.json` with a few colors and no pictures.

## 2. Colors

`colors` has one set for light mode and one for dark mode. Change the values, save and reload.

```json
  "extends": "paper",
  "colors": {
    "light": { "brand": "#2f7a4f", "brand-fg": "#ffffff" },
    "dark": { "brand": "#6fcf97", "brand-fg": "#0c1510" }
  },
```

`extends` names a built-in theme that supplies every color you leave out: `graphite`, `mint`, `sage`, `paper`, `amber`, `nord`, `tokyo`, `catppuccin` or `sakura`.

| Name | What it colors |
| --- | --- |
| `bg`, `bg-sidebar` | The main window and the sidebar |
| `surface`, `surface-raised` | Cards, menus and the message box |
| `user-bubble` | The background of your own messages |
| `fg`, `fg-muted`, `fg-subtle` | Text: normal, secondary, faint |
| `brand`, `brand-fg` | The highlight color, and text on it |
| `send-bg`, `send-fg` | The send button and its icon |
| `border`, `border-strong`, `hover`, `selected` | Lines, and rows you point at or pick |

The complete list is in [`packages/ui-api/src/skin.ts`](../packages/ui-api/src/skin.ts). Success, warning and error colors cannot be changed.

Text has to stay readable, so these pairs are set together, both as solid `#rrggbb` colors, and must contrast enough:

| Text | Behind it | Minimum contrast |
| --- | --- | --- |
| `fg` | `bg`, `bg-sidebar`, `surface-raised`, `user-bubble` | 4.5 |
| `fg-muted` | `bg` | 4.5 |
| `brand-fg` | `brand` | 3 |
| `send-fg` | `send-bg` | 3 |

Contrast runs from 1 (the same color) to 21 (black on white). Tips: in light mode use very light backgrounds and very dark text, in dark mode the opposite; do not put mid-gray text on a colored background; try your colors in any online "contrast checker" first.

## 3. Background pictures

```json
    "window.background": {
      "light": "assets/window-light.webp",
      "dark": "assets/window-dark.webp",
      "fit": "cover",
      "dim": 0.7
    },
```

- `window.background` is the main window, `sidebar.background` the sidebar. Both sit inside `slots`.
- Put your picture in `assets/`, then write its path here. File names may use letters without accents, digits, `-`, `_` and `.`, with no spaces.
- PNG, WebP or JPEG, at most 4 MB per file. A good size is 1600×1000 for the window and 600×1200 for the sidebar.
- `light` is used in light mode, `dark` in dark mode. A mode without a picture shows the plain color.
- `fit`: `cover` fills the area and crops the edges, `contain` shows the whole picture, `tile` repeats it.
- `dim` is how much of the background color is laid over the picture, from 0.3 (picture clear) to 1 (picture hidden). If text is hard to read, raise it or use a calmer picture.

## 4. An animated character

There are two places for a character:

- `composer.figure` sits on top of the message box, or of the card or status line shown above it. It takes no space of its own and can cover the end of the conversation. `width` is 16 to 320, `height` 16 to 96.
- `home.figure` replaces the logo on the empty home page. `width` is 16 to 320, `height` 16 to 240.

`width` and `height` are the size on screen. Draw your pictures two or three times that size so they look sharp.

### The long picture

An animation is one picture with all its frames side by side, from left to right, every frame equally wide. Each frame must have the same proportions as `width` and `height`: for a 80×72 character, frames of 160×144 or 400×360 are right.

```json
    "composer.figure": {
      "width": 80,
      "height": 72,
      "states": {
        "idle": { "image": "assets/idle.webp", "frames": 12, "fps": 8 }
      }
    }
```

`frames` is the number of frames (1 to 60), `fps` how many are shown per second (1 to 30). Use a transparent background, and keep the feet at the same height in every picture so the character does not jump around.

On the message box the character stands on the top edge of the box. Draw the feet touching the bottom edge of the frame, with no empty space below them, and do not draw a shadow: Mira adds one by itself.

### Turning a GIF into a long picture

Install [ImageMagick](https://imagemagick.org) (on a Mac with [Homebrew](https://brew.sh): `brew install imagemagick`). Then, in the folder with your GIF:

```bash
magick my.gif -coalesce -resize 160x144 -background none -gravity south -extent 160x144 +repage +append idle.png
magick identify my.gif | wc -l             # the number for "frames"
magick identify -format "%T\n" my.gif      # hundredths of a second per frame; "fps" is 100 divided by this
```

`160x144` is the frame size for an 80×72 character; write your own size in both places. The command fits each frame inside it and keeps the character at the bottom. Empty space or a shadow below the feet in the GIF stays there, so crop it off first. If the GIF has more than 60 frames, write `'my.gif[0-59]'` instead of `my.gif` to keep the first 60. Move `idle.png` into `assets/`.

### When each animation appears

Only `idle` is required. Your copy of Starlet has all of them: delete the lines of the ones you do not draw, or they keep showing the star.

When several apply at once, the one higher in this table wins. So a click plays over `done` or `error`, but not while Mira is working or waiting for you. `done` and `error` last about 4 seconds, and only for a task you saw running: opening an old failed session does not replay it.

| State | When | If you leave it out |
| --- | --- | --- |
| `waiting` | Mira needs your approval | `idle` |
| `thinking` | Working: thinking or writing | `running`, then `idle` |
| `reading` | Working: reading files, searching, browsing | `running`, then `idle` |
| `editing` | Working: changing files | `running`, then `idle` |
| `command` | Working: running a command | `running`, then `idle` |
| `running` | Any other work | `idle` |
| `poke` | You click the character (plays once) | `idle` |
| `error` | The task just failed | `idle` |
| `done` | A reply just finished | `idle` |
| `greet` | The app opens, or you come back after a while (plays once) | `idle` |
| `hover` | The pointer is over the character | `idle` |
| `typing` | You are typing a message | `idle` |
| `sleeping` | Nothing has happened for 5 minutes | `idle` |
| `idle` | The rest of the time | required |

### Running along the message box

A character can go back and forth on the top edge of the message box while Mira works. Add `roam` to a working animation:

```json
"running": { "image": "assets/running.webp", "frames": 8, "fps": 12, "roam": true, "facing": "right" }
```

- Use a side-on walking or running cycle. A front-facing picture that slides sideways looks wrong.
- `facing` is the way the character faces in your picture, `right` (the default) or `left`. Mira mirrors it for the way back.
- Only `running`, `thinking`, `reading`, `editing` and `command` in `composer.figure` accept these two. A state you leave out uses your `running` picture, so it roams too; a state with its own picture and no `roam` acts where the character happens to be.
- When the work pauses or ends, the character stays where it is for `waiting`, `done` or `error`, then walks back using `running`. If you stop the work yourself, it stands idle for about a second first. It does not move if your system is set to reduce motion.

Starlet roams only for `running`, so you can see both kinds.

`home.figure` only uses `idle`, `poke`, `greet`, `hover` and `sleeping`. When a skin has a `home.figure`, the empty home page shows that one and not the character on the message box. Sending the first message moves the character to the message box. In a narrow window the character on the message box shrinks to 56 px high.

The character also lifts when pointed at, squashes when clicked and hops when you send a message, without any extra pictures. It stands still if your system is set to reduce motion.

## 5. Check your work

```bash
mira skin reload   # reports folders whose skin.json cannot be read
mira skin check alice.star
```

`check` answers `"problems": []` when everything is fine. Otherwise it names the field or file and what to change, for example:

```text
composer.figure.states.idle.image: "assets/idle.png" is 1915 px wide, which does not divide into 12 frames; correct "frames" or the image width
```

If it says that `skin.json` cannot be read, the usual causes are a missing comma, one comma too many after the last item, or curly quotes `“ ”` instead of `"`. The message gives the line and column of the mistake. Once the file can be read, `check` lists every problem at once.

## 6. Share and install

To share a skin, compress its folder (on a Mac, right-click → **Compress**) and send it. To install one, unpack it into `~/.mira/skins/` so that `skin.json` is at `~/.mira/skins/<folder>/skin.json`, then run `mira skin reload`. **Local skins** must be enabled.

Only use pictures you made yourself or have permission to use and pass on. Characters from games, films and animation belong to their owners, and so do most pictures found online. When in doubt, do not share the skin.

## 7. Package it as a plugin

This step is for developers. A plugin lets people install your skin from **Settings → Plugins**. It contributes `{ manifest, readAsset(path) }` to the `ui.skin` extension point, where `manifest` is the content of `skin.json`. The built-in [Starlet plugin](../plugins/skin-mira/src/index.ts) is a complete example, and the [plugin guide](plugins.md) explains how to write and install plugins.
