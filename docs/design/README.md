# Design docs: start here

This folder holds Mikka's product and backend design: the words, the
orchestration model, feature specs that public code implements, and the
backend, product, architecture and process decision records.

Start UI work with Mikka-frontend’s [frontend design](https://github.com/aspectly-labs/Mikka-frontend/blob/main/DESIGN.md), [quality gates](https://github.com/aspectly-labs/Mikka-frontend/blob/main/docs/engineering/quality-gates.md)
and [Warp Factory and Stripe contracts](https://github.com/aspectly-labs/Mikka-frontend/blob/main/docs/adr/0002-capy-figma-warp-factory-and-stripe-standards.md). Keep proprietary assets and competitor source
research out of both public repositories.

## Read in this order

1. [`glossary.md`](glossary.md): what bot, chat, task and thread mean.
2. [`orchestration.md`](orchestration.md): models, Agents, machines,
   scheduling, credentials in runs and who pays.
3. [`decisions/`](decisions/README.md): read the **applicable latest,
   non-superseded** decision when a behavior is disputed. The frozen
   [`decisions.md`](decisions.md) is historical context, **not** a live
   instruction source.
4. The feature's own spec in this folder, if it has one.
5. [`../review-checklist.md`](../review-checklist.md): run it before you ask
   for review.

## When sources disagree

Higher wins. Fix the lower source in the same PR, or say in the PR which
source is now out of date and who owns it.

| # | Source | Decides |
| --- | --- | --- |
| 1 | Alex's latest explicit decision, reflected in current `AGENTS.md`, active rules and current source | Anything it names; historical decision records never override a later decision |
| 2 | `glossary.md` | Words and the bot / chat / thread model |
| 3 | The latest applicable record in `decisions/` | The behavior it decides |
| 4 | Feature specs in this folder | What the feature does and its stated evidence |

Chat messages, project memory and handoff notes are not sources. Record a
lasting decision in `decisions/` (backend, product, architecture, process) or
in [frontend ADRs](https://github.com/aspectly-labs/Mikka-frontend/tree/main/docs/adr) (UI only). Feature specs record
requirements and their stated implementation evidence; acceptance of a design
does not establish that it shipped. Dated audits and research keep their
original revision and findings.

Mikka-frontend shares one interface across Web and Electron. Every Thread,
including quick Q&A, shows only the stages visited in its Warp Factory lifecycle.
Web and Electron are active this phase. See the [iOS development pause](mobile.md) for the retained native implementation and resumption scope.

## Where things live and who keeps them

| What | Where | Kept by |
| --- | --- | --- |
| Words | `docs/design/glossary.md` | Whoever changes the model, in the same PR |
| Backend, product and process decisions | `docs/design/decisions/`, one file each (`decisions.md` is frozen) | Whoever hears the decision, the same day |
| UI standards and decisions | [frontend design](https://github.com/aspectly-labs/Mikka-frontend/blob/main/DESIGN.md) and frontend ADRs | Frontend threads, after Alex decides |
| UI checks | `scripts/no-public-ui.test.mjs` here and the frontend [quality gates](https://github.com/aspectly-labs/Mikka-frontend/blob/main/docs/engineering/quality-gates.md) | Frontend threads |
| UI copy | Mikka-frontend components and patterns | The thread that writes the UI |
| Feature specs | `docs/design/<feature>.md` | The feature's thread |
| Review and done | `docs/review-checklist.md` | Any thread; Alex decides changes to the definition of done |

Project memory keeps only context that does not belong in the repo (Figma
node ids for work in progress, open questions, who is doing what).
