# Security notes

- This is a personal, authenticated permission-approval daemon, not a multi-user hosting platform. Anyone who knows the management password can manage every configured account and grant real upstream permissions.
- Only import credentials you own or are explicitly authorized to use. Do not repurpose credentials from neighboring containers.
- Keep public traffic behind valid HTTPS and a narrowly configured reverse proxy. Keep the backend loopback-only. Do not disable Host/Origin pairing, CSRF or authentication to make a proxy work.
- Preserve the private ingress during changes; test public/private authentication and rate-limit isolation using synthetic data before exposing production.
- Do not store credentials, rotated sessions, state databases, snapshots, private certificates, backups or raw upstream responses in Git, issues, screenshots or image build contexts. Private repository visibility does not make these safe to commit.
- State and exact deduplication history are part of the approval safety boundary. Do not delete data to fix startup errors or force retries. A missing required database must block work.
- Automatic approval is opt-in per account. Review once versus permanent/retry policy, destination scope and the selected VM before enabling it. A successful approval is not proof of downstream completion.
- Account-local authentication and storage faults require investigation and explicit recovery. A root registry failure must block all writers. A global pause cannot undo requests already transmitted.
- Back up consistently with the writer stopped. A pre-upgrade snapshot can be stale after new approvals or Cookie rotation; do not blindly overwrite current state or downgrade code across incompatible storage formats.
- Runtime injected test transports are intentionally not configurable through production environment variables. Test fixtures are synthetic and do not establish production authentication.
- Notification retries have a crash window and may duplicate delivery. Telegram API acceptance is not a recipient-read receipt.
- The pinned upstream snapshot does not include an explicit license, and this project does not supply one on its behalf. Preserve upstream attribution; confirm permission before redistribution.
- The source adapter does not implement a complete SNP/remote-attestation verification chain. TLS/Noise transport is not equivalent to verified execution attestation.

For suspected vulnerabilities, report a minimal, redacted reproduction privately to the repository owner. Never include active Cookie values, bot tokens, passwords or real approval contents.
