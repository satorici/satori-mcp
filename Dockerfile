# The remote MCP server (dist/http.js). Built by CodeBuild (buildspec.yml) and pushed to ECR.
# The base comes from ECR Public, which has no Docker Hub pull limits in CodeBuild.
ARG NODE_IMAGE=public.ecr.aws/docker/library/node:22-slim

FROM ${NODE_IMAGE} AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build

FROM ${NODE_IMAGE}
WORKDIR /app
ENV NODE_ENV=production PORT=8080
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --prod --frozen-lockfile --ignore-scripts && pnpm store prune
COPY --from=build /app/dist ./dist
COPY data ./data
USER node
EXPOSE 8080
CMD ["node", "dist/http.js"]
