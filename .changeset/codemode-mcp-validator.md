---
"@cloudflare/codemode": patch
---

`codeMcpServer` no longer fails on Workers when an upstream tool declares an `outputSchema`; its internal MCP client now uses the Workers-safe JSON Schema validator.
