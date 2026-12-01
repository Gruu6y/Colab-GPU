# ADR-002: Multi-Exit Proxy Pool, Circuit Breaker & Isolated Probes

## Status
Accepted (`v1.0.0`)

## Context
Multi-account Colab orchestration often needs region-appropriate or per-account isolated HTTP egress IPs without sharing sticky failure states across unrelated Google accounts or leaking proxy credentials into error banners.

## Decision
Implement `ProxyPoolManager` (`src/server/net/proxy-pool.ts`) paired with `httpRequest` (`src/server/net/http.ts`):
- Support three routing modes: `direct`, `single`, and multi-node `pool` (`per_account` deterministic hash affinity with failover, `fastest` EMA RTT selection, and `round_robin`).
- Maintain per-node `undici` `ProxyAgent` instances with exponential cooldown (`5s -> 15s -> 30s -> 60s`), immediate cooldown on HTTP `429`, and single half-open recovery probes.
- Perform automatic single transparent failover onto a healthy alternate node even when `retries === 0`.
- Isolate proxy testing (`probeProxyNode`, `probeProxyPool`, `testProxyConnectivity`) onto short-lived dispatchers so diagnostics never pollute live caches or reset live metrics.
- Normalize strictly to `http://` / `https://` and apply `maskProxyUrl` + `scrubProxyCredentialsFromText` before anything crosses tool/log/UI boundaries.

## Consequences
- No accidental credential leakage (`user:pass` always scrubbed to `***`).
- Individual proxy outages degrade gracefully onto remaining healthy nodes.
