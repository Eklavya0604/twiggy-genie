FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && mkdir -p /app/data && chown node:node /app/data
COPY src ./src
COPY public ./public
COPY twiggy_genie_v1 ./twiggy_genie_v1
COPY scripts ./scripts
ENV HOST=0.0.0.0 PORT=3000 DATABASE_PATH=/app/data/twiggy.sqlite
EXPOSE 3000
USER node
CMD ["node", "src/server.js"]
