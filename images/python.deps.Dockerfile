# The dependencies of a Python product: what its pyproject.toml asks for to build and to run, with its dev extras
# (pytest, mutmut), and the adapter that runs mutmut over one file. Kept as an image for each set of them.
FROM python:3.12-bookworm
LABEL tihiro-checks.deps=1
RUN useradd --create-home --uid 1000 tester && mkdir -p /app /opt/tihiro && chown tester:tester /app
COPY mutmut-file.py python-deps.py /opt/tihiro/
USER tester
ENV PATH=/home/tester/.local/bin:$PATH PIP_DISABLE_PIP_VERSION_CHECK=1 PIP_NO_CACHE_DIR=1
WORKDIR /app
COPY --chown=tester:tester deps/ ./
RUN python /opt/tihiro/python-deps.py > /tmp/requirements.txt && python -m pip install --user -r /tmp/requirements.txt
