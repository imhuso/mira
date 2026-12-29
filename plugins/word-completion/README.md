# Word Completion

Suggests the rest of the word you are typing in the message box, as gray text after the caret.

- **Tab** inserts it, and adds a space after a word in a language that uses spaces; punctuation typed next takes the place of that space. **→** inserts it without the space. Keep typing to ignore it.
- It knows common English words from the start, and learns your own words and phrases from the messages you sent in Mira. A word that is not common English appears after you used it twice in messages of 8 characters or more. Prompts that are kept out of the history are never learned.
- Chinese is completed up to the next punctuation mark, from phrases you wrote before.
- To also learn from the prompts you wrote in Claude Code and Codex on this computer, turn on **Learn from Claude Code and Codex** in the plugin settings, or run `mira plugin settings set word-completion learnFromOtherTools true`. It is off by default, and those prompts are not added to the Mira input history.
- It runs on this computer and does not call a model.
- It is off by default. Turn it on in **Settings → Plugins**, or run `mira plugin enable word-completion`.
- Paths, code, commands and words with digits get no suggestion.

To try it in a terminal, run `mira prompt complete "please con"`. Turn the plugin off to stop the suggestions.
