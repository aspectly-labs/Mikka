# Authenticated Work and Factory checks

On 2026-12-26 UTC, each backend tree below was built and exercised twice against Mikka-frontend tree from local revision `14c1e506b6fb97c7740ce767823903c2ee37d749`. The two runs used separate synthetic workspaces and PostgreSQL 17 databases. Git tree IDs identify the tested content independently of commit metadata.

| Backend tree | Stop | Successful retry | Revoke and restore |
| --- | --- | --- | --- |
| `2285f9e5c2c6bfb2311c51bfe3d568fd936d099f` | Passed | Passed | Passed in both runs |
| `510b6131d42ad7bfdf87851dea45c430205eb173` | Passed | Passed | Passed in both runs |

## What was observed

- The signed-in browser opened the work directory, switched workspaces and returned. A separate active group turn never appeared as work.
- The stopped path rendered one cancelled item. A failed first attempt followed by a successful continuation rendered one completed answer. Each fixture had one task, one binding, one work thread and two attempts.
- Replaying the live event caused no duplicate read. Revoking task visibility cleared the history and task controls. Both flow and activity requests returned HTTP 404. Restoring access restored both responses to 200 and one task appeared again.

## Limits

The browser, H3 API, Better Auth, database queries and live gateway ran locally. The model endpoint and execution transitions used scripted fixtures. This did not run a production worker, a paid inference request, a release or a data backfill.
