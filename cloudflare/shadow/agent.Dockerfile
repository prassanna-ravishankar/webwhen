# The production agent image (torale-agent/Dockerfile, built by deploy.py) plus the
# shadow entrypoint, which trusts Cloudflare's egress interception CA.
ARG BASE_IMAGE=webwhen-shadow-agent-base:local
FROM ${BASE_IMAGE}
COPY shadow-entrypoint.sh /usr/local/bin/shadow-entrypoint.sh
ENTRYPOINT ["/usr/local/bin/shadow-entrypoint.sh"]
CMD [".venv/bin/uvicorn", "server:app", "--host", "0.0.0.0", "--port", "8000"]
