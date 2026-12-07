FROM node:24-bookworm-slim

ENV NODE_ENV=production \
    PYTHON=python3 \
    PYTHONIOENCODING=utf-8 \
    PYTHONDONTWRITEBYTECODE=1

RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 python3-pip \
    && rm -rf /var/lib/apt/lists/* \
    && pip3 install --no-cache-dir --break-system-packages PyMuPDF==1.28.2

WORKDIR /srv
COPY requirements.txt ./
COPY engine ./engine
COPY app ./app
RUN mkdir -p app/data

EXPOSE 10000
CMD ["node", "app/server/container.mjs"]
