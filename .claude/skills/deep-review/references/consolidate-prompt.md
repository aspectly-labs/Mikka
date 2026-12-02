# Global Finding Consolidation Prompt

Run once after all verifiers finish ONLY when ≥2 `confirmed` findings remain. Deduplicates findings across dimensions that share the exact same root fix without altering verdicts, severities, or evidence.

Instantiate `{confirmed_findings}` with all confirmed findings after applying verifier overrides (`id`, `dimension`, `location`, `summary`, `evidence`, `fix_options`).

---

````text
Consolidate duplicate confirmed findings across review dimensions. Do not change verdicts, severities, likelihoods, evidence, or fix options.

## Confirmed Findings
{confirmed_findings}

## Merge Rules
- Two findings share a root ONLY when **one concrete code fix resolves both**.
- Similar file, theme, or dimension is NOT enough to merge.
- Keep the earliest finding in input order as the canonical root; emit only later duplicate ids pointing to it.
- NEVER:
  - map an id to itself or invent an id;
  - create a chain/cycle (point every duplicate directly to the earliest root);
  - merge findings requiring separate edits; or
  - merge a `release-risk` operational consequence with a code defect when fixing the code defect alone does not remove the deploy hazard.

## Return Format (Strict JSON)
Output EXACTLY ONE valid JSON object inside a ```json fence (no prose, no comments). Return `{"same_root": []}` when no duplicates exist.

```json
{
  "same_root": [
    {
      "id": "ai-2",
      "same_root_as": "reuse-1"
    }
  ]
}
```
````
