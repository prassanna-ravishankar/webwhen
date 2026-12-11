# The production API image (backend/Dockerfile, built by deploy.py) plus the Cloud SQL
# Auth Proxy and the shadow entrypoint. Nothing in the application changes.
ARG BASE_IMAGE=webwhen-shadow-api-base:local
FROM gcr.io/cloud-sql-connectors/cloud-sql-proxy:2.19.0 AS proxy
FROM ${BASE_IMAGE}
COPY --from=proxy /cloud-sql-proxy /usr/local/bin/cloud-sql-proxy
COPY shadow-entrypoint.sh /usr/local/bin/shadow-entrypoint.sh
ENTRYPOINT ["/usr/local/bin/shadow-entrypoint.sh"]
CMD ["uvicorn", "webwhen.api.main:app", "--host", "0.0.0.0", "--port", "8000", "--no-server-header"]
