# 输入补全

在输入框里打字时，用灰色文字在光标后提示当前词的剩余部分。

- 按 **Tab** 填入，英文等用空格分词的语言会在词后补一个空格，接着输入标点时标点会取代这个空格；按 **→** 填入但不补空格；继续打字即可忽略。
- 自带常用英文词，并从你在 Mira 里发送过的消息学习你常用的词句。不在常用英文词里的词，要在 8 个字符以上的消息里用过两次才会提示。不记入输入历史的内容不会被学习。
- 中文按你以前写过的短句提示，补到下一个标点为止。
- 想同时学习你在本机 Claude Code 和 Codex 里写过的内容，在插件设置里打开**从 Claude Code 和 Codex 学习**，或运行 `mira plugin settings set word-completion learnFromOtherTools true`。默认关闭，这些内容不会写入 Mira 的输入历史。
- 只在本机运行，不调用模型。
- 默认关闭。在**设置 → 插件**中开启，或运行 `mira plugin enable word-completion`。
- 路径、代码、命令和带数字的词不提示。

想在终端里试用，运行 `mira prompt complete "please con"`。停用本插件即可关闭提示。
