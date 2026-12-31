# 皮肤制作说明

[English](skins.md)

皮肤改变 Mira 的样子：配色、背景图和会动的形象。它就是一个文件夹，里面有一个文本文件 `skin.json` 和几张图片。不需要写代码。

Mira 自带一款用到了本文全部能力的皮肤：**小星星**，在**设置 → 通用 → 主题配色**里。做自己的皮肤，最简单的办法是复制它，再改这份副本。

## 1. 五分钟做出第一款皮肤

需要在终端里输入几条命令（Mac 上就是「终端」这个应用）。安装版的 macOS 应用自带 `mira` 命令，提示找不到时重新打开终端。Windows 和 Linux 安装包暂时不带这个命令，需要[从源码运行](../README.zh-CN.md)，本文里写 `mira` 的地方改为 `bun apps/cli/src/index.ts`。

下面命令里的 `alice.star` 是皮肤的 ID。换成你自己的：用点连接的两个或多个词，只用小写字母、数字和 `-`，例如 `你的名字.皮肤名` 的拼音。

```bash
mira plugin enable skins-local                   # 让 Mira 读取你自己的皮肤（只需一次）
mira skin create alice.star --from mira.starlet  # 复制一份小星星
mira theme set alice.star                        # 换成你的这份
```

第二条命令会显示皮肤所在的文件夹，通常是 `~/.mira/skins/alice.star`（Windows 上是 `%USERPROFILE%\.mira\skins\alice.star`）。Mac 上运行 `open ~/.mira/skins/alice.star` 可以在访达里打开。里面有：

```text
alice.star/
  skin.json     名称、颜色，以及哪张图放在哪里
  assets/       图片
```

用纯文本编辑器打开 `skin.json`（用「文本编辑」时，先选**格式 → 制作纯文本**，并关掉智能引号）。改一下名字：

```json
  "name": "我的第一款皮肤",
```

保存，然后运行：

```bash
mira skin reload
```

**设置 → 通用 → 主题配色**里就会出现新名字。以后都是这个步骤：改、保存、运行 `mira skin reload`。改副本不会影响小星星，`create` 也不会覆盖你已有的文件夹。

想从零开始时去掉 `--from`，得到一个只有几种颜色、没有图片的 `skin.json`。

## 2. 改配色

`colors` 里浅色模式和深色模式各一套。改完保存并重新读取。

```json
  "extends": "paper",
  "colors": {
    "light": { "brand": "#2f7a4f", "brand-fg": "#ffffff" },
    "dark": { "brand": "#6fcf97", "brand-fg": "#0c1510" }
  },
```

`extends` 指定一个内置主题，你没写的颜色都用它的：`graphite`、`mint`、`sage`、`paper`、`amber`、`nord`、`tokyo`、`catppuccin`、`sakura`。

| 名称 | 管哪里 |
| --- | --- |
| `bg`、`bg-sidebar` | 主窗口和侧栏 |
| `surface`、`surface-raised` | 卡片、菜单和输入框 |
| `user-bubble` | 你发的消息的底色 |
| `fg`、`fg-muted`、`fg-subtle` | 文字：正文、次要、很淡 |
| `brand`、`brand-fg` | 强调色，以及它上面的字 |
| `send-bg`、`send-fg` | 发送按钮和它的图标 |
| `border`、`border-strong`、`hover`、`selected` | 线条、鼠标指向和选中的行 |

完整列表见 [`packages/ui-api/src/skin.ts`](../packages/ui-api/src/skin.ts)。成功、警告、错误的颜色不能改。

文字必须看得清，所以下面这些要成对设置，两个都写成不透明的 `#rrggbb`，并且对比度够：

| 文字 | 它背后 | 最低对比度 |
| --- | --- | --- |
| `fg` | `bg`、`bg-sidebar`、`surface-raised`、`user-bubble` | 4.5 |
| `fg-muted` | `bg` | 4.5 |
| `brand-fg` | `brand` | 3 |
| `send-fg` | `send-bg` | 3 |

对比度从 1（同一种颜色）到 21（黑字白底）。建议：浅色模式用很浅的底配很深的字，深色模式反过来；不要在彩色底上放中灰色的字；可以先在任意在线「对比度检查」工具里试一下。

## 3. 换背景图

```json
    "window.background": {
      "light": "assets/window-light.webp",
      "dark": "assets/window-dark.webp",
      "fit": "cover",
      "dim": 0.7
    },
```

- `window.background` 是主窗口，`sidebar.background` 是侧栏，两者都写在 `slots` 里面。
- 图片放进 `assets/`，再把路径写在这里。文件名只能用英文字母、数字、`-`、`_`、`.`，不能有中文和空格。
- 支持 PNG、WebP、JPEG，每个文件不超过 4 MB。主窗口建议 1600×1000，侧栏建议 600×1200。
- `light` 用于浅色模式，`dark` 用于深色模式。没给图片的模式显示纯色。
- `fit`：`cover` 铺满并裁掉边缘，`contain` 完整显示，`tile` 平铺重复。
- `dim` 是背景色盖住图片的程度，0.3（图最清楚）到 1（完全盖住）。文字看不清时调大，或换一张更素的图。

## 4. 加一个会动的形象

形象有两个位置：

- `composer.figure` 坐在输入框上方；输入框上面有卡片或状态行时，坐在它们上面。它不占用版面高度，可能盖住对话末尾的一小块。`width` 16 到 320，`height` 16 到 96。
- `home.figure` 替换空白首页的标志。`width` 16 到 320，`height` 16 到 240。

`width` 和 `height` 是屏幕上显示的大小。图片按它的两到三倍来画才清晰。

### 长图是什么

一段动画是一张图片，所有帧从左到右排成一行，每帧一样宽。每帧的宽高比例要和 `width`、`height` 一致：显示 80×72 的形象，帧可以是 160×144 或 400×360。

```json
    "composer.figure": {
      "width": 80,
      "height": 72,
      "states": {
        "idle": { "image": "assets/idle.webp", "frames": 12, "fps": 8 }
      }
    }
```

`frames` 是帧数（1 到 60），`fps` 是每秒播几帧（1 到 30）。背景要透明；所有图里脚的高度保持一致，形象才不会上下乱跳。

输入框上的形象站在输入框上沿。脚要踩到帧的底边，下面不留空白；不要自己画影子，Mira 会自动加。

### 把 GIF 变成长图

安装 [ImageMagick](https://imagemagick.org)（Mac 上装了 [Homebrew](https://brew.sh) 的话：`brew install imagemagick`）。然后在放 GIF 的文件夹里运行：

```bash
magick my.gif -coalesce -resize 160x144 -background none -gravity south -extent 160x144 +repage +append idle.png
magick identify my.gif | wc -l             # 这个数填到 "frames"
magick identify -format "%T\n" my.gif      # 每帧停留几个百分之一秒；"fps" 是 100 除以它
```

`160x144` 是 80×72 形象的帧大小，两处都换成你自己的。命令会把每帧缩放到框内，并让形象贴着底部。GIF 里脚下原有的空白或影子会保留下来，请先裁掉。GIF 超过 60 帧时，把 `my.gif` 写成 `'my.gif[0-59]'`，只保留前 60 帧。最后把 `idle.png` 移进 `assets/`。

### 各个动画什么时候出现

只有 `idle` 是必须的。从小星星复制的皮肤带有全部状态：你不画的那些，把对应的行删掉，否则仍然显示小星星。

同时满足多个时，表里靠上的优先。所以点击能打断 `done` 和 `error`，但工作中和等你审批时不会。`done` 和 `error` 持续约 4 秒，且只针对你看着它运行的任务：打开早已出错的会话不会重播。

| 状态 | 什么时候 | 不提供时 |
| --- | --- | --- |
| `waiting` | 等你审批 | `idle` |
| `thinking` | 工作中：思考或输出文字 | `running`，再是 `idle` |
| `reading` | 工作中：读文件、搜索、查网页 | `running`，再是 `idle` |
| `editing` | 工作中：改文件 | `running`，再是 `idle` |
| `command` | 工作中：运行命令 | `running`，再是 `idle` |
| `running` | 其他工作 | `idle` |
| `poke` | 你点了一下形象（播一遍） | `idle` |
| `error` | 任务刚刚出错 | `idle` |
| `done` | 回复刚刚完成 | `idle` |
| `greet` | 打开应用，或离开一会儿后回来（播一遍） | `idle` |
| `hover` | 鼠标停在形象上 | `idle` |
| `typing` | 你正在输入 | `idle` |
| `sleeping` | 5 分钟没有任何操作 | `idle` |
| `idle` | 其余时间 | 必须提供 |

### 沿输入框来回跑

Mira 工作时，形象可以在输入框上沿来回走动。给工作中的动画加上 `roam`：

```json
"running": { "image": "assets/running.webp", "frames": 8, "fps": 12, "roam": true, "facing": "right" }
```

- 要用侧面走或跑的循环图。正面图横着平移会很怪。
- `facing` 是图里角色朝哪边，`right`（默认）或 `left`。往回走时 Mira 会水平翻转。
- 只有 `composer.figure` 里的 `running`、`thinking`、`reading`、`editing`、`command` 能写这两项。没提供的状态用 `running` 的图，也跟着跑；有自己的图但没写 `roam` 的状态，走到哪就在哪做动作。
- 工作暂停或结束时，形象停在原地播 `waiting`、`done`、`error`，之后用 `running` 的图走回原位。手动停止时先原地待机约一秒。系统设置了减少动态效果时不移动。

小星星只有 `running` 会跑，两种效果都能看到。

`home.figure` 只会用到 `idle`、`poke`、`greet`、`hover`、`sleeping`。皮肤有 `home.figure` 时，空白首页只显示它，不再显示输入框上的形象。发出第一条消息时，形象会移动到输入框上。窄窗口下，输入框上的形象缩小到 56 像素高。

形象还会在鼠标指向时抬起、点击时压扁、发送消息时跳一下，不需要额外的图。系统设置了减少动态效果时，形象静止不动。

## 5. 检查

```bash
mira skin reload   # 列出 skin.json 读不出来的文件夹
mira skin check alice.star
```

没有问题时，`check` 返回 `"problems": []`。否则会指出是哪个字段或文件、该怎么改（提示为英文），例如：

```text
composer.figure.states.idle.image: "assets/idle.png" is 1915 px wide, which does not divide into 12 frames; correct "frames" or the image width
```

意思是：这张图宽 1915 像素，分不成 12 帧，请改 `frames` 或图片宽度。

提示 `skin.json cannot be read`（读不出来）时，常见原因是少了逗号、最后一项后面多了逗号，或用了中文引号 `“ ”` 而不是 `"`。提示里会给出出错的行和列。文件能读出来之后，`check` 会一次列出所有问题。

## 6. 分享与安装

分享时把皮肤文件夹压缩（Mac 上右键 → **压缩**）发给对方。安装时解压到 `~/.mira/skins/`，让 `skin.json` 位于 `~/.mira/skins/<文件夹>/skin.json`，再运行 `mira skin reload`。需要先启用「本地皮肤」。

只能使用自己制作的、或有权使用和转发的素材。游戏、影视、动漫里的角色属于权利人，网上找到的图片大多也是。拿不准就不要分享。

## 7. 打包成插件

这一步面向开发者。做成插件后，别人可以在**设置 → 插件**里安装你的皮肤。插件向 `ui.skin` 扩展点贡献 `{ manifest, readAsset(path) }`，其中 `manifest` 就是 `skin.json` 的内容。内置的[小星星插件](../plugins/skin-mira/src/index.ts)是完整示例，插件的写法和安装见[插件文档](plugins.zh-CN.md)。
