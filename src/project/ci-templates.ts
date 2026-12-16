/**
 * Pipeline templates `cgy init --ci <provider>` writes (SPEC.md §8, M5): the
 * lifecycle as CI jobs. Plan on every pull request; on main: apply, test and
 * release staging; then, each after an approval, stage the tested release in
 * production (candidate endpoints) and test it there, and promote it to the
 * customers. Rollback runs by hand. Pure: no I/O.
 *
 * They assume the environments `staging` and `prod` in cognigy.yaml, with
 * `release.candidate` set for prod.
 */

export type CiProvider = 'github' | 'gitlab';
export const CI_PROVIDERS: CiProvider[] = ['github', 'gitlab'];

// Actions pinned to a commit: a moved tag cannot change what runs with the secrets.
const CHECKOUT = 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1';
const SETUP_NODE = 'actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0';

// GitHub passes no secret to a step unless it is named. The last step hands
// every secret whose name starts with CGY_ (the API keys and the variables the
// resource files use) to the later steps; environment secrets override
// repository secrets, so each GitHub environment holds its own credentials.
//
// cgy is installed first, in an empty folder: no file of the branch (an
// .npmrc) decides what is installed. An exact version (the one that wrote the
// pipeline, or the variable CGY_VERSION), without install scripts.
function githubSetup(version: string, push: boolean): string {
  return `      - uses: ${SETUP_NODE}
        with:
          node-version: 24
      - name: Install cgy
        working-directory: \${{ runner.temp }}
        env:
          CGY_VERSION: \${{ vars.CGY_VERSION || '${version}' }}
        run: npm install --global --ignore-scripts "@cognigy/cgy@$CGY_VERSION"
      - uses: ${CHECKOUT}
        with:
          fetch-depth: 0 # the whole history: drift and pull need the commit last deployed${push ? '' : `
          persist-credentials: false # this job pushes nothing`}
      - name: Pass the CGY_* secrets to cgy
        env:
          SECRETS: \${{ toJSON(secrets) }}
        run: |
          node -e '
            const out = [];
            for (const [k, v] of Object.entries(JSON.parse(process.env.SECRETS)))
              if (k.startsWith("CGY_")) out.push(k + "<<__CGY__\\n" + v + "\\n__CGY__");
            require("fs").appendFileSync(process.env.GITHUB_ENV, out.join("\\n") + "\\n");
          '`;
}

const githubPlan = (version: string): string => `# NiCE Cognigy CLI: plan every pull request against staging.
# Written by \`cgy init --ci github\`. Docs: https://github.com/Cognigy/cgy/blob/main/docs/guide/pipelines.md
name: Cognigy plan

on:
  pull_request:

permissions:
  contents: read
  pull-requests: write # the plan as a comment

jobs:
  plan:
    runs-on: ubuntu-latest
    # Only what a plan needs: staging's API key (best a key of its own) and the
    # variables of staging's overrides. Open to pull request branches; the
    # 'staging' environment, with the credentials, is for main only.
    environment: staging-plan
    steps:
${githubSetup(version, false)}
      - name: Validate
        run: cgy validate --env staging
      - name: Plan
        run: |
          set +e
          # --trusted-ref: no plan when this branch changes staging's baseUrl, apiKey or projectRef.
          # A full ref name: git would take a tag named origin/<branch> over the branch.
          cgy plan --env staging --trusted-ref "refs/remotes/origin/$BASE_REF" --format markdown --detailed-exitcode > plan.md
          code=$?
          set -e
          cat plan.md >> "$GITHUB_STEP_SUMMARY"
          gh pr comment "\${{ github.event.pull_request.number }}" --body-file plan.md --edit-last --create-if-none
          # 0: no changes, 4: changes (fine). 3: applying would undo changes made in Cognigy.
          if [ "$code" = 3 ]; then echo "::error::Staging changed in Cognigy since the last deploy: pull those changes into git first (cgy pull --env staging)."; exit 3; fi
          if [ "$code" != 0 ] && [ "$code" != 4 ]; then exit "$code"; fi
        env:
          GH_TOKEN: \${{ github.token }}
          BASE_REF: \${{ github.base_ref }}
`;

const githubDeploy = (version: string): string => `# NiCE Cognigy CLI: deploy main to staging, then to production after approvals.
# Written by \`cgy init --ci github\`. Docs: https://github.com/Cognigy/cgy/blob/main/docs/guide/pipelines.md
#
# GitHub environments: 'staging' and 'production' (with required reviewers),
# both for main only, each with its own CGY_* secrets: CGY_STAGING_API_KEY or
# CGY_PROD_API_KEY, and the credentials the resource files use (see: cgy
# validate --env <env>). Keep CGY_* secrets out of the repository secrets:
# pull request jobs get those too.
name: Cognigy deploy

on:
  push:
    branches: [main]

permissions:
  contents: write # push the cgy/deployed/* and cgy/released/* tags

jobs:
  staging:
    runs-on: ubuntu-latest
    environment: staging
    # One deploy per environment at a time; a waiting production approval does not hold back staging.
    concurrency:
      group: cognigy-staging
      cancel-in-progress: false
    steps:
${githubSetup(version, true)}
      - name: Apply
        run: |
          cgy apply --env staging --yes
          git push --force origin refs/tags/cgy/deployed/staging
      - name: Test
        run: |
          if ls tests/scenarios/*.yaml >/dev/null 2>&1; then cgy test --env staging --junit staging-tests.xml; fi
      - name: Release
        run: |
          cgy release --env staging --yes
          git push --force origin refs/tags/cgy/released/staging

  production-stage:
    needs: staging
    runs-on: ubuntu-latest
    environment: production # approval 1: stage the release tested in staging
    concurrency:
      group: cognigy-production
      cancel-in-progress: false
    steps:
${githubSetup(version, true)}
      - name: Apply
        run: |
          cgy apply --env prod --yes
          git push --force origin refs/tags/cgy/deployed/prod
      # A release of prod's own project, now the same commit as staging's.
      # 'cgy release --env prod --from staging' ships staging's release itself,
      # if both use the same knowledge store referenceIds (see the guide).
      - name: Release to the candidate endpoints
        run: cgy release --env prod --yes
      - name: Test the candidate
        run: |
          if ls tests/scenarios/*.yaml >/dev/null 2>&1; then cgy test --env prod --candidate --junit prod-tests.xml; fi

  production-promote:
    needs: production-stage
    runs-on: ubuntu-latest
    environment: production # approval 2: customers get it
    concurrency:
      group: cognigy-production
      cancel-in-progress: false
    steps:
${githubSetup(version, true)}
      - name: Promote
        run: |
          cgy release --env prod --promote --commit "\${{ github.sha }}" --yes
          git push --force origin refs/tags/cgy/released/prod
`;

const githubRollback = (version: string): string => `# NiCE Cognigy CLI: switch an environment's endpoints back to an earlier release.
# Written by \`cgy init --ci github\`. Docs: https://github.com/Cognigy/cgy/blob/main/docs/guide/pipelines.md
name: Cognigy rollback

on:
  workflow_dispatch:
    inputs:
      environment:
        description: cgy environment
        type: choice
        options: [prod, staging]
      to:
        description: Commit or release name (empty = the previous release)
        required: false

permissions:
  contents: write # move the cgy/released/* tag

jobs:
  rollback:
    runs-on: ubuntu-latest
    environment: \${{ inputs.environment == 'prod' && 'production' || 'staging' }}
    concurrency:
      group: cognigy-\${{ inputs.environment == 'prod' && 'production' || 'staging' }}
      cancel-in-progress: false
    steps:
${githubSetup(version, true)}
      - name: Roll back
        env:
          CGY_ROLLBACK_ENV: \${{ inputs.environment }}
          CGY_ROLLBACK_TO: \${{ inputs.to }}
        run: |
          cgy rollback --env "$CGY_ROLLBACK_ENV" \${CGY_ROLLBACK_TO:+--to "$CGY_ROLLBACK_TO"} --yes
          git push --force origin "refs/tags/cgy/released/$CGY_ROLLBACK_ENV"
`;

const gitlab = (version: string): string => `# NiCE Cognigy CLI: plan merge requests; deploy main to staging, then to production.
# Written by \`cgy init --ci gitlab\`. Docs: https://github.com/Cognigy/cgy/blob/main/docs/guide/pipelines.md
#
# CI/CD variables (masked, protected), scoped to the GitLab environments
# 'staging' and 'production': CGY_STAGING_API_KEY or CGY_PROD_API_KEY, and the
# credentials the resource files use (see: cgy validate --env <env>).
# For merge request plans, scoped to 'staging-plan' (masked, not protected:
# merge request branches are not protected): only staging's API key (best a
# key of its own) and the variables of staging's overrides.
# CGY_GIT_PUSH_TOKEN (masked, protected): a project access token with
# write_repository, to push the cgy/deployed/* and cgy/released/* tags.
# CGY_VERSION (optional): the cgy version; default the one that wrote this file.

default:
  image: node:24
  before_script:
    # In an empty folder: no file of the branch (an .npmrc) decides what is
    # installed. An exact version, without install scripts.
    - (cd "$(mktemp -d)" && npm install --global --ignore-scripts "@cognigy/cgy@\${CGY_VERSION:-${version}}")
    - git fetch --tags --force

variables:
  GIT_DEPTH: 0 # the whole history: drift and pull need the commit last deployed

stages: [plan, staging, production-stage, production-promote]

# The token reaches git through a credential helper: not in the URL, where
# git messages and the process list would show it. The runner's own helpers
# are reset (credential.helper=), and the URL names the user (oauth2@): the
# runner rewrites the plain server URL to one with the job token, which
# cannot push tags.
.push-tag: &push-tag
  - PUSH_URL="$(echo "$CI_SERVER_URL" | sed 's|://|://oauth2@|')/$CI_PROJECT_PATH.git"
  - git -c credential.helper= -c credential.helper='!f() { echo username=oauth2; echo "password=$CGY_GIT_PUSH_TOKEN"; }; f' push --force "$PUSH_URL" "refs/tags/$TAG"

plan:
  stage: plan
  environment: { name: staging-plan, action: prepare }
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
  script:
    - cgy validate --env staging
    - git fetch origin "+refs/heads/$CI_MERGE_REQUEST_TARGET_BRANCH_NAME:refs/remotes/origin/$CI_MERGE_REQUEST_TARGET_BRANCH_NAME"
    # --trusted-ref: no plan when this branch changes staging's baseUrl, apiKey or projectRef.
    # A full ref name: git would take a tag named origin/<branch> over the branch.
    - set +e; cgy plan --env staging --trusted-ref "refs/remotes/origin/$CI_MERGE_REQUEST_TARGET_BRANCH_NAME" --format markdown --detailed-exitcode | tee plan.md; code=$?; set -e
    - if [ "$code" = 3 ]; then echo "Staging changed in Cognigy since the last deploy; pull it into git first."; exit 3; fi
    - if [ "$code" != 0 ] && [ "$code" != 4 ]; then exit "$code"; fi
  artifacts:
    paths: [plan.md]

staging:
  stage: staging
  environment: { name: staging }
  resource_group: cognigy-staging
  rules:
    - if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH
  script:
    - cgy apply --env staging --yes
    - TAG=cgy/deployed/staging
    - *push-tag
    - if ls tests/scenarios/*.yaml >/dev/null 2>&1; then cgy test --env staging --junit staging-tests.xml; fi
    - cgy release --env staging --yes
    - TAG=cgy/released/staging
    - *push-tag
  artifacts:
    when: always
    reports: { junit: staging-tests.xml }

production-stage:
  stage: production-stage
  environment: { name: production }
  resource_group: cognigy-production
  rules:
    - if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH
      when: manual # approval 1: stage the release tested in staging
  allow_failure: false
  script:
    - cgy apply --env prod --yes
    - TAG=cgy/deployed/prod
    - *push-tag
    - cgy release --env prod --yes # or --from staging: see the guide
    - if ls tests/scenarios/*.yaml >/dev/null 2>&1; then cgy test --env prod --candidate --junit prod-tests.xml; fi
  artifacts:
    when: always
    reports: { junit: prod-tests.xml }

production-promote:
  stage: production-promote
  environment: { name: production }
  resource_group: cognigy-production
  rules:
    - if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH
      when: manual # approval 2: customers get it
  allow_failure: false
  script:
    - cgy release --env prod --promote --commit "$CI_COMMIT_SHA" --yes
    - TAG=cgy/released/prod
    - *push-tag

rollback:
  stage: production-promote
  environment: { name: production }
  resource_group: cognigy-production
  rules:
    - if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH
      when: manual # run by hand: customers back on the previous release
  allow_failure: true
  script:
    - cgy rollback --env prod --yes
    - TAG=cgy/released/prod
    - *push-tag
`;

/**
 * The files a provider's template consists of, by path relative to the project
 * root. `version`: the cgy version the pipeline installs unless CGY_VERSION is set.
 */
export function ciFiles(provider: CiProvider, version: string): Record<string, string> {
  if (provider === 'gitlab') return { '.gitlab-ci.yml': gitlab(version) };
  return {
    '.github/workflows/cognigy-plan.yml': githubPlan(version),
    '.github/workflows/cognigy-deploy.yml': githubDeploy(version),
    '.github/workflows/cognigy-rollback.yml': githubRollback(version),
  };
}
