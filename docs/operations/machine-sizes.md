# Cloud machine sizes and prices

Task machine sizes are generated from `@mikka/protocol/task-machine-grant`; list prices are generated from `lib/cloud-computer/machine-pricing.ts`. Edit the owning source, then run `pnpm docs:generate`.

<!-- generated:machine-sizes -->
Source: `lib/cloud-computer/machine-pricing.ts` and `@mikka/protocol/task-machine-grant`. List price is USD 0.025 per GiB-hour.

Default size: `standard-3`.

| Size | vCPU | GiB | USD/hour |
| --- | ---: | ---: | ---: |
| `standard-1` | 0.5 | 4 | $0.1 |
| `standard-2` | 1 | 6 | $0.15 |
| `standard-3` | 2 | 8 | $0.2 |
| `standard-4` | 4 | 12 | $0.3 |
| `standard-4-16` | 4 | 16 | $0.4 |
<!-- /generated:machine-sizes -->
