# A batch of a Node product: its code over the image of its dependencies. The source is unpacked here, inside the
# build, never on the machine.
ARG DEPS
FROM node:24-bookworm AS src
ADD source.tar /src/

FROM ${DEPS}
LABEL tihiro-checks.batch=1
COPY --from=src --chown=node:node /src/ ./
RUN node /opt/tihiro/run-install-scripts.mjs
