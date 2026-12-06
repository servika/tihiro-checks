# A batch of a .NET product: its code over the image of its dependencies; the product's install scripts restore what
# its project files did not, from the packages already there.
ARG DEPS
FROM node:24-bookworm AS src
ADD source.tar /src/

FROM ${DEPS}
LABEL tihiro-checks.batch=1
COPY --from=src --chown=app:app /src/ ./
RUN node /opt/tihiro/run-install-scripts.mjs
