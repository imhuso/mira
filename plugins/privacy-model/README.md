# Name and Address Recognition

Uses a local model to detect names and addresses that rule-based detection misses. Recognition runs completely offline; text never leaves this computer.

- In **Settings → Privacy**, turn on **Personal information**, then turn on **Recognize names and addresses**.
- The required files are downloaded the first time you turn it on. If the same model is already on this computer, it is copied locally and only the runtime components are downloaded.
- Two models are available: **AstrLink Guard** is small with fewer false positives in code, suitable for most cases; **OpenAI Privacy Filter** is about 1.6 GB, runs on the GPU, and uses more memory.
- The model starts only when needed and exits after 10 minutes of inactivity.
- Results are kept on this computer so that conversations are not read again after a restart. They hold positions and labels with a hash of the text, never the text itself.
- Requires an Apple silicon Mac.
- Until the model is ready, requests are checked with rules only. Once ready, if model detection fails with an error, the request is blocked and will not be sent unmasked.

Models can miss items or produce false positives. Add names that must always be masked to **Custom masked terms**, and add false positives to **Never mask**.
