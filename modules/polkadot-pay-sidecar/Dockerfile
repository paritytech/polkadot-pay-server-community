FROM oven/bun:1.3.14

WORKDIR /app

COPY package.json bun.lock bunfig.toml ./
COPY backend/package.json backend/
COPY polkadot-pay/package.json polkadot-pay/
COPY polkadot-pay-engine/package.json polkadot-pay-engine/
COPY polkadot-pay-sidecar/package.json polkadot-pay-sidecar/
RUN bun install --frozen-lockfile --production --filter @parity/polkadot-pay-sidecar

COPY polkadot-pay polkadot-pay
COPY polkadot-pay-engine polkadot-pay-engine
COPY polkadot-pay-sidecar polkadot-pay-sidecar

WORKDIR /app/polkadot-pay-sidecar
ENV HOST=0.0.0.0 PORT=8790 DATABASE_PATH=/data/polkadot-pay.sqlite
RUN mkdir /data && chown bun:bun /data
VOLUME /data
EXPOSE 8790

USER bun
CMD ["bun", "src/main.ts"]
