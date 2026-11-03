---
name: MongoDB Atlas network access
description: Replit's outbound IP constraints when connecting to MongoDB Atlas.
---

Replit Apps do not have static outbound IP addresses. Atlas IP allowlists therefore cannot reliably authorize direct Replit traffic by a fixed address.

**Why:** a valid `MONGODB_URI` can still fail with a server-selection timeout when Atlas blocks the source network; the observed Atlas error identified its IP access list as a common cause.

**How to apply:** check network access before diagnosing URI credentials. For development, an allow-any rule is broad and should be temporary; use a least-privilege database user. For production, prefer a controlled egress proxy or private networking rather than relying on a static-IP allowlist.
