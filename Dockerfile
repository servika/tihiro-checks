# tihiro-checks: the coordinator and a worker in one image (README.md). The worker drives the machine's Docker through
# its mounted socket: each file runs in a container of its own beside this one, without network, capabilities or root.
#
#   docker build -t tihiro-checks .
#   docker run -d --name tihiro-checks --restart unless-stopped -p 8480:8480 \
#     -v /var/run/docker.sock:/var/run/docker.sock -v tihiro-checks:/data tihiro-checks
FROM docker:29-cli AS cli

FROM node:24-bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends tar gzip ca-certificates \
  && rm -rf /var/lib/apt/lists/*
COPY --from=cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=cli /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx
WORKDIR /opt/tihiro-checks
COPY package.json LICENSE ./
COPY bin bin
COPY src src
COPY images images
RUN ln -s /opt/tihiro-checks/bin/tihiro-checks.js /usr/local/bin/tihiro-checks && chmod 755 bin/tihiro-checks.js
ENV NODE_OPTIONS=--disable-warning=ExperimentalWarning TIHIRO_CHECKS_DATA=/data
VOLUME /data
EXPOSE 8480
ENTRYPOINT ["tihiro-checks"]
CMD ["start"]
