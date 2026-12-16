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

const INSTALL = 'npm install --global @cognigy/cgy@${{ vars.CGY_VERSION || \'1\' }}';

// GitHub passes no secret to a step unless it is named. This hands every
// secret whose name starts with CGY_ (the API keys and the variables the
// resource files use) to the later steps; environment secrets override
// repository secrets, so each GitHub environment holds its own credentials.
const GITHUB_SETUP = `      - uses: actions/checkout@v4
        with:
          fetch-depth: 0 # the whole history: drift and pull need the commit last deployed
      - uses: actions/setup-node@v4
        with:
          node-version: 24
      - name: Install cgy
        run: ${INSTALL}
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

const githubPlan = `# NiCE Cognigy CLI: plan every pull request against staging.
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
    environment: staging # its secrets; keep this environment open to pull request branches
    steps:
${GITHUB_SETUP}
      - name: Validate
        run: cgy validate --env staging
      - name: Plan
        run: |
          set +e
          cgy plan --env staging --format markdown --detailed-exitcode > plan.md
          code=$?
          set -e
          cat plan.md >> "$GITHUB_STEP_SUMMARY"
          gh pr comment "\${{ github.event.pull_request.number }}" --body-file plan.md --edit-last --create-if-none
          # 0: no changes, 4: changes (fine). 3: applying would undo changes made in Cognigy.
          if [ "$code" = 3 ]; then echo "::error::Staging changed in Cognigy since the last deploy: pull those changes into git first (cgy pull --env staging)."; exit 3; fi
          if [ "$code" != 0 ] && [ "$code" != 4 ]; then exit "$code"; fi
        env:
          GH_TOKEN: \${{ github.token }}
`;

const githubDeploy = `# NiCE Cognigy CLI: deploy main to staging, then to production after approvals.
# Written by \`cgy init --ci github\`. Docs: https://github.com/Cognigy/cgy/blob/main/docs/guide/pipelines.md
#
# GitHub environments: 'staging' and 'production' (with required reviewers),
# each with its own CGY_* secrets: CGY_STAGING_API_KEY or CGY_PROD_API_KEY,
# and the credentials the resource files use (see: cgy validate --env <env>).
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
${GITHUB_SETUP}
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
${GITHUB_SETUP}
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
${GITHUB_SETUP}
      - name: Promote
        run: |
          cgy release --env prod --promote --commit "\${{ github.sha }}" --yes
          git push --force origin refs/tags/cgy/released/prod
`;

const githubRollback = `# NiCE Cognigy CLI: switch an environment's endpoints back to an earlier release.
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
${GITHUB_SETUP}
      - name: Roll back
        env:
          CGY_ROLLBACK_ENV: \${{ inputs.environment }}
          CGY_ROLLBACK_TO: \${{ inputs.to }}
        run: |
          cgy rollback --env "$CGY_ROLLBACK_ENV" \${CGY_ROLLBACK_TO:+--to "$CGY_ROLLBACK_TO"} --yes
          git push --force origin "refs/tags/cgy/released/$CGY_ROLLBACK_ENV"
`;

const gitlab = `# NiCE Cognigy CLI: plan merge requests; deploy main to staging, then to production.
# Written by \`cgy init --ci gitlab\`. Docs: https://github.com/Cognigy/cgy/blob/main/docs/guide/pipelines.md
#
# CI/CD variables (masked, protected), scoped to the GitLab environments
# 'staging' and 'production': CGY_STAGING_API_KEY or CGY_PROD_API_KEY, and the
# credentials the resource files use (see: cgy validate --env <env>).
# CGY_GIT_PUSH_TOKEN: a project access token with write_repository, to push
# the cgy/deployed/* and cgy/released/* tags.

default:
  image: node:24
  before_script:
    - npm install --global @cognigy/cgy@\${CGY_VERSION:-1}
    - git fetch --tags --force

variables:
  GIT_DEPTH: 0 # the whole history: drift and pull need the commit last deployed

stages: [plan, staging, production-stage, production-promote]

.push-tag: &push-tag
  - git push --force "https://oauth2:\${CGY_GIT_PUSH_TOKEN}@\${CI_SERVER_HOST}/\${CI_PROJECT_PATH}.git" "refs/tags/$TAG"

plan:
  stage: plan
  environment: { name: staging, action: prepare }
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
  script:
    - cgy validate --env staging
    - set +e; cgy plan --env staging --format markdown --detailed-exitcode | tee plan.md; code=$?; set -e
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

/** The files a provider's template consists of, by path relative to the project root. */
export function ciFiles(provider: CiProvider): Record<string, string> {
  if (provider === 'gitlab') return { '.gitlab-ci.yml': gitlab };
  return {
    '.github/workflows/cognigy-plan.yml': githubPlan,
    '.github/workflows/cognigy-deploy.yml': githubDeploy,
    '.github/workflows/cognigy-rollback.yml': githubRollback,
  };
}
