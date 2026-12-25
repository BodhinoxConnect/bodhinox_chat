# The voice service (LiveKit agent). LiveKit Cloud builds the last stage from this folder.
# python:3.13-slim, fixed by digest.
FROM python@sha256:608ead88b4be5e5f73e861b3fc7cc07076c9565a907051140a252e4d7be36534 AS base
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 PIP_DISABLE_PIP_VERSION_CHECK=1
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir --require-hashes -r requirements.txt

# Tests, lint and type check; the repository is mounted at run time (see README.md).
FROM base AS test
COPY requirements-dev.txt ./
RUN pip install --no-cache-dir --require-hashes -r requirements-dev.txt
ENV RUFF_NO_CACHE=true MYPY_CACHE_DIR=/tmp/mypy

FROM base AS agent
RUN useradd --uid 10001 --create-home agent
COPY voice_service ./voice_service
USER agent
CMD ["python", "-m", "voice_service.main", "start"]
