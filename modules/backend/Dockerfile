# Build context is modules/, a Bun workspace: docker build -f backend/Dockerfile modules
FROM oven/bun:1.3.14

WORKDIR /app

COPY package.json bun.lock bunfig.toml ./
COPY backend/package.json backend/
COPY polkadot-pay/package.json polkadot-pay/
RUN bun install --frozen-lockfile

COPY polkadot-pay polkadot-pay
COPY backend backend

WORKDIR /app/backend
ENV NODE_ENV=development
EXPOSE 8788

CMD ["sh", "-c", "bun install --frozen-lockfile && exec bun run dev"]
