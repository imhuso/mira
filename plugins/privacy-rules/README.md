# Privacy Detection Rules

Detects sensitive information locally before sending content to models. Detection runs completely offline.

- **Keys and passwords**: API keys, private keys, access tokens, passwords, and configuration entries whose names resemble secrets.
- **Personal information**: Email addresses, Mainland China mobile phone numbers, national ID numbers, and bank card numbers.

Choose which categories to protect in **Settings → Privacy**. If this plugin is disabled while privacy masking remains enabled and no other detector plugin is available, requests are blocked and will not be sent unmasked.

Rules cannot guarantee detection of all sensitive information. Add names, codenames, and similar terms to **Custom masked terms**.
