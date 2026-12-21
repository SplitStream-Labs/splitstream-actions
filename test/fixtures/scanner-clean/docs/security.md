# Security notes

Never run a remote installer by piping it to a shell; download it, review it,
then run it. Mining pools, reverse shells and token leaks are what the scanner
looks for. GitHub tokens start with a `ghp` prefix and AWS key ids start with
`AKIA`, but real values are never committed.

Stellar public keys look like GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVW
and are safe to publish. The `Function` constructor is avoided in this codebase.
