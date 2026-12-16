# Pipelines: from a pull request to customers

`cgy init --ci github` (or `--ci gitlab`) writes a pipeline that runs the
whole lifecycle of [SPEC.md §8](../../SPEC.md#8-lifecycle):

| When | Job | What runs |
| ---- | --- | --------- |
| Every pull request | plan | `cgy validate`, `cgy plan --env staging --trusted-ref <target branch>`, posted to the pull request. Fails when staging changed in Cognigy since the last deploy (pull that change into git first), and when the branch changes staging's `baseUrl`, `apiKey` or `projectRef` (see below). |
| Merge to `main` | staging | `cgy apply --env staging`, `cgy test --env staging`, `cgy release --env staging` |
| Approval 1 | production-stage | `cgy apply --env prod`, `cgy release --env prod` (a snapshot of that commit goes to prod's candidate endpoints), `cgy test --env prod --candidate` |
| Approval 2 | production-promote | `cgy release --env prod --promote --commit <sha>`: customers get it |
| By hand | rollback | `cgy rollback --env prod`: customers back on the previous release |

A failed test stops the pipeline (exit code 5). Each `apply` records its
commit in the environment (the deploy record, a lexicon named
`cgy deployed <env>`): it is how `plan` and `apply` notice changes made in
Cognigy, and how `pull` merges them, in every clone. The jobs need the full
history (`fetch-depth: 0`, `GIT_DEPTH: 0`) so that this commit is there. Each
deploy also moves a git tag (`cgy/deployed/<env>`, `cgy/released/<env>`),
which the pipeline pushes: the released tag marks what customers get, the
deployed tag keeps the deployed commit on the remote (also after its branch
is deleted) and is the base for an environment without a record.

The jobs install the cgy version that wrote the pipeline, exactly
(`npm install --global --ignore-scripts @cognigy/cgy@<version>`), in an
empty folder before the checkout, so that no file of a branch (an `.npmrc`)
decides what is installed. To move to another version, set the variable
`CGY_VERSION`, or run `cgy init --ci <provider> --force` with that version.
A registry mirror is set with `NPM_CONFIG_REGISTRY`, not with an `.npmrc` in
the repository.

## What the project needs

`cognigy.yaml` with the environments `staging` and `prod`, and a candidate
endpoint in prod (a second endpoint used only for the final test):

```yaml
environments:
  staging:
    baseUrl: https://api-staging.example.com
    projectRef: Support
    apiKey: ${env:CGY_STAGING_API_KEY}
  prod:
    baseUrl: https://api.example.com
    projectRef: Support
    apiKey: ${env:CGY_PROD_API_KEY}
    protected: true
    release:
      candidate: [Webchat Test]
```

Other environment names work too: change them in the pipeline files.

Which variables an environment needs (its API key and the credentials the
resource files refer to):

```bash
cgy validate --env staging
```

## GitHub Actions

1. `cgy init --ci github` writes `.github/workflows/cognigy-plan.yml`,
   `cognigy-deploy.yml` and `cognigy-rollback.yml`. Commit them.
2. In *Settings → Environments*, create:
   - **staging-plan**: no reviewers, open to every branch: pull request
     plans use it.
   - **staging**: no reviewers, *Deployment branches*: `main`.
   - **production**: *Required reviewers*, and *Deployment branches*: `main`.
3. Add each environment's secrets there, named as `cgy validate` lists them:
   - **staging-plan**: only `CGY_STAGING_API_KEY`, best a key of its own (so
     it can be revoked on its own) of a user with as few rights as a plan
     needs: it reads the project and exports a package. Plus the variables
     of staging's overrides in `cognigy.yaml`, if any. No connection
     credentials: a plan does not use them.
   - **staging**: `CGY_STAGING_API_KEY` and the connection credentials (for
     example `CGY_CONNECTION_OPENAI_APIKEY`).
   - **production**: `CGY_PROD_API_KEY` and the connection credentials, with
     production's values.

   Keep `CGY_*` secrets out of the repository secrets: every job, the plans
   of pull requests too, gets those. The workflows hand every secret that
   starts with `CGY_` to cgy.
4. Optional: a repository variable `CGY_VERSION` sets the cgy version
   (default: the version that wrote the workflows).
5. Allow GitHub Actions to push tags: *Settings → Actions → General →
   Workflow permissions: Read and write*, or a ruleset exception for
   `cgy/*` tags.

The two production jobs each wait for a reviewer. Between them, the release
is on the candidate endpoint and has passed the scenarios there: try it
before you approve the second one.

## GitLab CI

1. `cgy init --ci gitlab` writes `.gitlab-ci.yml`. Commit it.
2. Create the environments **staging-plan**, **staging** and **production**
   (*Operate → Environments*); protect production and name who may deploy.
3. Add the CI/CD variables, masked, scoped to each environment, named as
   `cgy validate` lists them:
   - **staging** and **production**: protected, so that only the protected
     main branch gets them.
   - **staging-plan**: not protected (merge request branches are not), and
     only what a plan needs: `CGY_STAGING_API_KEY` (best a key of its own)
     and the variables of staging's overrides. No connection credentials.
4. Add `CGY_GIT_PUSH_TOKEN` (masked, protected): a project access token with
   `write_repository`, to push the `cgy/*` tags. The jobs hand it to git
   through a credential helper, never in a URL.
5. Optional: `CGY_VERSION` sets the cgy version (default: the version that
   wrote `.gitlab-ci.yml`).

The production jobs are manual: starting each one is the approval.

## Things to know

- **A pull request that changes staging's connection** gets no plan:
  `plan --trusted-ref` compares staging's `baseUrl`, `apiKey` and
  `projectRef` with the target branch's `cognigy.yaml` and stops (exit 1,
  `config.untrusted_connection`) before the key is read. So does the first
  pull request, the one that adds `cognigy.yaml`: the target branch has
  nothing to compare with. A reviewer checks such a change and merges it; later pull
  requests are planned against it. This stops a changed `cognigy.yaml`, not a
  changed workflow file: whoever can push a branch can also change the
  workflow, which is why the plan environment holds only a plan key.
- **Changes made in Cognigy** (in dev, or by hand anywhere) reach git with
  `cgy pull` on a branch and a pull request, like any other change. The plan
  job fails if staging changed in Cognigy since the last deploy, so nothing is
  overwritten unseen.
- **Knowledge stores** listed in `knowledge.stores` deploy with `apply`;
  stores maintained in Cognigy move with `cgy knowledge copy`, which is not
  part of the pipeline.
- **Rollback** only switches the endpoints back; the project keeps what was
  applied last. Fix forward with a new commit, or apply the earlier commit
  (`cgy apply --allow-older`).
- **Starting an old pipeline run again** would deploy its older commit over a
  newer one. `prod` is protected, so `apply` refuses that (exit 1,
  `apply.older_commit`); staging only warns. Run the newest commit's pipeline
  instead, or use the rollback pipeline to take customers back. The same goes
  for a branch that does not have the deployed commit (`apply.diverged_commit`):
  merge the deployed branch into it first. Both checks need the whole history,
  which the pipelines fetch (`fetch-depth: 0`, `GIT_DEPTH: 0`).
- **Deleting an endpoint in prod** is not done by the pipeline: `apply`
  refuses it in a protected environment. Run
  `cgy apply --env prod --yes --delete-endpoints` once, by hand or as a manual
  job, when an endpoint really has to go.
- **One deploy per environment at a time.** Each environment has its own
  queue (GitHub: a `concurrency` group per job; GitLab: a `resource_group`),
  so a run that waits for a production approval does not hold back the
  staging deploy of the next merge. Of several runs waiting for the same
  environment, GitHub keeps the newest.
- **Without candidate endpoints** `release` goes straight to customers: drop
  the promote job and the `--candidate` test.
- **Shipping staging's release itself:** `cgy release --env prod --from
  staging` copies the snapshot staging tested instead of snapshotting prod.
  It needs the same knowledge store `referenceId`s in both (stores copied with
  `cgy knowledge copy`; stores created in each environment, also from git,
  differ, and `release --from` refuses). Change the production-stage job to
  use it if that holds for your project.
- **The Simulator does not run tool calls** for current AI Agents yet, so
  scenarios that depend on tools fail for now.
