# 本地皮肤

把 `~/.mira/skins/` 里的皮肤加入**设置 → 通用 → 主题配色**。一个皮肤就是一个文件夹，里面有 `skin.json` 和图片，不含代码。

```bash
mira plugin enable skins-local
mira skin create alice.forest   # 生成一个起始皮肤
mira skin reload                # 改过文件后重新读取
mira theme set alice.forest
```

分享皮肤时，把文件夹发给对方即可。安装时把文件夹放进 `~/.mira/skins/`，再运行 `mira skin reload`。格式见[插件文档](https://github.com/imhuso/mira/blob/main/docs/plugins.zh-CN.md#皮肤)。

不符合格式的皮肤会被跳过，原因写在 Core 日志里。
