## Product boundary

CapRover is a deliberately small control layer over Docker Swarm, nginx, and Let's Encrypt. Optimize common deployment workflows; do not mirror every capability of the underlying tools. Prefer existing customization hooks for advanced or uncommon cases.

Keep changes narrowly scoped. Do not add API fields, configuration, or abstractions without a concrete use case. Discuss large or cross-cutting features before implementing them.

## Repository map

- `src/app.ts`: Express bootstrap and API mounting.
- `src/routes/`: HTTP validation and response orchestration.
- `src/handlers/`: request-level application operations.
- `src/user/`: core managers and service orchestration.
- `src/docker/`: Docker API integration.
- `src/datastore/`: persisted CapRover state.
- `src/injection/`: request-scoped dependencies and authentication.
- `src/models/`: shared data contracts.
- `src/utils/CaptainConstants.ts`: runtime configuration, identifiers, and filesystem paths.
- `tests/`: Jest regression tests.

The frontend is maintained in `caprover/caprover-frontend`. User-facing documentation is maintained in `caprover/caprover-website`.

For releases, hotfixes, and backmerges, follow [RELEASING.md](RELEASING.md).

## Code design and consistency

- **Inspect neighboring code first:** read the closest routes, managers, models, helpers, callers,
  and tests. Independently outline the simplest complete implementation using existing patterns.
- Match local conventions for naming, file structure, promises, error handling, and dependency
  ownership. If a similar feature already exists, follow its pattern unless a change is justified.
- Treat the closest analogous code as the primary style reference. A pattern used elsewhere in the
  repository does not justify changing the established style of the class or feature being edited.
  Match control-flow shape as well as syntax, including promise chaining, dependency capture,
  callback style, and where validation occurs.
- For each new file, identify an existing file with the same responsibility and mirror its directory
  placement, imports, route shape, naming, and test structure. Do not invent a parallel convention.
- Favor **KISS, YAGNI, and proportionate DRY**. Add abstractions only for concrete reuse or a
  clear reduction in complexity. Avoid one-off wrappers, generic frameworks, and redundant state.
- Keep responsibilities in their established layers. Avoid routing routine work through unrelated
  managers or adding coordination and indirection where a direct call is sufficient.
- Prefer concise control flow. Consolidate identical branches and state transitions; avoid copied
  conditionals, unnecessary special cases, and scattered hardcoded status strings.
- Maintain a single source of truth for API models, validation rules, supported Compose fields,
  and capability lists. Trace contract changes across the backend, `caprover-api`, frontend,
  and one-click templates; update every affected consumer and relevant test.
- Use existing TypeScript models and explicit types at API and domain boundaries. Avoid `any`,
  unsafe casts, speculative generics, and ambiguous untyped return contracts.
- Map public API responses deliberately when summary and detail shapes differ. Avoid broad object
  spreads that can expose a future internal or detail-only field through another endpoint.
- Handle asynchronous failures, concurrent operations, retries, and legacy inputs deliberately.
  Avoid arbitrary sleeps as synchronization; verify actual Docker/control-plane outcomes.

## Extending existing behavior

Before editing code that extends existing behavior, create an implementation map in the working
notes. Do not begin implementation until the map accounts for every requirement.

The map must include:

1. Every relevant existing behavior, including where the operation is initiated, how it is
   scheduled or triggered, how it is dispatched, where configuration is applied, where side
   effects are performed, and how failures are handled.
2. The complete call path for each relevant behavior. Read the implementation and callers at every
   layer; do not infer responsibility from class or method names alone.
3. A requirement matrix mapping every requested behavior to its owning layer, the existing behavior
   being followed, the files expected to change, and the observable test that verifies it.
4. Files and methods expected to remain unchanged.
5. All duplicated contracts and consumers, including other repositories, generated clients, user
   interfaces, external services, and persisted data.

When multiple existing behaviors are relevant, combine their established patterns. Do not select
one analogy while ignoring the others.

When the task says to reuse an existing method, preserve that method's behavior and contract unless
the requested outcome explicitly requires a change.

Prefer the smallest behavioral delta. When wording permits multiple interpretations, choose the
interpretation that preserves existing ownership, control flow, and public behavior. Document any
intentional deviation before implementing it.

Do not add feature-specific validation, transport, timeout, retry, error-handling, configuration,
or persistence logic when an existing layer already owns that responsibility.

If the work reveals a pre-existing shortcoming that applies beyond the requested change, do not
patch it only for the new code path. Keep the current change consistent with neighboring behavior,
describe the shortcoming and its potential impact in the pull request description and the response
to the user, and recommend separate follow-up work. Change the shared behavior only when the task
explicitly includes the broader fix.

Tests must verify requested observable behavior and existing contracts. Do not add tests whose only
purpose is to validate behavior introduced by the implementation plan rather than the requirement.

Before opening a pull request:

1. Compare the final diff with the implementation map.
2. Explain every changed file absent from the expected-change list.
3. Check for requirements or consumers with no corresponding change or explicit no-change
   justification.
4. Revert unrelated changes.
5. Report any companion work required in other repositories.
6. Re-read the closest existing implementations and compare control flow, ownership, and error
   handling line by line.

## Change constraints

- Preserve API v2 response shapes, status handling, and compatibility with existing installations.
- Return only data required by the caller; never expose raw Docker objects merely because fields are available.
- Treat service names, volume names, labels, secrets, certificates, and data under `/captain/data` as persistent compatibility contracts. Account for legacy resources explicitly.
- Before deleting or mutating Docker resources, prove that CapRover owns the exact resource and that it is not shared. Prefer a safe no-op or diagnostic logging when ownership is uncertain.
- Never allow request payloads to overwrite server-derived or immutable fields.
- Keep routes thin. Use the existing managers, `InjectionExtractor`, `ApiStatusCodes`, `BaseApi`, and `Logger` patterns instead of parallel mechanisms.
- Add focused regression tests for behavior changes and failure paths. Avoid unrelated refactors or style-only changes.

## Review checklist

1. Identify the simplest implementation consistent with nearby code **before** accepting the
   PR's chosen architecture. Compare the submitted design against that baseline.
2. Question each new abstraction, helper, repeated condition, state owner, and cross-layer
   dependency. Explain when an existing method or pattern would be simpler.
3. Trace correctness end to end: request validation, typed response, persistence, Docker
   behavior, compatibility, errors, races, and regression tests. Validate assumptions in code.
4. Report actionable findings with file/line, concrete impact, and the smallest viable fix.
   Separate merge blockers from optional improvements; avoid opinion-only refactoring.
5. Report tests and runtime checks actually performed. Mocked tests alone do not establish
   correctness of host filesystem, Docker, or multi-node behavior.
6. After implementation, review the complete final diff again as an unfamiliar reviewer. Do not
   rely on the implementation plan or an earlier incremental review. Re-open the nearest analogous
   files and compare layering, call direction, promise style, control flow, names, imports, response
   construction, and tests.
7. Inspect `git status --short` as part of the final review so new and untracked files receive the
   same scrutiny as modified files. Resolve every unexplained style deviation before handoff.
8. Treat formatter, lint, build, and test success as correctness signals, not proof of code-style
   consistency. Report any intentional difference from neighboring code and its reason.

## Validation

Use Node.js 24.

```bash
npm ci
npm run formatter
npm run lint
npm run build
npm test -- --runInBand
```

Run the narrowest relevant Jest test while iterating, then the full suite before handoff. `npm run build` includes TypeScript compilation and circular-dependency detection.

The repository formatter and lint scripts currently cover `src/**/*.ts`. Explicitly run Prettier
and ESLint on changed TypeScript files outside `src`, especially new tests. Run `git diff --check`
and inspect `git status --short` before handoff.
