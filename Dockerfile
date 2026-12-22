FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server ./server
COPY client ./client
COPY data ./data
USER node
EXPOSE 8080
CMD ["node", "server/index.js"]
