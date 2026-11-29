FROM node:22-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY market-registry.json ./market-registry.json
COPY src ./src
COPY scripts/cloud-services.mjs ./scripts/cloud-services.mjs

ENV NODE_ENV=production

# The signer's port. Not binding behaviour — cloud-services.mjs decides that
# from PORT / PARALLEL_SIGNER_PORT — but it documents the contract and lets
# `fly launch` detect the right internal_port.
EXPOSE 8787

CMD ["npm", "run", "cloud"]
