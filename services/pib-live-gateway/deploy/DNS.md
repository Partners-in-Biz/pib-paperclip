# DNS record spec: `*.live.partnersinbiz.online`

Added by hand in Cloudflare during T9a (no zone token lives on this host). Removed by hand on
rollback.

| Field | Value |
|---|---|
| Zone | `partnersinbiz.online` |
| Type | `A` |
| Name | `*.live` (full name `*.live.partnersinbiz.online`) |
| Content | the origin's public IPv4 (`hostname -I`, first address; `95.217.19.203` on 20 Dec 2026) |
| Proxy status | **DNS only (grey cloud)**. Never proxied (orange). |
| TTL | Auto |

No AAAA record: Caddy and the ACME HTTP-01/TLS-ALPN checks only need IPv4, and one record is
one thing to remove.

## Why DNS only (plan rev 6, T0 Q4)

- Cloudflare's free Universal edge certificate covers `partnersinbiz.online` and
  `*.partnersinbiz.online` only. It does not cover a second-level wildcard such as
  `abc.live.partnersinbiz.online`, so a proxied record would fail TLS at Cloudflare's edge.
- Caddy issues each preview host's certificate on demand, on the first TLS handshake, after
  the gateway's `ask` endpoint says yes. Caddy must see that TLS handshake itself, and the ACME
  challenge must reach Caddy directly. Behind the proxy, Cloudflare terminates TLS and Caddy
  never sees it.
- No new exposure: the origin IP is already public (the sslip.io staging hosts in
  `/etc/caddy/Caddyfile` resolve straight to it). Preview access is still gated by the
  signed token and cookie at the gateway.

## Check

`deploy/install.sh` prints this check at the end; run it by hand after adding the record:

```sh
dig +short A anything.live.partnersinbiz.online
# expect exactly the origin IP. A 104.x / 172.6x.x answer is a Cloudflare IP: the record is
# proxied; switch it to DNS only.
```

Stage A (T9a) also confirms the served certificate is from Let's Encrypt:
`openssl s_client -connect <host>:443 -servername <host> </dev/null | openssl x509 -noout -issuer`.
