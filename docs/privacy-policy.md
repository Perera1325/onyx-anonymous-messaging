# Privacy notice (template for operators)

> This is a template describing what the ONYX software does. It is **not legal advice** and does not claim
> compliance with any law. Operators must adapt it to their jurisdiction, hosting and infrastructure.

**What ONYX collects:** nothing that identifies you by design: no account, username, email, phone number or
profile picture.

**What the service handles temporarily:** encrypted messages (the service cannot read them), room
identifiers, public room titles you choose, anonymous per-session member identifiers and public keys, and
timing information needed to relay and expire data. This is kept in memory only and deleted on expiry,
room close, or restart (default: messages 10 minutes, rooms 30 minutes of inactivity).

**What it does not do:** no analytics, advertising, tracking scripts, cookies, or remote fonts; message
content is not logged or written to disk; by default the application does not record IP addresses.
If the operator turns on the optional per-address limits (`IP_LIMITS_ENABLED`), the server reads the client
address your proxy provides and keeps only a keyed hash of it in memory, never logs it, and erases it on restart.

**What you should know:** your network provider, and the operator's web server or Tor relay path, may see
connection metadata that ONYX does not control. Using Tor Browser reduces what the server operator can learn
about your IP address but does not guarantee anonymity. Public room titles are visible to the operator and
other visitors. Participants can copy or screenshot what they receive.

**Operator checklist:** state who operates the instance, how to reach them, what your reverse proxy
or hosting provider logs, how you handle abuse reports and legal requests, and how long any such logs
are kept.
