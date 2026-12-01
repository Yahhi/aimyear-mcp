FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
# The /aim skill, served as the `aim` prompt, the aimyear://skill/aim resource and skill://aim/SKILL.md.
COPY skills ./skills
# The gift postcard pictures (src/giftcard.ts), served at /gift/cards/.
COPY assets ./assets
EXPOSE 8080
CMD ["node", "dist/index.js", "--http"]
