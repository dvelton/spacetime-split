# Security

Please report a vulnerability privately through GitHub's security advisory feature for this repository. Do not include secrets or personal information in a public issue.

Spacetime Split has no backend, account system, credentials, or privileged API token. Browsers call Globalping's anonymous public API directly.

Downloaded and shared results are evidence snapshots, not signed attestations. A shared link is shown as a measured result only after the application fetches and revalidates its cited Globalping records. If those records are unavailable or the fragment was altered, the page labels the snapshot unverified and disables the observer controls.
