FROM node:22-alpine AS build

WORKDIR /app

COPY package.json package-lock.json ./
COPY apps/connector/package.json apps/connector/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/harness-core/package.json packages/harness-core/package.json

RUN npm ci

COPY . .

ARG VITE_CONNECTOR_BASE_URL=""
ENV VITE_CONNECTOR_BASE_URL=${VITE_CONNECTOR_BASE_URL}

RUN npm run build --workspace=@skillstudio/contracts \
 && npm run build --workspace=@skillstudio/harness-core \
 && npm run build --workspace=@skillstudio/connector \
 && npm run build --workspace=@skillstudio/web
RUN npm prune --omit=dev

FROM node:22-alpine AS connector

WORKDIR /app

ENV NODE_ENV=production \
    SKILLSTUDIO_HOST=0.0.0.0 \
    SKILLSTUDIO_PORT=4317

COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/apps/connector/package.json ./apps/connector/package.json
COPY --from=build /app/apps/connector/dist ./apps/connector/dist
COPY --from=build /app/packages/contracts/package.json ./packages/contracts/package.json
COPY --from=build /app/packages/contracts/dist ./packages/contracts/dist
COPY --from=build /app/packages/harness-core/package.json ./packages/harness-core/package.json
COPY --from=build /app/packages/harness-core/dist ./packages/harness-core/dist

EXPOSE 4317

CMD ["node", "--conditions=production", "apps/connector/dist/index.js"]

FROM nginx:stable-alpine AS web

COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/web/dist/ /usr/share/nginx/html/

EXPOSE 80

FROM nginx:stable-alpine AS web-native

COPY deploy/nginx-native.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/web/dist/ /usr/share/nginx/html/

EXPOSE 80
