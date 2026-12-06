# A batch of a Python product: its code over the image of its dependencies, installed in place, its build backend
# already there.
ARG DEPS
FROM python:3.12-bookworm AS src
ADD source.tar /src/

FROM ${DEPS}
LABEL tihiro-checks.batch=1
COPY --from=src --chown=tester:tester /src/ ./
RUN python -m pip install --user --no-build-isolation -e '.[dev]'
