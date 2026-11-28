# Application monitoring (read-only MVP)

This integration reads metrics from Prometheus and bounded historical logs from
Loki. It does not discover containers through Docker, access a Docker socket,
change application deployments, or query application databases. No sample
applications or fabricated measurements are included.

The API is disabled unless `PRAVAH_APPLICATION_MONITORING_ENABLED=true`. Before
enabling it, configure the existing Pravah JWT secret, private read-only
Prometheus and Loki URLs, and an owner-approved registry file. The registry file
contains only approved application IDs and the operator user IDs allowed to
view each application:

```json
[
  {
    "id": "pilot-app",
    "name": "Pilot App",
    "deployment": "docker-compose",
    "authorized_users": ["approved-operator-id"]
  }
]
```

Application IDs must match `^[a-z0-9][a-z0-9_-]{0,62}$` and must be applied as
the `pravah_application` label by the approved collectors/instrumentation. The
dashboard reports targets, CPU, memory, and request rate only when Prometheus
returns those series; absent measurements remain `null`. Application-owned
registered-user, active-user, and registration metrics remain `not_integrated`
until an authoritative, owner-approved analytics source exists.

`GET /api/monitoring/applications` requires `Authorization: Bearer <JWT>` and
returns only registry entries whose `authorized_users` include the JWT's
`user_id`. `GET /api/monitoring/applications/{id}/logs` applies the same
authorization, queries Loki using only the registered application ID, and
limits history to 1-1,000 lines from the previous 1-360 minutes. Audit messages
record the operator's stable pseudonymous ID, application ID, action, and line
count, never log contents. Common bearer credentials and password/token/secret
assignments are redacted before log lines are returned; this is best-effort and
does not replace preventing secrets from entering application logs.

This MVP provides bounded historical logs, not streaming, log redaction,
container discovery, alerting, collector installation, or full user analytics.
Production enablement still requires the identity/role model, app-owner
approvals, collector and retention design, and VM-owner change approval.
