FROM node:24-bookworm-slim

WORKDIR /app
RUN npm install --global pnpm@10.29.3

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY apps/web/package.json apps/web/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/finance/package.json packages/finance/package.json
RUN pnpm install --frozen-lockfile

COPY apps/web apps/web
COPY packages/contracts packages/contracts
COPY packages/finance packages/finance
COPY fixtures/demo/current-snapshot.json fixtures/demo/current-snapshot.json
RUN pnpm build:web

ENV NODE_ENV=production
ENV PASARAI_PUBLIC_DEMO=1
USER node
CMD ["pnpm", "--filter", "@pasarai/web", "start", "--hostname", "0.0.0.0"]
