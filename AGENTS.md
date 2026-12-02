# Working in Neokod v2

- Read [README.md](README.md), [docs/spec.md](docs/spec.md) and the plan for the work item before editing. Use the spec as the source of truth for product scope, backlog IDs and release versions. Record changes to those decisions there.
- Keep the implementation original. Use T3 Code, Synara, Copilot and the archived Neokod Symphony docs as design and contract references.
- Use TypeScript and Bun for new code. Commit the dependency lockfile when the package is created. Keep provider, tracker and Git I/O behind the run engine's boundaries. Put admission, state transitions and evidence rules in the engine so a CLI, web client and Auto Mode can share them.
- Use synthetic issues and temporary Git repositories in automated tests. Pin the issue snapshot, base and candidate commits, and the provider session to their attempts. Only a recorded and current attempt can advance a run.
- Exercise changed behaviour through its normal entry point. For N01–N04, use the [first build plan](docs/first-build.md) as the acceptance checklist. State which checks ran and what still needs live verification.
- Before handing over the first release, complete the [release checklist](docs/spec.md#first-release-acceptance) against the same build the owner will receive. Record test evidence and any open release blockers.
- Follow the [release version rule](docs/spec.md#versioning). Leave the build date to the project owner.
