# Workflow — superseded

Since 2026-12-11 the workflow is defined in the workspace root: `../../../AGENTS.md` and
`../../../ai/workflow.md` (`~/WebstormProjects/pulim/`). The old rule "work directly on main" no longer
applies: every change is a task with its own `task/<slug>` branch, merged and deployed only after the
owner's OK.
