# Report a security problem privately

Do not open a public issue, discussion, or pull request about a suspected vulnerability. Do not post a demonstration or attach logs.

1. Open the repository's **Security** tab and choose **Report a vulnerability**, or go straight to [the private report form](https://github.com/whyyagswhy/freebubbles/security/advisories/new). Only you and the maintainers can see the report. You need a GitHub account.
2. If you can't use GitHub's form, contact a maintainer through an existing private channel. If you don't have one, ask [the maintainer](https://github.com/whyyagswhy) in an issue only for a private contact method. Don't mention the affected feature or include any details there.
3. In private, include the output of `freebubbles --version` (on 0.5.0, the version number from your package manager), your install method, operating system, expected behavior, observed behavior, and impact. Use the demo or invented data to describe what happened. Coordinate disclosure with the maintainer.

Never send Apple credentials, activation or verification codes, hardware identifiers, phone numbers, messages, contacts, client configurations, session files, or tokens, even in a private report.

If you suspect someone has access to your messages, stop the affected service and disable any public route. [Revoke assistant access](docs/connect.md#restart-revoke-and-recover) and [rotate any exposed keys](docs/connect.md#use-a-key-instead-of-browser-review). If your Apple account is at risk, [review its security with Apple](https://support.apple.com/en-us/102560).
