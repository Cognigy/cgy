# NiCE Cognigy CLI (cgy) for CI systems without Node.js.
#   docker run --rm -v "$PWD:/work" -e CGY_STAGING_API_KEY ghcr.io/cognigy/cgy cgy plan --env staging
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
# git: cgy reads and tags commits. Any checkout may be owned by another user (CI runners).
RUN apk add --no-cache git && git config --system --add safe.directory '*'
COPY --from=build /src/package.json /opt/cgy/package.json
COPY --from=build /src/node_modules /opt/cgy/node_modules
COPY --from=build /src/dist /opt/cgy/dist
COPY LICENSE /opt/cgy/LICENSE
RUN chmod +x /opt/cgy/dist/cli.js && ln -s /opt/cgy/dist/cli.js /usr/local/bin/cgy && cgy --version
WORKDIR /work
# No ENTRYPOINT: CI systems (GitLab, Azure DevOps) run their own shell in the image.
CMD ["cgy", "--help"]
