# The dependencies of a .NET product: the .NET 10 SDK, Node for its screens, its npm packages and its NuGet packages
# and local tools (Stryker.NET among them), restored from its project files only and kept as an image.
FROM node:24-bookworm AS node

FROM mcr.microsoft.com/dotnet/sdk:10.0
LABEL tihiro-checks.deps=1
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
  && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
  && mkdir -p /app /opt/tihiro && chown app:app /app
COPY run-install-scripts.mjs /opt/tihiro/
# app is the SDK image's own user without root.
USER app
ENV DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1 DOTNET_SKIP_FIRST_TIME_EXPERIENCE=1
WORKDIR /app
COPY --chown=app:app deps/ ./
RUN if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; fi
RUN if [ -f .config/dotnet-tools.json ]; then dotnet tool restore; fi
# Restore needs the project files only; one that needs more is restored again with the code.
RUN find . \( -name '*.csproj' -o -name '*.fsproj' \) -not -path './node_modules/*' -print0 \
  | xargs -0 -r -n1 dotnet restore || true
