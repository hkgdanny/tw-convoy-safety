FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev
ENV PORT=8799
ENV ROOM_TTL_MS=86400000
EXPOSE 8799
CMD ["node", "dist/index.js"]
