# The dependencies of a Node product: its package files only, installed once for each set of them and kept as an
# image. The scripts the product's own package.json runs on install were taken out (they may need the code); they run
# in the batch's image, over the code (node.code.Dockerfile).
FROM node:24-bookworm
LABEL tihiro-checks.deps=1
RUN mkdir -p /app /opt/tihiro && chown node:node /app
COPY run-install-scripts.mjs /opt/tihiro/
USER node
WORKDIR /app
COPY --chown=node:node deps/ ./
RUN npm ci --no-audit --no-fund
