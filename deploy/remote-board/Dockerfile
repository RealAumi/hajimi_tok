FROM node:22-alpine
WORKDIR /app
RUN mkdir -p /data
COPY server.mjs peerMerge.mjs peerStore.mjs login.html sw.js ./
COPY dist ./dist
ENV NODE_ENV=production
ENV PORT=8080
ENV SNAPSHOT_FILE=/data/snapshot-full.json.gz
EXPOSE 8080
CMD ["node", "server.mjs"]
