# 小星星皮肤

在**设置 → 通用 → 主题配色**里加入「小星星」：浅色和深色配色、主窗口和侧栏背景，以及一颗会随 Mira 状态做出反应的小星星。选中它之前，不会改变你当前的主题。

想在它的基础上做自己的皮肤，先启用「本地皮肤」，再复制一份：

```bash
mira plugin enable skins-local
mira skin create alice.star --from mira.starlet
```

做法见[皮肤制作说明](https://github.com/imhuso/mira/blob/main/docs/skins.zh-CN.md)。

## 素材

角色和背景是为 Mira 原创绘制的，取材自 Mira 图标的四角星，按本仓库的 MIT 许可证发布，没有使用任何第三方素材。`assets/` 里的每个文件都由 `art/generate.ts` 画出。
